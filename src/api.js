import { hashPassword, hashToken, passwordMatches, randomToken } from "./passwords.js";
import { announce, listen } from "./live.js";
import { photoFromLink, photoType } from "./photos.js";
import { createResetToken } from "./resets.js";

const SESSION_LENGTH = 90 * 86400_000;
const FAILURE_WINDOW = 15 * 60_000;
const MAX_FAILURES = 10;
const MAX_BODY = 1024 * 1024; // Photos are shrunk in the browser before they are sent.
const MAX_PHOTO = 600 * 1024;
const PHOTO_LOOKUPS_PER_MINUTE = 20;
const PAPERS = ["stripes", "dots", "checks", "zigzag", "confetti", "waves", "sharks"];
const LABELS = ["mom", "dad", "partner"];
const OCCASIONS = ["Christmas", "Birthday", "Valentine's Day", "Mother's Day", "Father's Day", "Anniversary", "Other"];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new HttpError(status, message);
};

export async function handleApi(request, response, path, db) {
  let status = 200;
  let result;
  try {
    result = await route(request, path, db);
  } catch (error) {
    if (error instanceof HttpError) {
      status = error.status;
      result = { body: { error: error.message } };
    } else {
      console.error(error);
      status = 500;
      result = { body: { error: "Something went wrong on the site. Try again in a moment." } };
    }
  }
  if (result.live) return listen(response, ...result.live);
  if (result.photo) {
    // The address changes with the photo, so browsers can keep it.
    const headers = { "Content-Type": result.photo.type, "Cache-Control": "private, max-age=31536000, immutable" };
    return response.writeHead(200, headers).end(result.photo.data);
  }
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (result.cookie) headers["Set-Cookie"] = result.cookie;
  response.writeHead(status, headers).end(JSON.stringify(result.body ?? { ok: true }));
}

async function readBody(request) {
  if (!request.headers["content-type"]?.startsWith("application/json")) fail(415, "Expected JSON.");
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) fail(413, "That's too much to send at once.");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body && typeof body === "object") return body;
  } catch {
    // Reported below.
  }
  fail(400, "That request could not be read.");
}

// ---------------------------------------------------------------- routing

const ROUTES = [
  // [method, pattern, handler, who may call it]
  ["GET", /^\/api\/state$/, getState, "anyone"],
  ["POST", /^\/api\/signup$/, signup, "anyone"],
  ["POST", /^\/api\/login$/, login, "anyone"],
  ["POST", /^\/api\/logout$/, logout, "anyone"],
  ["POST", /^\/api\/reset\/lookup$/, lookupReset, "anyone"],
  ["POST", /^\/api\/reset$/, useReset, "anyone"],
  ["GET", /^\/api\/live$/, openLive, "member"],
  ["GET", /^\/api\/family$/, getFamily, "member"],
  ["GET", /^\/api\/members\/(\d+)$/, getMember, "member"],
  ["PUT", /^\/api\/members\/(\d+)\/labels$/, setLabels, "member"],
  ["PUT", /^\/api\/members\/(\d+)\/anniversary$/, setAnniversary, "member"],
  ["PUT", /^\/api\/me$/, updateProfile, "member"],
  ["PUT", /^\/api\/me\/password$/, changePassword, "member"],
  ["POST", /^\/api\/items$/, addItem, "member"],
  ["POST", /^\/api\/photo-from-link$/, findPhoto, "member"],
  ["GET", /^\/api\/items\/(\d+)\/photo$/, getPhoto, "member"],
  ["PUT", /^\/api\/items\/(\d+)$/, editItem, "member"],
  ["DELETE", /^\/api\/items\/(\d+)$/, removeItem, "member"],
  ["POST", /^\/api\/items\/(\d+)\/reserve$/, reserveItem, "member"],
  ["POST", /^\/api\/items\/(\d+)\/release$/, releaseItem, "member"],
  ["PUT", /^\/api\/items\/(\d+)\/contribution$/, chipIn, "member"],
  ["DELETE", /^\/api\/items\/(\d+)\/contribution$/, pullOut, "member"],
  ["GET", /^\/api\/pools$/, getPools, "member"],
  ["POST", /^\/api\/pools$/, startPool, "member"],
  ["PUT", /^\/api\/pools\/(\d+)\/item$/, editPoolItem, "member"],
  ["PUT", /^\/api\/pools\/(\d+)\/total$/, setPoolTotal, "member"],
  ["POST", /^\/api\/pools\/(\d+)\/orderer$/, takeOverOrder, "member"],
  ["POST", /^\/api\/pools\/(\d+)\/ordered$/, markOrdered, "member"],
  ["POST", /^\/api\/pools\/(\d+)\/not-ordered$/, undoOrdered, "member"],
  ["PUT", /^\/api\/pools\/(\d+)\/paid\/(\d+)$/, setPaidBack, "member"],
  ["GET", /^\/api\/items\/(\d+)\/bought$/, checkBought, "member"],
  ["GET", /^\/api\/gifts$/, getGifts, "member"],
  ["POST", /^\/api\/gifts$/, addSurprise, "member"],
  // A gift's number is its reservation's, since one item can be reserved by several people.
  ["POST", /^\/api\/gifts\/(\d+)\/release$/, releaseGift, "member"],
  ["POST", /^\/api\/gifts\/(\d+)\/delivered$/, markDelivered, "member"],
  ["POST", /^\/api\/gifts\/(\d+)\/not-delivered$/, undoDelivered, "member"],
  ["PUT", /^\/api\/gifts\/(\d+)\/occasion$/, setOccasion, "member"],
  ["POST", /^\/api\/gifts\/(\d+)\/given$/, markGiven, "member"],
  ["POST", /^\/api\/gifts\/(\d+)\/not-given$/, undoGiven, "member"],
  ["PUT", /^\/api\/gifts\/(\d+)$/, editSurprise, "member"],
  ["DELETE", /^\/api\/gifts\/(\d+)$/, removeSurprise, "member"],
  ["POST", /^\/api\/invite\/lookup$/, lookupInvite, "anyone"],
  ["POST", /^\/api\/invite\/join$/, joinFamily, "member"],
  ["GET", /^\/api\/organizer$/, getOrganizer, "admin"],
  ["POST", /^\/api\/families$/, addFamily, "admin"],
  ["PUT", /^\/api\/families\/(\d+)$/, renameFamily, "admin"],
  ["DELETE", /^\/api\/families\/(\d+)$/, deleteFamily, "admin"],
  ["POST", /^\/api\/families\/(\d+)\/invite$/, renewInvite, "admin"],
  ["PUT", /^\/api\/families\/(\d+)\/members\/(\d+)$/, addToFamily, "admin"],
  ["DELETE", /^\/api\/families\/(\d+)\/members\/(\d+)$/, removeFromFamily, "admin"],
  ["POST", /^\/api\/members\/(\d+)\/reset$/, createReset, "admin"],
  ["DELETE", /^\/api\/members\/(\d+)$/, removeMember, "admin"],
];

async function route(request, path, db) {
  for (const [method, pattern, handler, access] of ROUTES) {
    const match = path.match(pattern);
    if (!match || method !== request.method) continue;

    let body = {};
    if (method !== "GET") {
      // Browsers always send Origin on these; refusing other sites blocks forged requests.
      const { origin, host } = request.headers;
      if (origin && URL.parse(origin)?.host !== host) fail(403, "That request came from another site.");
      if (method !== "DELETE") body = await readBody(request);
    }

    const me = currentMember(request, db);
    if (access !== "anyone" && !me) fail(401, "Please log in.");
    if (access === "admin" && !me.is_admin) fail(403, "Only the organizer can do that.");
    return handler({ request, db, body, me, id: Number(match[1]), otherId: Number(match[2]) });
  }
  fail(404, "Not found.");
}

// ---------------------------------------------------------------- helpers

function text(value, label, max, { required = false } = {}) {
  if (value != null && typeof value !== "string") fail(400, `${label} is not valid.`);
  const clean = (value ?? "").trim();
  if (required && !clean) fail(400, `${label} is required.`);
  if (clean.length > max) fail(400, `${label} can be at most ${max} characters.`);
  return clean;
}

function readUsername(value) {
  const username = text(value, "Username", 30, { required: true }).toLowerCase();
  if (!/^[a-z0-9._-]{2,30}$/.test(username))
    fail(400, "Usernames are 2 to 30 letters, numbers, dots, dashes or underscores.");
  return username;
}

function readPassword(value) {
  if (typeof value !== "string" || !value) fail(400, "Password is required.");
  if (value.length > 200) fail(400, "Passwords can be at most 200 characters.");
  return value;
}
function readNewPassword(value) {
  if (readPassword(value).length < 8) fail(400, "Passwords need at least 8 characters.");
  return value;
}

function readLink(value) {
  let link = text(value, "Link", 2000);
  if (!link) return "";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(link)) link = `https://${link}`;
  let parsed;
  try {
    parsed = new URL(link);
  } catch {
    fail(400, "That link doesn't look right. Copy it from the address bar.");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) fail(400, "Links need to start with http:// or https://.");
  return parsed.href;
}

// Returns [month, day, year], with nulls if it was left empty. The year is optional.
function readDate(label, rawMonth, rawDay, rawYear) {
  if (!rawMonth && !rawDay && !rawYear) return [null, null, null];
  const month = Number(rawMonth);
  const day = Number(rawDay);
  const year = rawYear ? Number(rawYear) : null;
  if (!month || !day) fail(400, `${label} needs both a month and a day.`);
  if (year !== null && !(Number.isInteger(year) && year >= 1900 && year <= new Date().getUTCFullYear()))
    fail(400, "That year doesn't look right.");
  const check = new Date(Date.UTC(year ?? 2000, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) fail(400, "That date doesn't exist.");
  return [month, day, year];
}

function sessionCookie(request, token, maxAge) {
  // The tunnel handles HTTPS and says so in this header.
  const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  return `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
const sessionToken = (request) => request.headers.cookie?.match(/(?:^|;\s*)session=([0-9a-f]{64})/)?.[1];

function startSession(request, db, memberId) {
  const token = randomToken();
  db.run(`DELETE FROM sessions WHERE expires_at < ?`, Date.now());
  db.run(
    `INSERT INTO sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)`,
    hashToken(token), memberId, Date.now() + SESSION_LENGTH,
  );
  return sessionCookie(request, token, SESSION_LENGTH / 1000);
}

function currentMember(request, db) {
  const token = sessionToken(request);
  if (!token) return null;
  return db.get(
    `SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id
     WHERE s.token_hash = ? AND s.expires_at > ?`,
    hashToken(token), Date.now(),
  );
}

const publicProfile = (m) => ({
  id: m.id,
  name: m.name,
  birthMonth: m.birth_month,
  birthDay: m.birth_day,
  birthYear: m.birth_year,
  paper: m.paper,
});
const sizes = (m) => ({ shirt: m.size_shirt, pants: m.size_pants, shoe: m.size_shoe, notes: m.size_notes });
const ownProfile = (m) => ({ ...publicProfile(m), username: m.username, isAdmin: !!m.is_admin, sizes: sizes(m), general: m.general });
const getMemberRow = (db, id) => db.get(`SELECT * FROM members WHERE id = ?`, id);
const familyByInvite = (db, code) => db.get(`SELECT id, name FROM families WHERE invite = ?`, text(code, "Invite", 100));
const join = (db, familyId, memberId) =>
  db.run(`INSERT OR IGNORE INTO memberships (family_id, member_id) VALUES (?, ?)`, familyId, memberId);

// People only see those they share at least one family with.
const canSee = (db, me, id) =>
  id === me.id ||
  !!db.get(
    `SELECT 1 FROM memberships a JOIN memberships b ON b.family_id = a.family_id
     WHERE a.member_id = ? AND b.member_id = ?`,
    me.id, id,
  );

// ---------------------------------------------------------------- live updates

function openLive({ request, db, me }) {
  return { live: [me.id, () => currentMember(request, db)] };
}

// Something anyone who sees the list can see, its owner included.
const listChanged = (db, ownerId) => announce(ownerId, (member) => canSee(db, member, ownerId));
// A reservation, which the owner must not find out about.
const reservationsChanged = (db, ownerId) =>
  announce(ownerId, (member) => member.id !== ownerId && canSee(db, member, ownerId));
// Something only the giver sees, for their other open pages.
const giverChanged = (me, ownerId) => announce(ownerId, (member) => member.id === me.id);

// A shared gift, which its contributors hear about even if they no longer see the list.
const poolChanged = (db, pool, ownerId) =>
  announce(ownerId, (member) => member.id !== ownerId && (canSee(db, member, ownerId) || !!myShare(db, pool.id, member.id)));

// ---------------------------------------------------------------- accounts

function getState({ db, me }) {
  if (me) return { body: { me: ownProfile(me) } };
  return { body: { me: null, needsSetup: !db.get(`SELECT 1 FROM members`) } };
}

async function signup({ request, db, body }) {
  const username = readUsername(body.username);
  const name = text(body.name, "Name", 60, { required: true });
  const password = readNewPassword(body.password);
  const familyName = text(body.familyName, "Family name", 60) || "Our family";
  // Returns the family to join, or null for the very first account, which
  // sets up the site and needs no invite.
  const checkInvite = () => {
    if (!db.get(`SELECT 1 FROM members`)) return null;
    return familyByInvite(db, body.invite) ?? fail(403, "You need a current invite link from your family organizer.");
  };
  checkInvite(); // Turn strangers away before doing the slow hashing.
  const hash = await hashPassword(password);
  const paper = PAPERS[Math.floor(Math.random() * PAPERS.length)];

  // Checked again here, since someone else may have joined while hashing.
  const id = db.transaction(() => {
    const family = checkInvite();
    if (db.get(`SELECT 1 FROM members WHERE username = ?`, username)) fail(409, "That username is taken. Try another.");
    const { id } = db.get(
      `INSERT INTO members (username, name, password_hash, is_admin, paper) VALUES (?, ?, ?, ?, ?) RETURNING id`,
      username, name, hash, family ? 0 : 1, paper,
    );
    join(db, family?.id ?? createFamily(db, familyName), id);
    return id;
  });
  return { body: { me: ownProfile(getMemberRow(db, id)) }, cookie: startSession(request, db, id) };
}

// Recent wrong passwords, by username and address. Kept in memory: a restart
// clears it, which is harmless.
const failures = new Map();

async function checkPassword(request, member, username, password) {
  const now = Date.now();
  // Cloudflare puts the visitor's real address in this header.
  const key = `${username}|${request.headers["cf-connecting-ip"] ?? request.socket.remoteAddress}`;
  for (const [k, times] of failures) if (times.at(-1) < now - FAILURE_WINDOW) failures.delete(k);
  const recent = (failures.get(key) ?? []).filter((t) => t > now - FAILURE_WINDOW);
  if (recent.length >= MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, then try again.");

  // Counted before the slow check, so many tries at once can't slip through.
  failures.set(key, [...recent, now]);
  if (!member || !(await passwordMatches(password, member.password_hash))) return false;
  failures.delete(key);
  return true;
}

async function login({ request, db, body }) {
  const username = readUsername(body.username);
  const password = readPassword(body.password);
  const member = db.get(`SELECT * FROM members WHERE username = ?`, username);
  if (!(await checkPassword(request, member, username, password))) fail(401, "That username and password don't match.");
  return { body: { me: ownProfile(member) }, cookie: startSession(request, db, member.id) };
}

function logout({ request, db }) {
  const token = sessionToken(request);
  if (token) db.run(`DELETE FROM sessions WHERE token_hash = ?`, hashToken(token));
  return { cookie: sessionCookie(request, "", 0) };
}

// Also logs the person out everywhere.
function setPassword(db, memberId, hash) {
  db.run(`UPDATE members SET password_hash = ? WHERE id = ?`, hash, memberId);
  db.run(`DELETE FROM sessions WHERE member_id = ?`, memberId);
  db.run(`DELETE FROM resets WHERE member_id = ?`, memberId);
}

async function changePassword({ request, db, body, me }) {
  const next = readNewPassword(body.newPassword);
  if (!(await checkPassword(request, me, me.username, readPassword(body.password))))
    fail(400, "Your current password isn't right.");
  const hash = await hashPassword(next);
  db.transaction(() => setPassword(db, me.id, hash));
  return { cookie: startSession(request, db, me.id) };
}

function findReset(db, token) {
  const member = db.get(
    `SELECT m.id, m.username, m.name FROM resets r JOIN members m ON m.id = r.member_id
     WHERE r.token_hash = ? AND r.expires_at > ?`,
    hashToken(text(token, "Link", 200)), Date.now(),
  );
  return member ?? fail(404, "This reset link has expired or was already used. Ask for a new one.");
}

function lookupReset({ db, body }) {
  const { username, name } = findReset(db, body.token);
  return { body: { username, name } };
}

async function useReset({ request, db, body }) {
  const password = readNewPassword(body.password);
  findReset(db, body.token);
  const hash = await hashPassword(password);
  const id = db.transaction(() => {
    const member = findReset(db, body.token);
    setPassword(db, member.id, hash);
    return member.id;
  });
  return { body: { me: ownProfile(getMemberRow(db, id)) }, cookie: startSession(request, db, id) };
}

function updateProfile({ db, body, me }) {
  const name = text(body.name, "Name", 60, { required: true });
  const [month, day, year] = readDate("A birthday", body.birthMonth, body.birthDay, body.birthYear);
  if (!PAPERS.includes(body.paper)) fail(400, "Pick one of the wrapping papers.");
  const s = body.sizes ?? {};
  db.run(
    `UPDATE members SET name = ?, birth_month = ?, birth_day = ?, birth_year = ?,
    size_shirt = ?, size_pants = ?, size_shoe = ?, size_notes = ?, general = ?, paper = ? WHERE id = ?`,
    name, month, day, year,
    text(s.shirt, "Shirt size", 40), text(s.pants, "Pants size", 40), text(s.shoe, "Shoe size", 40),
    text(s.notes, "Other sizes", 500), text(body.general, "General", 1000), body.paper, me.id,
  );
  return { body: { me: ownProfile(getMemberRow(db, me.id)) } };
}

// ---------------------------------------------------------------- families

function lookupInvite({ db, body, me }) {
  const family = familyByInvite(db, body.invite) ?? fail(404, "This invite link no longer works. Ask for a new one.");
  const joined = !!me && !!db.get(`SELECT 1 FROM memberships WHERE family_id = ? AND member_id = ?`, family.id, me.id);
  return { body: { name: family.name, joined } };
}

function joinFamily({ db, body, me }) {
  const family = familyByInvite(db, body.invite) ?? fail(404, "This invite link no longer works. Ask for a new one.");
  join(db, family.id, me.id);
  return {};
}

// ---------------------------------------------------------------- organizer

function getOrganizer({ db }) {
  const families = db.all(`SELECT id, name, invite FROM families ORDER BY id`);
  const memberships = db.all(`SELECT family_id, member_id FROM memberships`);
  const members = db.all(`SELECT id, name FROM members ORDER BY name COLLATE NOCASE`).map((m) => ({
    ...m,
    families: memberships.filter((s) => s.member_id === m.id).map((s) => s.family_id),
  }));
  return { body: { families, members } };
}

const readFamilyName = (body) => text(body.name, "Family name", 60, { required: true });
const createFamily = (db, name) =>
  db.get(`INSERT INTO families (name, invite) VALUES (?, ?) RETURNING id`, name, randomToken(12)).id;

function addFamily({ db, body, me }) {
  const name = readFamilyName(body);
  const id = db.transaction(() => {
    const id = createFamily(db, name);
    join(db, id, me.id);
    return id;
  });
  return { body: { id } };
}

function changeFamily(db, sql, ...values) {
  if (!db.run(sql, ...values)) fail(404, "That family isn't here any more.");
  return {};
}
function renameFamily({ db, body, id }) {
  return changeFamily(db, `UPDATE families SET name = ? WHERE id = ?`, readFamilyName(body), id);
}
function deleteFamily({ db, id }) {
  return changeFamily(db, `DELETE FROM families WHERE id = ?`, id);
}
function renewInvite({ db, id }) {
  const invite = randomToken(12);
  changeFamily(db, `UPDATE families SET invite = ? WHERE id = ?`, invite, id);
  return { body: { invite } };
}

function addToFamily({ db, id, otherId }) {
  if (!db.get(`SELECT 1 FROM families WHERE id = ?`, id)) fail(404, "That family isn't here any more.");
  if (!getMemberRow(db, otherId)) fail(404, "That person isn't here any more.");
  join(db, id, otherId);
  return {};
}
function removeFromFamily({ db, id, otherId }) {
  db.run(`DELETE FROM memberships WHERE family_id = ? AND member_id = ?`, id, otherId);
  return {};
}

function createReset({ db, id }) {
  if (!getMemberRow(db, id)) fail(404, "That person isn't here any more.");
  return { body: { token: createResetToken(db, id) } };
}

function removeMember({ db, me, id }) {
  if (id === me.id) fail(400, "You can't remove yourself.");
  // Their wishlist and logins go too, and gifts they had reserved but not
  // given become available again (see the ON DELETE rules in db.js).
  const freed = db.all(
    `SELECT DISTINCT i.owner_id AS id FROM reservations r JOIN items i ON i.id = r.item_id
     WHERE r.member_id = ?1 AND r.given_at IS NULL AND i.surprise = 0
     UNION
     SELECT i.owner_id FROM contributions c JOIN pools p ON p.id = c.pool_id JOIN items i ON i.id = p.item_id
     WHERE c.member_id = ?1`,
    id,
  );
  db.transaction(() => {
    leavePools(db, id);
    db.run(
      `DELETE FROM items WHERE surprise = 1 AND id IN (SELECT item_id FROM reservations WHERE member_id = ? AND given_at IS NULL)`,
      id,
    );
    db.run(`DELETE FROM reservations WHERE member_id = ? AND given_at IS NULL`, id);
    db.run(`DELETE FROM members WHERE id = ?`, id);
  });
  for (const owner of freed) if (owner.id !== id) reservationsChanged(db, owner.id);
  return {};
}

// ---------------------------------------------------------------- wishlists

// How many of an item have been given, and how many are reserved but not given.
// One that people are still chipping in for counts as reserved.
const COUNTS = `
  (SELECT COALESCE(SUM(count), 0) FROM reservations WHERE item_id = i.id AND given_at IS NOT NULL) AS given,
  (SELECT COALESCE(SUM(count), 0) FROM reservations WHERE item_id = i.id AND given_at IS NULL)
    + (SELECT COUNT(*) FROM pools WHERE item_id = i.id AND reservation_id IS NULL) AS reserved,
  (SELECT COUNT(*) FROM pools WHERE item_id = i.id AND reservation_id IS NULL) AS collecting`;
const getItem = (db, id) => db.get(`SELECT i.*, ${COUNTS} FROM items i WHERE id = ?`, id);

function getFamily({ db, me }) {
  // Only families the viewer is in, so nobody learns about anyone's other ones.
  const families = db.all(
    `SELECT f.id, f.name FROM families f JOIN memberships s ON s.family_id = f.id
     WHERE s.member_id = ? ORDER BY f.id`,
    me.id,
  );
  const results = db.all(
    `SELECT m.*, COUNT(i.id) AS wishes, COUNT(CASE WHEN i.quantity > i.given + i.reserved OR i.collecting THEN 1 END) AS available
     FROM members m
     LEFT JOIN (SELECT i.*, ${COUNTS} FROM items i) i
       ON i.owner_id = m.id AND i.deleted_at IS NULL AND i.surprise = 0 AND i.quantity > i.given
     WHERE m.id = ?1 OR m.id IN (
       SELECT member_id FROM memberships
       WHERE family_id IN (SELECT family_id FROM memberships WHERE member_id = ?1))
     GROUP BY m.id ORDER BY m.name COLLATE NOCASE`,
    me.id,
  );
  return {
    body: {
      families,
      members: results.map((m) => ({
        ...publicProfile(m),
        wishes: m.wishes,
        ...labelsFor(db, me, m.id),
        // Leaving this out for yourself keeps your own reservations a surprise.
        ...(m.id !== me.id && { available: m.available }),
      })),
    },
  };
}

function getMember({ db, me, id }) {
  const member = getMemberRow(db, id);
  if (!member || !canSee(db, me, id)) fail(404, "That person isn't in your family here.");
  const results = db.all(
    `SELECT i.*, ${COUNTS}, ${PHOTO_VERSION} FROM items i WHERE owner_id = ? AND deleted_at IS NULL ORDER BY id DESC`,
    id,
  );
  const own = id === me.id;
  const mine = own
    ? []
    : db.all(
        `SELECT r.* FROM reservations r JOIN items i ON i.id = r.item_id
         WHERE r.member_id = ? AND i.owner_id = ? AND r.given_at IS NULL AND ${NOT_SHARED}`,
        me.id, id,
      );
  const pools = own ? [] : db.all(`${ACTIVE_POOLS} AND p.item_id IN (SELECT id FROM items WHERE owner_id = ?)`, id);
  // Never sent to the list's owner. Others learn how many are taken, but not
  // who took them.
  const reservationInfo = (i) => {
    const held = mine.filter((r) => r.item_id === i.id);
    const left = Math.max(0, i.quantity - i.given - i.reserved);
    const active = pools.find((p) => p.item_id === i.id);
    const pool = active ? describePool(db, me, active) : null;
    return {
      pool,
      canChipIn: pool ? pool.left > 0 : !!i.split && left > 0 && i.quantity - i.given === 1,
      left,
      mine: held.reduce((sum, r) => sum + r.count, 0),
      canRelease: held.some((r) => r.delivered_at === null),
      status: held.length || pool?.mine ? "mine" : left || pool?.left ? "open" : "taken",
    };
  };
  return {
    body: {
      member: { ...publicProfile(member), sizes: sizes(member), general: member.general, ...labelsFor(db, me, id) },
      items: results.filter((i) => !i.surprise || i.given).map((i) => ({
        id: i.id,
        name: i.name,
        description: i.description,
        link: i.link,
        photo: photoAddress(i),
        wanted: Math.max(0, i.quantity - i.given),
        given: i.given,
        price: i.price,
        split: !!i.split,
        ...(!own && reservationInfo(i)),
      })),
    },
  };
}

// Only ever the viewer's own labels: nobody sees what others call them.
function labelsFor(db, me, id) {
  const labels = db.all(`SELECT label FROM labels WHERE member_id = ? AND other_id = ?`, me.id, id).map((l) => l.label);
  const anniversary = labels.includes("partner")
    ? db.get(`SELECT month, day, year FROM anniversaries WHERE member_id = ? AND other_id = ?`, me.id, id)
    : null;
  return { labels, anniversary: anniversary ?? null };
}

function setAnniversary({ db, body, me, id }) {
  const [month, day, year] = readDate("An anniversary", body.month, body.day, body.year);
  if (!labelsFor(db, me, id).labels.includes("partner") || !canSee(db, me, id)) fail(400, "Choose Partner first.");
  if (month === null) db.run(`DELETE FROM anniversaries WHERE member_id = ? AND other_id = ?`, me.id, id);
  else {
    db.run(
      `INSERT OR REPLACE INTO anniversaries (member_id, other_id, month, day, year) VALUES (?, ?, ?, ?, ?)`,
      me.id, id, month, day, year,
    );
  }
  return {};
}

function setLabels({ db, body, me, id }) {
  const labels = body.labels;
  if (!Array.isArray(labels) || !labels.every((l) => LABELS.includes(l))) fail(400, "Pick from the labels shown.");
  if (id === me.id || !canSee(db, me, id)) fail(404, "That person isn't in your family here.");
  db.transaction(() => {
    db.run(`DELETE FROM labels WHERE member_id = ? AND other_id = ?`, me.id, id);
    for (const label of new Set(labels)) db.run(`INSERT INTO labels (member_id, other_id, label) VALUES (?, ?, ?)`, me.id, id, label);
  });
  return {};
}

const readItem = (body) => [
  text(body.name, "Name", 120, { required: true }),
  text(body.description, "Description", 1000),
  readLink(body.link),
];

// ---- photos

const PHOTO_VERSION = `(SELECT version FROM photos WHERE item_id = i.id) AS photo_version`;
const photoAddress = (item) => (item.photo_version ? `/api/items/${item.id}/photo?v=${item.photo_version}` : null);

const lookups = new Map(); // Member id to the times of their recent lookups.
async function findPhoto({ body, me }) {
  const link = readLink(body.link);
  if (!link) fail(400, "Add a link first.");
  const recent = (lookups.get(me.id) ?? []).filter((t) => t > Date.now() - 60_000);
  if (recent.length >= PHOTO_LOOKUPS_PER_MINUTE) fail(429, "That's a lot of links at once. Wait a minute, then try again.");
  lookups.set(me.id, [...recent, Date.now()]);
  const photo = await photoFromLink(link);
  return { body: { photo: photo && `data:${photo.type};base64,${photo.data.toString("base64")}` } };
}

// Returns undefined to keep the current photo, or null to remove it.
function readPhoto(value) {
  if (value === undefined || value === null) return value;
  const base64 = typeof value === "string" && value.match(/^data:image\/\w+;base64,([A-Za-z0-9+/=]+)$/)?.[1];
  const data = Buffer.from(base64 || "", "base64");
  const type = photoType(data);
  if (!["image/jpeg", "image/png", "image/webp"].includes(type)) fail(400, "That photo couldn't be read. Try another one.");
  if (data.length > MAX_PHOTO) fail(400, "That photo is too big.");
  return { type, data };
}
function savePhoto(db, itemId, photo) {
  if (photo === null) db.run(`DELETE FROM photos WHERE item_id = ?`, itemId);
  if (photo) {
    db.run(
      `INSERT OR REPLACE INTO photos (item_id, version, type, data) VALUES (?, ?, ?, ?)`,
      itemId, randomToken(6), photo.type, photo.data,
    );
  }
}

// Follows the same rules as the lists: whoever can see the item can see its photo.
function getPhoto({ db, me, id }) {
  const item = getItem(db, id);
  const mine = item && db.get(
    `SELECT 1 FROM reservations WHERE item_id = ?1 AND member_id = ?2
     UNION SELECT 1 FROM contributions c JOIN pools p ON p.id = c.pool_id WHERE p.item_id = ?1 AND c.member_id = ?2`,
    id, me.id,
  );
  const listed = item && item.deleted_at === null && canSee(db, me, item.owner_id) &&
    (!item.surprise || item.given || (item.collecting && item.owner_id !== me.id));
  const photo = (mine || listed) && db.get(`SELECT type, data FROM photos WHERE item_id = ?`, id);
  return photo ? { photo } : fail(404, "No photo.");
}

// How many are wanted, or null if it wasn't sent.
function readCount(value, label = "Quantity") {
  if (value === undefined || value === null || value === "") return null;
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1 || count > 99) fail(400, `${label} needs to be a number from 1 to 99.`);
  return count;
}

// Dollars as typed, turned into cents. Returns null if it was left empty.
function readMoney(value, label) {
  const typed = String(value ?? "").replace(/[$,\s]/g, "");
  if (!typed) return null;
  if (!/^(\d{1,6}(\.\d{0,2})?|\.\d{1,2})$/.test(typed) || !Number(typed)) fail(400, `${label} needs to be an amount like 25 or 19.99.`);
  return Math.round(Number(typed) * 100);
}
const dollars = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;

function checkSplit({ split, price, wanted }) {
  if (split && price === null) fail(400, "Add a price, so people know how much to chip in.");
  if (split && wanted > 1) fail(400, "People can only chip in when the quantity is 1.");
}

function addItem({ db, body, me }) {
  const item = readItem(body);
  const quantity = readCount(body.quantity) ?? 1;
  const price = readMoney(body.price, "Price");
  const split = body.split === true;
  checkSplit({ split, price, wanted: quantity });
  const photo = readPhoto(body.photo);
  const result = db.transaction(() => {
    const { id } = db.get(
      `INSERT INTO items (owner_id, name, description, link, quantity, price, split) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      me.id, ...item, quantity, price, Number(split),
    );
    savePhoto(db, id, photo);
    return { body: { id } };
  });
  listChanged(db, me.id);
  return result;
}

const ownWish = (db, me, id) => {
  const item = getItem(db, id);
  if (!item || item.owner_id !== me.id || item.deleted_at !== null || item.surprise || item.quantity <= item.given)
    fail(404, "That item is no longer on your list.");
  return item;
};

// Editing answers the same way whether or not the item is reserved or
// delivered, so the owner can't find out by trying. That includes lowering the
// quantity below what's reserved, or changing the price while people are
// chipping in: the givers see a note about it instead.
function editItem({ db, body, me, id }) {
  const values = readItem(body);
  const wanted = readCount(body.quantity);
  const photo = readPhoto(body.photo);
  const result = db.transaction(() => {
    const item = ownWish(db, me, id);
    // The owner edits how many they still want, on top of any already given.
    const quantity = wanted === null ? item.quantity : wanted + item.given;
    const price = body.price === undefined ? item.price : readMoney(body.price, "Price");
    const split = body.split === undefined ? !!item.split : body.split === true;
    checkSplit({ split, price, wanted: quantity - item.given });
    db.run(
      `UPDATE items SET name = ?, description = ?, link = ?, quantity = ?, price = ?, split = ? WHERE id = ?`,
      ...values, quantity, price, Number(split), id,
    );
    savePhoto(db, id, photo);
    return {};
  });
  listChanged(db, me.id);
  return result;
}

// Asked when an owner is about to remove an item. This is the only way they can
// learn that someone bought it, and only once it has been delivered to the giver
// or ordered with money from several people.
function checkBought({ db, me, id }) {
  ownWish(db, me, id);
  const bought = db.get(
    `SELECT 1 FROM reservations r LEFT JOIN pools p ON p.reservation_id = r.id
     WHERE r.item_id = ? AND r.given_at IS NULL AND (r.delivered_at IS NOT NULL OR p.ordered_at IS NOT NULL)`,
    id,
  );
  return { body: { bought: !!bought } };
}

function removeItem({ db, me, id }) {
  const result = db.transaction(() => {
    const item = ownWish(db, me, id);
    // If some were already given, keep those on record and just stop wanting more.
    if (item.given) db.run(`UPDATE items SET quantity = ? WHERE id = ?`, item.given, id);
    else db.run(`UPDATE items SET deleted_at = ? WHERE id = ?`, Date.now(), id);
    return {};
  });
  listChanged(db, me.id);
  return result;
}

// ---------------------------------------------------------------- reservations

// The item, if this person could give it.
function giveableItem(db, me, id, { shared = false } = {}) {
  const item = getItem(db, id);
  // Someone trying their own off-list gifts has to get the same answer as if there were none.
  if (item?.surprise && !shared && item.owner_id !== me.id && canSee(db, me, item.owner_id)) fail(404, "That gift isn't open for chipping in any more.");
  if (!item || (item.surprise && (!shared || item.owner_id === me.id)) || item.deleted_at !== null || !canSee(db, me, item.owner_id)) fail(404, "That item was just taken off the list.");
  if (item.owner_id === me.id) fail(400, "You can't reserve something from your own list.");
  return item;
}

function reserveItem({ db, body, me, id }) {
  const count = readCount(body.count, "How many") ?? 1;
  // Checked and saved in one transaction, so two people can't both get the last one.
  const result = db.transaction(() => {
    const item = giveableItem(db, me, id);
    const left = item.quantity - item.given - item.reserved;
    if (left <= 0) fail(409, "Someone else just reserved this one.");
    if (count > left) fail(409, `Only ${left} left to reserve.`);
    db.run(`INSERT INTO reservations (item_id, member_id, count) VALUES (?, ?, ?)`, id, me.id, count);
    return {};
  });
  reservationsChanged(db, getItem(db, id).owner_id);
  return result;
}

// Shared gifts are let go by pulling out of them instead.
const NOT_SHARED = `NOT EXISTS (SELECT 1 FROM pools WHERE reservation_id = r.id)`;
const NOT_RESERVED = "That gift isn't on your reserved list any more.";
// Runs a change to one of the giver's own reservations, then tells open pages about it.
function changeOwnReservation({ db, me, id }, tell, sql, ...values) {
  const pool = db.get(`SELECT * FROM pools WHERE reservation_id = ?`, id);
  const item = db.get(`SELECT i.owner_id FROM reservations r JOIN items i ON i.id = r.item_id WHERE r.id = ? AND r.member_id = ?`, id, me.id);
  if (!item || !db.run(sql, ...values, id, me.id)) fail(404, NOT_RESERVED);
  tell(db, item.owner_id);
  if (pool) poolChanged(db, pool, item.owner_id);
  return {};
}

// From the person's page: lets go of everything of this item that isn't ready to give yet.
function releaseItem({ db, me, id }) {
  if (!db.run(`DELETE FROM reservations AS r WHERE item_id = ? AND member_id = ? AND delivered_at IS NULL AND ${NOT_SHARED}`, id, me.id)) fail(404, NOT_RESERVED);
  reservationsChanged(db, getItem(db, id).owner_id);
  return {};
}

// A gift moves from reserved, to delivered to the giver, to given.
function releaseGift({ db, me, id }) {
  return changeOwnReservation({ db, me, id }, reservationsChanged, `DELETE FROM reservations AS r WHERE id = ? AND member_id = ? AND delivered_at IS NULL AND ${NOT_SHARED}`);
}
function readOccasion(body) {
  const occasion = body.occasion ?? "";
  if (occasion !== "" && !OCCASIONS.includes(occasion)) fail(400, "Pick one of the occasions.");
  return occasion;
}
function markDelivered({ db, body, me, id }) {
  return changeOwnReservation(
    { db, me, id },
    (_, owner) => giverChanged(me, owner),
    `UPDATE reservations SET delivered_at = ?, occasion = ? WHERE id = ? AND member_id = ? AND delivered_at IS NULL`,
    Date.now(), readOccasion(body),
  );
}
function undoDelivered({ db, me, id }) {
  return changeOwnReservation(
    { db, me, id },
    (_, owner) => giverChanged(me, owner),
    `UPDATE reservations SET delivered_at = NULL, occasion = ''
     WHERE id = ? AND member_id = ? AND delivered_at IS NOT NULL AND given_at IS NULL
       AND ((SELECT surprise FROM items WHERE id = item_id) = 0 OR id IN (SELECT reservation_id FROM pools))`,
  );
}
function setOccasion({ db, body, me, id }) {
  return changeOwnReservation(
    { db, me, id },
    (_, owner) => giverChanged(me, owner),
    `UPDATE reservations SET occasion = ? WHERE id = ? AND member_id = ? AND delivered_at IS NOT NULL`,
    readOccasion(body),
  );
}
function markGiven({ db, me, id }) {
  return changeOwnReservation(
    { db, me, id },
    listChanged,
    `UPDATE reservations SET given_at = ? WHERE id = ? AND member_id = ? AND delivered_at IS NOT NULL AND given_at IS NULL`,
    Date.now(),
  );
}
function undoGiven({ db, me, id }) {
  return changeOwnReservation(
    { db, me, id },
    listChanged,
    `UPDATE reservations SET given_at = NULL WHERE id = ? AND member_id = ? AND given_at IS NOT NULL`,
  );
}

// ---------------------------------------------------------------- chipping in

// A pool collects promises, not money. Once it's full, whoever put in the most
// is picked to order the gift, and gets a reservation for it. The others then
// pay them back on their own, and the orderer checks them off here.
const ACTIVE_POOLS = `
  SELECT p.*, r.member_id AS orderer_id, r.delivered_at, r.given_at
  FROM pools p LEFT JOIN reservations r ON r.id = p.reservation_id
  WHERE r.given_at IS NULL`;
const contributionsTo = (db, poolId) =>
  db.all(
    `SELECT c.*, m.name FROM contributions c LEFT JOIN members m ON m.id = c.member_id
     WHERE c.pool_id = ? ORDER BY c.amount DESC, c.id`,
    poolId,
  );
const myShare = (db, poolId, memberId) => db.get(`SELECT * FROM contributions WHERE pool_id = ? AND member_id = ?`, poolId, memberId);
const sum = (shares) => shares.reduce((total, c) => total + c.amount, 0);
// Once money has been spent or paid back, who owes what stays put.
const isLocked = (pool, shares) => !!(pool.ordered_at || pool.delivered_at || shares.some((c) => c.paid_at));

// Everyone who can reserve sees how far along it is. Only the people chipping
// in see each other, since they need to know who to pay.
function describePool(db, me, pool) {
  const shares = contributionsTo(db, pool.id);
  const mine = shares.find((c) => c.member_id === me.id);
  const raised = sum(shares);
  return {
    id: pool.id,
    total: pool.total,
    raised,
    left: pool.total - raised,
    mine: mine?.amount ?? 0,
    ...(mine && {
      ordered: !!pool.ordered_at,
      locked: isLocked(pool, shares),
      orderer: pool.reservation_id
        ? { me: pool.orderer_id === me.id, name: shares.find((c) => c.member_id !== null && c.member_id === pool.orderer_id)?.name ?? "Someone who left" }
        : null,
      people: shares.map((c) => ({
        id: c.member_id, name: c.name ?? "Someone who left", amount: c.amount, paid: !!c.paid_at,
        me: c.member_id === me.id, ordering: c.member_id !== null && c.member_id === pool.orderer_id,
      })),
    }),
  };
}

// An off-list gift only exists for the people chipping in, so it goes with them.
function dropPool(db, pool) {
  db.run(`DELETE FROM pools WHERE id = ?`, pool.id);
  db.run(`DELETE FROM items WHERE id = ? AND surprise = 1`, pool.item_id);
}

// Brings a pool in line with what's been promised, after any change to that.
function settlePool(db, id) {
  const pool = db.get(`SELECT * FROM pools WHERE id = ?`, id);
  const shares = contributionsTo(db, id);
  const full = sum(shares) >= pool.total;
  if ((!full || !shares.length) && pool.reservation_id) {
    db.run(`DELETE FROM reservations WHERE id = ?`, pool.reservation_id);
    db.run(`UPDATE pools SET reservation_id = NULL, ordered_at = NULL WHERE id = ?`, id);
  }
  if (!shares.length) dropPool(db, pool);
  else if (full && !pool.reservation_id) {
    const orderer = shares.find((c) => c.member_id !== null);
    if (!orderer) return dropPool(db, pool);
    const reservation = db.get(`INSERT INTO reservations (item_id, member_id) VALUES (?, ?) RETURNING id`, pool.item_id, orderer.member_id);
    db.run(`UPDATE pools SET reservation_id = ? WHERE id = ?`, reservation.id, id);
  }
}

// When someone's account is removed, their promise goes too, unless the gift
// was already ordered by someone else. If they were ordering, it opens up again.
function leavePools(db, memberId) {
  const pools = db.all(`${ACTIVE_POOLS} AND p.id IN (SELECT pool_id FROM contributions WHERE member_id = ?)`, memberId);
  for (const pool of pools) {
    const ordering = pool.orderer_id === memberId;
    if (!ordering && isLocked(pool, contributionsTo(db, pool.id))) continue;
    if (ordering) db.run(`UPDATE contributions SET paid_at = NULL WHERE pool_id = ?`, pool.id);
    db.run(`DELETE FROM contributions WHERE pool_id = ? AND member_id = ?`, pool.id, memberId);
    settlePool(db, pool.id);
  }
}

// Everything that still needs money, for people this person can see. Their own
// gifts are left out, so they never learn about them.
function getPools({ db, me }) {
  const pools = db.all(
    `SELECT p.id AS pool_id, i.*, ${PHOTO_VERSION}, m.name AS owner_name, m.birth_month, m.birth_day, m.paper
     FROM pools p JOIN items i ON i.id = p.item_id JOIN members m ON m.id = i.owner_id
     WHERE p.reservation_id IS NULL AND i.deleted_at IS NULL AND i.owner_id != ? ORDER BY p.id DESC`,
    me.id,
  );
  return {
    body: {
      pools: pools.filter((i) => canSee(db, me, i.owner_id)).map((i) => ({
        itemId: i.id,
        name: i.name,
        description: i.description,
        link: i.link,
        photo: photoAddress(i),
        price: i.price,
        surprise: !!i.surprise,
        pool: describePool(db, me, db.get(`${ACTIVE_POOLS} AND p.id = ?`, i.pool_id)),
        owner: { visible: true, id: i.owner_id, name: i.owner_name, paper: i.paper, birthMonth: i.birth_month, birthDay: i.birth_day },
      })),
    },
  };
}

// Starts a shared gift that isn't from the person's list.
function startPool({ db, body, me }) {
  const values = [readRecipient(db, me, body.ownerId), ...readItem(body)];
  const price = readMoney(body.price, "Price") ?? fail(400, "Add a price, so people know how much to chip in.");
  const amount = readMoney(body.amount, "Your part") ?? fail(400, "Enter how much you're chipping in.");
  if (amount >= price) fail(400, "Your part needs to be less than the price, so there's something left for others.");
  const photo = readPhoto(body.photo);
  const pool = db.transaction(() => {
    const item = db.get(
      `INSERT INTO items (owner_id, name, description, link, price, surprise) VALUES (?, ?, ?, ?, ?, 1) RETURNING id`,
      ...values, price,
    );
    savePhoto(db, item.id, photo);
    const pool = db.get(`INSERT INTO pools (item_id, total) VALUES (?, ?) RETURNING *`, item.id, price);
    db.run(`INSERT INTO contributions (pool_id, member_id, amount) VALUES (?, ?, ?)`, pool.id, me.id, amount);
    return pool;
  });
  poolChanged(db, pool, values[0]);
  return { body: { id: pool.id, itemId: pool.item_id } };
}

// Anyone chipping in can fix the details of an off-list gift.
function editPoolItem({ db, body, me, id }) {
  const values = readItem(body);
  const photo = readPhoto(body.photo);
  return changePool({ db, me, id }, (pool) => {
    if (isLocked(pool, pool.shares)) fail(409, "This gift was already ordered or paid for, so it can't change.");
    if (!db.run(`UPDATE items SET name = ?, description = ?, link = ? WHERE id = ? AND surprise = 1`, ...values, pool.item_id))
      fail(409, "Only the person whose list it's on can change that.");
    savePhoto(db, pool.item_id, photo);
  });
}

const LOCKED = "This gift was already ordered or paid for, so the amounts can't change.";

function chipIn({ db, body, me, id }) {
  const amount = readMoney(body.amount, "The amount") ?? fail(400, "Enter how much you'd like to chip in.");
  const { pool, item } = db.transaction(() => {
    const pools = db.all(`${ACTIVE_POOLS} AND p.item_id = ?`, id);
    // Off-list gifts are only open to others while they still need money.
    const item = giveableItem(db, me, id, { shared: pools.some((p) => !p.reservation_id || myShare(db, p.id, me.id)) });
    let [pool] = pools;
    if (!pool) {
      if (item.quantity - item.given - item.reserved <= 0) fail(409, "Someone else just reserved this one.");
      if (!item.split || item.quantity - item.given !== 1) fail(409, "This item isn't set up for chipping in any more.");
      // The total stays what it was when people started, even if the list changes.
      pool = db.get(`INSERT INTO pools (item_id, total) VALUES (?, ?) RETURNING *`, id, item.price);
    }
    const shares = contributionsTo(db, pool.id);
    if (isLocked(pool, shares)) fail(409, LOCKED);
    const left = pool.total - sum(shares.filter((c) => c.member_id !== me.id));
    if (left <= 0) fail(409, "The full amount was just covered.");
    if (amount > left) fail(409, `Only ${dollars(left)} is left to cover.`);
    db.run(
      `INSERT INTO contributions (pool_id, member_id, amount) VALUES (?, ?, ?)
       ON CONFLICT (pool_id, member_id) DO UPDATE SET amount = excluded.amount`,
      pool.id, me.id, amount,
    );
    settlePool(db, pool.id);
    return { pool, item };
  });
  poolChanged(db, pool, item.owner_id);
  const { reservation_id: full } = db.get(`SELECT reservation_id FROM pools WHERE id = ?`, pool.id);
  return { body: { full: full !== null } };
}

// Finds a shared gift this person is part of, and that isn't given yet.
function ownPool(db, me, id) {
  const pool = db.get(`${ACTIVE_POOLS} AND p.id = ?`, id);
  if (!pool || !myShare(db, id, me.id)) fail(404, "You're not chipping in for that gift any more.");
  return { ...pool, shares: contributionsTo(db, id), ownerId: getItem(db, pool.item_id).owner_id };
}
// Runs a change to one, then tells open pages about it.
function changePool({ db, me, id }, change) {
  const pool = db.transaction(() => {
    const pool = ownPool(db, me, id);
    change(pool);
    return pool;
  });
  poolChanged(db, pool, pool.ownerId);
  return {};
}
const onlyOrderer = (pool, me) => pool.orderer_id === me.id || fail(409, "Someone else is ordering this gift.");

function pullOut({ db, me, id }) {
  const pool = db.get(`${ACTIVE_POOLS} AND p.item_id = ? AND p.id IN (SELECT pool_id FROM contributions WHERE member_id = ?)`, id, me.id);
  return changePool({ db, me, id: pool?.id ?? 0 }, ({ id: poolId, shares, ...rest }) => {
    if (isLocked(rest, shares)) fail(409, LOCKED);
    db.run(`DELETE FROM contributions WHERE pool_id = ? AND member_id = ?`, poolId, me.id);
    settlePool(db, poolId);
  });
}

// For when the price changed, or tax and shipping need covering.
function setPoolTotal({ db, body, me, id }) {
  const total = readMoney(body.total, "The total") ?? fail(400, "Enter the total.");
  return changePool({ db, me, id }, (pool) => {
    if (isLocked(pool, pool.shares)) fail(409, LOCKED);
    if (total < sum(pool.shares)) fail(400, `People already chipped in ${dollars(sum(pool.shares))}, so the total can't be less.`);
    db.run(`UPDATE pools SET total = ? WHERE id = ?`, total, id);
    db.run(`UPDATE items SET price = ? WHERE id = ? AND surprise = 1`, total, pool.item_id);
    settlePool(db, id);
  });
}

function takeOverOrder({ db, me, id }) {
  return changePool({ db, me, id }, (pool) => {
    if (!pool.reservation_id) fail(409, "The full amount isn't covered any more.");
    if (isLocked(pool, pool.shares)) fail(409, "The gift was already ordered or paid for.");
    db.run(`UPDATE reservations SET member_id = ? WHERE id = ?`, me.id, pool.reservation_id);
  });
}
function markOrdered({ db, me, id }) {
  return changePool({ db, me, id }, (pool) => {
    onlyOrderer(pool, me);
    db.run(`UPDATE pools SET ordered_at = ? WHERE id = ?`, Date.now(), id);
  });
}
function undoOrdered({ db, me, id }) {
  return changePool({ db, me, id }, (pool) => {
    onlyOrderer(pool, me);
    db.run(`UPDATE pools SET ordered_at = NULL WHERE id = ?`, id);
  });
}

// Works after the gift is given too, since people often pay later.
function setPaidBack({ db, body, me, id, otherId }) {
  const pool = db.get(
    `SELECT p.*, i.owner_id FROM pools p JOIN reservations r ON r.id = p.reservation_id JOIN items i ON i.id = p.item_id
     WHERE p.id = ? AND r.member_id = ?`,
    id, me.id,
  );
  if (!pool || otherId === me.id) fail(404, "Only the person ordering the gift can check that off.");
  const paidAt = body.paid === true ? Date.now() : null;
  if (!db.run(`UPDATE contributions SET paid_at = ? WHERE pool_id = ? AND member_id = ?`, paidAt, id, otherId)) fail(404, "They're not chipping in any more.");
  poolChanged(db, pool, pool.owner_id);
  return {};
}

// ---------------------------------------------------------------- gifts

// Gifts that aren't from the person's list. They start out ready to give.
function readRecipient(db, me, ownerId) {
  if (!Number.isInteger(ownerId) || ownerId === me.id || !canSee(db, me, ownerId)) fail(400, "Choose who it's for.");
  return ownerId;
}
function addSurprise({ db, body, me }) {
  const values = [readRecipient(db, me, body.ownerId), ...readItem(body)];
  const occasion = readOccasion(body);
  const photo = readPhoto(body.photo);
  const result = db.transaction(() => {
    const item = db.get(`INSERT INTO items (owner_id, name, description, link, surprise) VALUES (?, ?, ?, ?, 1) RETURNING id`, ...values);
    const { id } = db.get(
      `INSERT INTO reservations (item_id, member_id, occasion, delivered_at) VALUES (?, ?, ?, ?) RETURNING id`,
      item.id, me.id, occasion, Date.now(),
    );
    savePhoto(db, item.id, photo);
    return { body: { id } };
  });
  giverChanged(me, values[0]);
  return result;
}
// Finds the item behind a gift the giver came up with and hasn't given yet.
function ownSurprise(db, me, id) {
  const gift = db.get(
    `SELECT i.id FROM reservations r JOIN items i ON i.id = r.item_id
     WHERE r.id = ? AND r.member_id = ? AND r.given_at IS NULL AND i.surprise = 1 AND ${NOT_SHARED}`,
    id, me.id,
  );
  return gift?.id ?? fail(404, "That gift isn't on your list any more.");
}
function editSurprise({ db, body, me, id }) {
  const values = [readRecipient(db, me, body.ownerId), ...readItem(body)];
  const occasion = readOccasion(body);
  const photo = readPhoto(body.photo);
  const result = db.transaction(() => {
    const itemId = ownSurprise(db, me, id);
    db.run(`UPDATE items SET owner_id = ?, name = ?, description = ?, link = ? WHERE id = ?`, ...values, itemId);
    db.run(`UPDATE reservations SET occasion = ? WHERE id = ?`, occasion, id);
    savePhoto(db, itemId, photo);
    return {};
  });
  giverChanged(me, values[0]);
  return result;
}
function removeSurprise({ db, me, id }) {
  db.run(`DELETE FROM items WHERE id = ?`, ownSurprise(db, me, id));
  return {};
}

function getGifts({ db, me }) {
  const results = db.all(
    `SELECT i.*, ${COUNTS}, ${PHOTO_VERSION}, m.name AS owner_name, m.birth_month, m.birth_day, m.paper,
       g.*
     FROM (
       SELECT r.id AS gift_id, r.item_id, r.count, r.occasion, r.delivered_at, r.given_at, NULL AS pool_id
       FROM reservations r WHERE r.member_id = ?1 AND ${NOT_SHARED}
       UNION ALL
       SELECT r.id, p.item_id, 1, COALESCE(r.occasion, ''), r.delivered_at, r.given_at, p.id
       FROM contributions c JOIN pools p ON p.id = c.pool_id LEFT JOIN reservations r ON r.id = p.reservation_id
       WHERE c.member_id = ?1
     ) g JOIN items i ON i.id = g.item_id JOIN members m ON m.id = i.owner_id
     ORDER BY g.given_at DESC, g.gift_id IS NOT NULL, g.gift_id DESC, g.pool_id DESC`,
    me.id,
  );
  return {
    body: {
      occasions: OCCASIONS,
      gifts: results.map((i) => {
        const wanted = Math.max(0, i.quantity - i.given);
        return {
          id: i.gift_id,
          itemId: i.id,
          name: i.name,
          description: i.description,
          link: i.link,
          photo: photoAddress(i),
          count: i.count,
          delivered: i.delivered_at !== null,
          givenAt: i.given_at,
          occasion: i.occasion,
          surprise: !!i.surprise,
          price: i.price,
          // Set for gifts people are chipping in for together.
          pool: i.pool_id && describePool(db, me, db.get(
            `SELECT p.*, r.member_id AS orderer_id, r.delivered_at FROM pools p
             LEFT JOIN reservations r ON r.id = p.reservation_id WHERE p.id = ?`,
            i.pool_id,
          )),
          removed: i.deleted_at !== null || wanted === 0,
          // The owner lowered the quantity after these were reserved.
          tooMany: i.reserved > wanted ? { wanted, reserved: i.reserved } : null,
          owner: {
            visible: canSee(db, me, i.owner_id),
            id: i.owner_id, name: i.owner_name, paper: i.paper,
            birthMonth: i.birth_month, birthDay: i.birth_day,
          },
        };
      }),
    },
  };
}
