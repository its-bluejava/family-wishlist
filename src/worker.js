import { ensureSchema } from "./schema.js";

const DAY = 86400_000;
const SESSION_LENGTH = 90 * DAY;
const RESET_LENGTH = 3 * DAY;
const FAILURE_WINDOW = 15 * 60_000;
const MAX_FAILURES = 10;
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    try {
      await ensureSchema(env.DB);
      const result = await route(request, url, env.DB);
      return json(result.body ?? { ok: true }, 200, result.cookie);
    } catch (error) {
      if (error instanceof HttpError) return json({ error: error.message }, error.status);
      console.error(error);
      return json({ error: "Something went wrong on the site. Try again in a moment." }, 500);
    }
  },
};

function json(body, status, cookie) {
  const headers = { "Content-Type": "application/json", "Cache-Control": "no-store" };
  if (cookie) headers["Set-Cookie"] = cookie;
  return new Response(JSON.stringify(body), { status, headers });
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

async function route(request, url, db) {
  for (const [method, pattern, handler, access] of ROUTES) {
    const match = url.pathname.match(pattern);
    if (!match || method !== request.method) continue;

    let body = {};
    if (method !== "GET") {
      // Browsers always send Origin on these; refusing other sites blocks forged requests.
      const origin = request.headers.get("Origin");
      if (origin && origin !== url.origin) fail(403, "That request came from another site.");
      if (method !== "DELETE") {
        if (!request.headers.get("Content-Type")?.startsWith("application/json")) fail(415, "Expected JSON.");
        body = await request.json().catch(() => fail(400, "That request could not be read."));
        if (!body || typeof body !== "object") fail(400, "That request could not be read.");
      }
    }

    const me = await currentMember(request, db);
    if (access !== "anyone" && !me) fail(401, "Please log in.");
    if (access === "admin" && !me.is_admin) fail(403, "Only the family organizer can do that.");
    return handler({ request, url, db, body, me, id: match[1] && Number(match[1]) });
  }
  fail(404, "Not found.");
}

// ---------------------------------------------------------------- helpers

const hex = (bytes) => [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomToken = (size = 32) => hex(crypto.getRandomValues(new Uint8Array(size)));
const sha256 = async (text) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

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

// The browser runs the slow password hashing (see public/api.js) and sends only
// the 256-bit result. The server salts and hashes that again before storing it,
// so a leaked database does not contain anything that can be used to log in.
function readKey(value) {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) fail(400, "Password is required.");
  return value;
}
async function hashKey(key) {
  const salt = randomToken(16);
  return { salt, hash: await sha256(`${salt}:${key}`) };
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
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}
const sessionToken = (request) => request.headers.get("Cookie")?.match(/(?:^|;\s*)session=([0-9a-f]{64})/)?.[1];

async function startSession(request, db, memberId) {
  const token = randomToken();
  await db.batch([
    db.prepare(`DELETE FROM sessions WHERE expires_at < ?`).bind(Date.now()),
    db
      .prepare(`INSERT INTO sessions (token_hash, member_id, expires_at) VALUES (?, ?, ?)`)
      .bind(await sha256(token), memberId, Date.now() + SESSION_LENGTH),
  ]);
  return sessionCookie(request, token, SESSION_LENGTH / 1000);
}

async function currentMember(request, db) {
  const token = sessionToken(request);
  if (!token) return null;
  return db
    .prepare(
      `SELECT m.* FROM sessions s JOIN members m ON m.id = s.member_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(await sha256(token), Date.now())
    .first();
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
const getMemberRow = (db, id) => db.prepare(`SELECT * FROM members WHERE id = ?`).bind(id).first();

// ---------------------------------------------------------------- accounts

async function getState({ db, me }) {
  if (me) return { body: { me: ownProfile(me) } };
  const count = await db.prepare(`SELECT COUNT(*) AS n FROM members`).first("n");
  return { body: { me: null, needsSetup: count === 0 } };
}

async function signup({ request, db, body }) {
  const username = readUsername(body.username);
  const name = text(body.name, "Name", 60, { required: true });
  const { salt, hash } = await hashKey(readKey(body.key));
  const paper = PAPERS[Math.floor(Math.random() * PAPERS.length)];

  // The very first account sets up the family. The condition is part of the
  // insert so two simultaneous sign-ups cannot both become the organizer.
  let created = await db
    .prepare(
      `INSERT INTO members (username, name, salt, password_hash, is_admin, paper)
       SELECT ?, ?, ?, ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM members) RETURNING id`,
    )
    .bind(username, name, salt, hash, paper)
    .first();

  if (created) {
    await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('invite', ?)`).bind(randomToken(12)).run();
  } else {
    const invite = await db.prepare(`SELECT value FROM settings WHERE key = 'invite'`).first("value");
    if (!invite || body.invite !== invite) fail(403, "You need a current invite link from your family organizer.");
    created = await db
      .prepare(
        `INSERT INTO members (username, name, salt, password_hash, paper) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (username) DO NOTHING RETURNING id`,
      )
      .bind(username, name, salt, hash, paper)
      .first();
    if (!created) fail(409, "That username is taken. Try another.");
  }
  const cookie = await startSession(request, db, created.id);
  return { body: { me: ownProfile(await getMemberRow(db, created.id)) }, cookie };
}

async function checkPassword(request, db, member, username, key) {
  const now = Date.now();
  const ip = request.headers.get("CF-Connecting-IP") ?? "local";
  const failureKey = `${username}|${ip}`;
  const failures = await db
    .prepare(`SELECT COUNT(*) AS n FROM login_failures WHERE key = ? AND at > ?`)
    .bind(failureKey, now - FAILURE_WINDOW)
    .first("n");
  if (failures >= MAX_FAILURES) fail(429, "Too many tries. Wait 15 minutes, then try again.");

  if (member && (await sha256(`${member.salt}:${key}`)) === member.password_hash) {
    if (failures) await db.prepare(`DELETE FROM login_failures WHERE key = ?`).bind(failureKey).run();
    return true;
  }
  await db.batch([
    db.prepare(`DELETE FROM login_failures WHERE at < ?`).bind(now - FAILURE_WINDOW),
    db.prepare(`INSERT INTO login_failures (key, at) VALUES (?, ?)`).bind(failureKey, now),
  ]);
  return false;
}

async function login({ request, db, body }) {
  const username = readUsername(body.username);
  const key = readKey(body.key);
  const member = await db.prepare(`SELECT * FROM members WHERE username = ?`).bind(username).first();
  if (!(await checkPassword(request, db, member, username, key))) fail(401, "That username and password don't match.");
  return { body: { me: ownProfile(member) }, cookie: await startSession(request, db, member.id) };
}

async function logout({ request, db }) {
  const token = sessionToken(request);
  if (token) await db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).bind(await sha256(token)).run();
  return { cookie: sessionCookie(request, "", 0) };
}

async function setPassword(db, memberId, key) {
  const { salt, hash } = await hashKey(key);
  await db.batch([
    db.prepare(`UPDATE members SET salt = ?, password_hash = ? WHERE id = ?`).bind(salt, hash, memberId),
    db.prepare(`DELETE FROM sessions WHERE member_id = ?`).bind(memberId),
    db.prepare(`DELETE FROM resets WHERE member_id = ?`).bind(memberId),
  ]);
}

async function changePassword({ request, db, body, me }) {
  const newKey = readKey(body.newKey);
  if (!(await checkPassword(request, db, me, me.username, readKey(body.key))))
    fail(400, "Your current password isn't right.");
  await setPassword(db, me.id, newKey);
  return { cookie: await startSession(request, db, me.id) };
}

async function findReset(db, token) {
  const row = await db
    .prepare(
      `SELECT m.id, m.username, m.name FROM resets r JOIN members m ON m.id = r.member_id
       WHERE r.token_hash = ? AND r.expires_at > ?`,
    )
    .bind(await sha256(text(token, "Link", 200)), Date.now())
    .first();
  return row ?? fail(404, "This reset link has expired or was already used. Ask for a new one.");
}

async function lookupReset({ db, body }) {
  const { username, name } = await findReset(db, body.token);
  return { body: { username, name } };
}

async function useReset({ request, db, body }) {
  const key = readKey(body.key);
  const member = await findReset(db, body.token);
  await setPassword(db, member.id, key);
  return {
    body: { me: ownProfile(await getMemberRow(db, member.id)) },
    cookie: await startSession(request, db, member.id),
  };
}

async function updateProfile({ db, body, me }) {
  const name = text(body.name, "Name", 60, { required: true });
  const [month, day, year] = readBirthday(body);
  if (!PAPERS.includes(body.paper)) fail(400, "Pick one of the wrapping papers.");
  const s = body.sizes ?? {};
  await db
    .prepare(
      `UPDATE members SET name = ?, birth_month = ?, birth_day = ?, birth_year = ?,
         size_shirt = ?, size_pants = ?, size_shoe = ?, size_notes = ?, paper = ? WHERE id = ?`,
    )
    .bind(
      name, month, day, year,
      text(s.shirt, "Shirt size", 40), text(s.pants, "Pants size", 40), text(s.shoe, "Shoe size", 40),
      text(s.notes, "Other sizes", 500), body.paper, me.id,
    )
    .run();
  return { body: { me: ownProfile(await getMemberRow(db, me.id)) } };
}

// ---------------------------------------------------------------- organizer

async function getInvite({ db }) {
  return { body: { code: await db.prepare(`SELECT value FROM settings WHERE key = 'invite'`).first("value") } };
}

async function renewInvite({ db }) {
  const code = randomToken(12);
  await db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('invite', ?)`).bind(code).run();
  return { body: { code } };
}

async function createReset({ db, id }) {
  if (!(await getMemberRow(db, id))) fail(404, "That person isn't here any more.");
  const token = randomToken();
  await db.batch([
    db.prepare(`DELETE FROM resets WHERE member_id = ?`).bind(id),
    db
      .prepare(`INSERT INTO resets (token_hash, member_id, expires_at) VALUES (?, ?, ?)`)
      .bind(await sha256(token), id, Date.now() + RESET_LENGTH),
  ]);
  return { body: { token } };
}

async function removeMember({ db, me, id }) {
  if (id === me.id) fail(400, "You can't remove yourself.");
  await db.batch([
    // Gifts they had reserved but not given become available again.
    db.prepare(`UPDATE items SET reserved_by = NULL WHERE reserved_by = ?`).bind(id),
    db.prepare(`DELETE FROM items WHERE owner_id = ?`).bind(id),
    db.prepare(`DELETE FROM sessions WHERE member_id = ?`).bind(id),
    db.prepare(`DELETE FROM resets WHERE member_id = ?`).bind(id),
    db.prepare(`DELETE FROM members WHERE id = ?`).bind(id),
  ]);
  return {};
}

// ---------------------------------------------------------------- wishlists

async function getFamily({ db, me }) {
  const { results } = await db
    .prepare(
      `SELECT m.*, COUNT(i.id) AS wishes, COUNT(i.id) - COUNT(i.reserved_by) AS available
       FROM members m
       LEFT JOIN items i ON i.owner_id = m.id AND i.deleted_at IS NULL AND i.received_at IS NULL
       GROUP BY m.id ORDER BY m.name COLLATE NOCASE`,
    )
    .all();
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

async function getMember({ db, me, id }) {
  const member = await getMemberRow(db, id);
  if (!member) fail(404, "That person isn't here any more.");
  const { results } = await db
    .prepare(`SELECT * FROM items WHERE owner_id = ? AND deleted_at IS NULL ORDER BY id DESC`)
    .bind(id)
    .all();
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

async function addItem({ db, body, me }) {
  const id = await db
    .prepare(`INSERT INTO items (owner_id, name, description, link) VALUES (?, ?, ?, ?) RETURNING id`)
    .bind(me.id, ...readItem(body))
    .first("id");
  return { body: { id } };
}

// Editing and removing answer the same way whether or not the item is
// reserved, so the owner can't find out by trying.
async function editItem({ db, body, me, id }) {
  const { meta } = await db
    .prepare(
      `UPDATE items SET name = ?, description = ?, link = ?
       WHERE id = ? AND owner_id = ? AND deleted_at IS NULL AND received_at IS NULL`,
    )
    .bind(...readItem(body), id, me.id)
    .run();
  if (!meta.changes) fail(404, "That item is no longer on your list.");
  return {};
}

async function removeItem({ db, me, id }) {
  const { meta } = await db
    .prepare(`UPDATE items SET deleted_at = ? WHERE id = ? AND owner_id = ? AND deleted_at IS NULL`)
    .bind(Date.now(), id, me.id)
    .run();
  if (!meta.changes) fail(404, "That item is no longer on your list.");
  return {};
}

// ---------------------------------------------------------------- reservations

async function reserveItem({ db, me, id }) {
  // One statement checks and claims the item, so only one person can win.
  const { meta } = await db
    .prepare(
      `UPDATE items SET reserved_by = ?
       WHERE id = ? AND owner_id <> ? AND reserved_by IS NULL AND received_at IS NULL AND deleted_at IS NULL`,
    )
    .bind(me.id, id, me.id)
    .run();
  if (meta.changes) return {};

  const item = await db.prepare(`SELECT * FROM items WHERE id = ?`).bind(id).first();
  if (!item || item.deleted_at) fail(404, "That item was just taken off the list.");
  if (item.owner_id === me.id) fail(400, "You can't reserve something from your own list.");
  if (item.reserved_by !== me.id) fail(409, "Someone else just reserved this one.");
  return {};
}

async function changeOwnReservation(db, sql, ...values) {
  const { meta } = await db.prepare(sql).bind(...values).run();
  if (!meta.changes) fail(404, "That gift isn't on your reserved list any more.");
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

async function getGifts({ db, me }) {
  const { results } = await db
    .prepare(
      `SELECT i.*, m.name AS owner_name, m.birth_month, m.birth_day, m.paper
       FROM items i JOIN members m ON m.id = i.owner_id
       WHERE i.reserved_by = ? ORDER BY i.received_at DESC, i.id DESC`,
    )
    .bind(me.id)
    .all();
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
