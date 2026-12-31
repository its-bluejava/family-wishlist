import { hashPassword, hashToken, passwordMatches, randomToken } from "./passwords.js";
import { createResetToken } from "./resets.js";

const SESSION_LENGTH = 90 * 86400_000;
const FAILURE_WINDOW = 15 * 60_000;
const MAX_FAILURES = 10;
const MAX_BODY = 64 * 1024;
const PAPERS = ["stripes", "dots", "checks", "zigzag", "confetti", "waves"];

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
    if (size > MAX_BODY) fail(413, "That's too much text.");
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
  ["GET", /^\/api\/family$/, getFamily, "member"],
  ["GET", /^\/api\/members\/(\d+)$/, getMember, "member"],
  ["PUT", /^\/api\/me$/, updateProfile, "member"],
  ["PUT", /^\/api\/me\/password$/, changePassword, "member"],
  ["POST", /^\/api\/items$/, addItem, "member"],
  ["PUT", /^\/api\/items\/(\d+)$/, editItem, "member"],
  ["DELETE", /^\/api\/items\/(\d+)$/, removeItem, "member"],
  ["POST", /^\/api\/items\/(\d+)\/reserve$/, reserveItem, "member"],
  ["POST", /^\/api\/items\/(\d+)\/release$/, releaseItem, "member"],
  ["POST", /^\/api\/items\/(\d+)\/received$/, markReceived, "member"],
  ["POST", /^\/api\/items\/(\d+)\/not-received$/, undoReceived, "member"],
  ["GET", /^\/api\/gifts$/, getGifts, "member"],
  ["GET", /^\/api\/invite$/, getInvite, "admin"],
  ["POST", /^\/api\/invite$/, renewInvite, "admin"],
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
    if (access === "admin" && !me.is_admin) fail(403, "Only the family organizer can do that.");
    return handler({ request, db, body, me, id: match[1] && Number(match[1]) });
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

function readBirthday({ birthMonth, birthDay, birthYear }) {
  if (!birthMonth && !birthDay && !birthYear) return [null, null, null];
  const month = Number(birthMonth);
  const day = Number(birthDay);
  const year = birthYear ? Number(birthYear) : null;
  if (!month || !day) fail(400, "A birthday needs both a month and a day.");
  if (year !== null && !(Number.isInteger(year) && year >= 1900 && year <= new Date().getUTCFullYear()))
    fail(400, "That birth year doesn't look right.");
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
const ownProfile = (m) => ({ ...publicProfile(m), username: m.username, isAdmin: !!m.is_admin, sizes: sizes(m) });
const getMemberRow = (db, id) => db.get(`SELECT * FROM members WHERE id = ?`, id);
const getInviteCode = (db) => db.get(`SELECT value FROM settings WHERE key = 'invite'`)?.value;
const setInviteCode = (db, code) => db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES ('invite', ?)`, code);

// ---------------------------------------------------------------- accounts

function getState({ db, me }) {
  if (me) return { body: { me: ownProfile(me) } };
  return { body: { me: null, needsSetup: !db.get(`SELECT 1 FROM members`) } };
}

async function signup({ request, db, body }) {
  const username = readUsername(body.username);
  const name = text(body.name, "Name", 60, { required: true });
  const password = readNewPassword(body.password);
  const checkInvite = () => {
    // The very first account sets up the family and needs no invite.
    const first = !db.get(`SELECT 1 FROM members`);
    if (!first && body.invite !== getInviteCode(db)) fail(403, "You need a current invite link from your family organizer.");
    return first;
  };
  checkInvite(); // Turn strangers away before doing the slow hashing.
  const hash = await hashPassword(password);
  const paper = PAPERS[Math.floor(Math.random() * PAPERS.length)];

  // Checked again here, since someone else may have joined while hashing.
  const id = db.transaction(() => {
    const first = checkInvite();
    if (db.get(`SELECT 1 FROM members WHERE username = ?`, username)) fail(409, "That username is taken. Try another.");
    if (first) setInviteCode(db, randomToken(12));
    return db.get(
      `INSERT INTO members (username, name, password_hash, is_admin, paper) VALUES (?, ?, ?, ?, ?) RETURNING id`,
      username, name, hash, first ? 1 : 0, paper,
    ).id;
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
  const [month, day, year] = readBirthday(body);
  if (!PAPERS.includes(body.paper)) fail(400, "Pick one of the wrapping papers.");
  const s = body.sizes ?? {};
  db.run(
    `UPDATE members SET name = ?, birth_month = ?, birth_day = ?, birth_year = ?,
    size_shirt = ?, size_pants = ?, size_shoe = ?, size_notes = ?, paper = ? WHERE id = ?`,
    name, month, day, year,
    text(s.shirt, "Shirt size", 40), text(s.pants, "Pants size", 40), text(s.shoe, "Shoe size", 40),
    text(s.notes, "Other sizes", 500), body.paper, me.id,
  );
  return { body: { me: ownProfile(getMemberRow(db, me.id)) } };
}

// ---------------------------------------------------------------- organizer

function getInvite({ db }) {
  return { body: { code: getInviteCode(db) } };
}

function renewInvite({ db }) {
  const code = randomToken(12);
  setInviteCode(db, code);
  return { body: { code } };
}

function createReset({ db, id }) {
  if (!getMemberRow(db, id)) fail(404, "That person isn't here any more.");
  return { body: { token: createResetToken(db, id) } };
}

function removeMember({ db, me, id }) {
  if (id === me.id) fail(400, "You can't remove yourself.");
  // Their wishlist and logins go too, and gifts they had reserved but not
  // given become available again (see the ON DELETE rules in db.js).
  db.run(`DELETE FROM members WHERE id = ?`, id);
  return {};
}

// ---------------------------------------------------------------- wishlists

function getFamily({ db, me }) {
  const results = db.all(
    `SELECT m.*, COUNT(i.id) AS wishes, COUNT(i.id) - COUNT(i.reserved_by) AS available
     FROM members m
     LEFT JOIN items i ON i.owner_id = m.id AND i.deleted_at IS NULL AND i.received_at IS NULL
     GROUP BY m.id ORDER BY m.name COLLATE NOCASE`,
  );
  return {
    body: {
      members: results.map((m) => ({
        ...publicProfile(m),
        wishes: m.wishes,
        // Leaving this out for yourself keeps your own reservations a surprise.
        ...(m.id !== me.id && { available: m.available }),
      })),
    },
  };
}

function getMember({ db, me, id }) {
  const member = getMemberRow(db, id);
  if (!member) fail(404, "That person isn't here any more.");
  const results = db.all(`SELECT * FROM items WHERE owner_id = ? AND deleted_at IS NULL ORDER BY id DESC`, id);
  const own = id === me.id;
  return {
    body: {
      member: { ...publicProfile(member), sizes: sizes(member) },
      items: results.map((i) => ({
        id: i.id,
        name: i.name,
        description: i.description,
        link: i.link,
        received: i.received_at !== null,
        // Never sent to the list's owner. Others learn that an item is taken,
        // but not who took it.
        ...(!own && { status: i.reserved_by === null ? "open" : i.reserved_by === me.id ? "mine" : "taken" }),
      })),
    },
  };
}

const readItem = (body) => [
  text(body.name, "Name", 120, { required: true }),
  text(body.description, "Description", 1000),
  readLink(body.link),
];

function addItem({ db, body, me }) {
  const { id } = db.get(
    `INSERT INTO items (owner_id, name, description, link) VALUES (?, ?, ?, ?) RETURNING id`,
    me.id, ...readItem(body),
  );
  return { body: { id } };
}

// Editing and removing answer the same way whether or not the item is
// reserved, so the owner can't find out by trying.
function editItem({ db, body, me, id }) {
  const changed = db.run(
    `UPDATE items SET name = ?, description = ?, link = ?
    WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND received_at IS NULL`,
    ...readItem(body), id, me.id,
  );
  if (!changed) fail(404, "That item is no longer on your list.");
  return {};
}

function removeItem({ db, me, id }) {
  const changed = db.run(`UPDATE items SET deleted_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL`, Date.now(), id, me.id);
  if (!changed) fail(404, "That item is no longer on your list.");
  return {};
}

// ---------------------------------------------------------------- reservations

function reserveItem({ db, me, id }) {
  // One statement checks and claims the item, so only one person can win.
  const changed = db.run(
    `UPDATE items SET reserved_by = ?
    WHERE id = ? AND owner_id <> ? AND reserved_by IS NULL AND received_at IS NULL AND deleted_at IS NULL`,
    me.id, id, me.id,
  );
  if (changed) return {};

  const item = db.get(`SELECT * FROM items WHERE id = ?`, id);
  if (!item || item.deleted_at) fail(404, "That item was just taken off the list.");
  if (item.owner_id === me.id) fail(400, "You can't reserve something from your own list.");
  if (item.reserved_by !== me.id) fail(409, "Someone else just reserved this one.");
  return {};
}

function changeOwnReservation(db, sql, ...values) {
  const changed = db.run(sql, ...values);
  if (!changed) fail(404, "That gift isn't on your reserved list any more.");
  return {};
}

function releaseItem({ db, me, id }) {
  return changeOwnReservation(
    db,
    `UPDATE items SET reserved_by = NULL WHERE id = ? AND reserved_by = ? AND received_at IS NULL`,
    id, me.id,
  );
}
function markReceived({ db, me, id }) {
  return changeOwnReservation(
    db,
    `UPDATE items SET received_at = ? WHERE id = ? AND reserved_by = ? AND received_at IS NULL`,
    Date.now(), id, me.id,
  );
}
function undoReceived({ db, me, id }) {
  return changeOwnReservation(
    db,
    `UPDATE items SET received_at = NULL WHERE id = ? AND reserved_by = ? AND received_at IS NOT NULL`,
    id, me.id,
  );
}

function getGifts({ db, me }) {
  const results = db.all(
    `SELECT i.*, m.name AS owner_name, m.birth_month, m.birth_day, m.paper
    FROM items i JOIN members m ON m.id = i.owner_id
    WHERE i.reserved_by = ? ORDER BY i.received_at DESC, i.id DESC`,
    me.id,
  );
  return {
    body: {
      gifts: results.map((i) => ({
        id: i.id,
        name: i.name,
        description: i.description,
        link: i.link,
        received: i.received_at !== null,
        removed: i.deleted_at !== null,
        owner: {
          id: i.owner_id, name: i.owner_name, paper: i.paper,
          birthMonth: i.birth_month, birthDay: i.birth_day,
        },
      })),
    },
  };
}
