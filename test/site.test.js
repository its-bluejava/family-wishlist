// Runs the real server with a throwaway database, then talks to it over HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nextBirthday } from "../public/dates.js";

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), "wishlist-test-"));
let server;

before(async () => {
  server = spawn(process.execPath, ["src/server.js"], { env: { ...process.env, PORT, DATA_DIR: dir }, stdio: ["ignore", "ignore", "inherit"] });
  for (let i = 0; i < 120; i++) {
    if (await fetch(`${BASE}/api/state`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("The local server did not start.");
});
after(async () => {
  server.kill();
  await once(server, "exit");
  rmSync(dir, { recursive: true, force: true });
});

const pw = (c) => c.repeat(10);
function client() {
  let cookie = "";
  return async (method, path, body, headers = {}) => {
    const r = await fetch(`${BASE}/api/${path}`, {
      method,
      headers: { cookie, ...(body || method === "POST" ? { "Content-Type": "application/json" } : {}), ...headers },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
    });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
}
const people = {};
const listOf = async (viewer, person) => (await people[viewer]("GET", `members/${people[person].id}`)).body.items;

test("the first person becomes organizer, and others need the invite", async () => {
  const anyone = client();
  assert.equal((await anyone("GET", "state")).body.needsSetup, true);
  assert.equal((await anyone("GET", "family")).status, 401);

  people.ana = client();
  const ana = (await people.ana("POST", "signup", { username: "Ana", name: "Ana", password: pw("a") })).body.me;
  assert.equal(ana.isAdmin, true);
  people.ana.id = ana.id;
  assert.equal((await anyone("POST", "signup", { username: "eve", name: "Eve", password: pw("e"), invite: "guess" })).status, 403);
  assert.equal((await anyone("POST", "signup", { username: "eve", name: "Eve", password: pw("e") })).status, 403);

  const { code } = (await people.ana("GET", "invite")).body;
  for (const name of ["ben", "cat"]) {
    people[name] = client();
    const { me } = (await people[name]("POST", "signup", { username: name, name, password: pw("b"), invite: code })).body;
    assert.equal(me.isAdmin, false);
    people[name].id = me.id;
  }
  assert.equal((await client()("POST", "signup", { username: "dan", name: "x", password: "short", invite: code })).status, 400);
  assert.equal((await client()("POST", "signup", { username: "BEN", name: "x", password: pw("b"), invite: code })).status, 409);
  assert.equal((await people.ben("GET", "invite")).status, 403);
  assert.equal((await people.ben("DELETE", `members/${people.cat.id}`)).status, 403);
});

test("profiles validate birthdays and keep sizes", async () => {
  const profile = { name: "Ana", paper: "dots", birthMonth: "2", birthDay: "29", birthYear: "", sizes: { shirt: "M", shoe: "8" } };
  assert.equal((await people.ana("PUT", "me", { ...profile, birthYear: "2001" })).status, 400);
  assert.equal((await people.ana("PUT", "me", { ...profile, birthDay: "" })).status, 400);
  assert.equal((await people.ana("PUT", "me", profile)).status, 200);
  const { member } = (await people.ben("GET", `members/${people.ana.id}`)).body;
  assert.deepEqual([member.birthMonth, member.birthDay, member.sizes.shirt, member.sizes.shoe], [2, 29, "M", "8"]);
});

test("links are optional, and unsafe ones are refused", async () => {
  assert.equal((await people.ana("POST", "items", { name: "x", link: "javascript:alert(1)" })).status, 400);
  assert.equal((await people.ana("POST", "items", { name: "" })).status, 400);
  assert.equal((await people.ana("POST", "items", { name: "Kite", link: "shop.example/kite" })).status, 200);
  assert.equal((await people.ana("POST", "items", { name: "Hug" })).status, 200);
  const [hug, kite] = await listOf("ben", "ana");
  assert.equal(kite.link, "https://shop.example/kite");
  assert.equal(hug.link, "");
});

test("when several people reserve at once, exactly one wins", async () => {
  const { id } = (await people.ana("POST", "items", { name: "Contested" })).body;
  const tries = await Promise.all(["ben", "cat", "ben", "cat"].map(async (n) => [n, (await people[n]("POST", `items/${id}/reserve`)).status]));
  const winners = new Set(tries.filter(([, s]) => s === 200).map(([n]) => n));
  assert.equal(winners.size, 1);
  assert.ok(tries.some(([, s]) => s === 409));
  assert.equal((await people[[...winners][0]]("POST", `items/${id}/release`)).status, 200);
  await people.ana("DELETE", `items/${id}`);
});

test("reservations are private to the reserver and hidden from the owner", async () => {
  const kite = (await listOf("ben", "ana")).find((i) => i.name === "Kite");
  const ownerBefore = [(await people.ana("GET", "family")).body, await listOf("ana", "ana")];
  assert.equal((await people.ben("POST", `items/${kite.id}/reserve`)).status, 200);
  assert.deepEqual([(await people.ana("GET", "family")).body, await listOf("ana", "ana")], ownerBefore);
  assert.equal((await people.ana("POST", `items/${kite.id}/reserve`)).status, 400);

  const seenByCat = (await listOf("cat", "ana")).find((i) => i.id === kite.id);
  assert.equal(seenByCat.status, "taken");
  assert.ok(!JSON.stringify(seenByCat).includes("ben"));
  assert.equal((await people.cat("POST", `items/${kite.id}/release`)).status, 404);
  assert.equal((await people.cat("POST", `items/${kite.id}/received`)).status, 404);
  assert.equal((await people.cat("GET", "gifts")).body.gifts.length, 0);
  assert.equal((await people.ben("GET", "gifts")).body.gifts[0].name, "Kite");
});

test("received gifts leave the wishlist, and can be undone", async () => {
  const gift = (await people.ben("GET", "gifts")).body.gifts[0];
  assert.equal((await people.ben("POST", `items/${gift.id}/received`)).status, 200);
  assert.equal((await listOf("ana", "ana")).find((i) => i.id === gift.id).received, true);
  assert.equal((await people.cat("POST", `items/${gift.id}/reserve`)).status, 409);
  await people.ben("POST", `items/${gift.id}/not-received`);
  assert.equal((await listOf("ana", "ana")).find((i) => i.id === gift.id).received, false);
  assert.equal((await listOf("cat", "ana")).find((i) => i.id === gift.id).status, "taken");
});

test("only owners change their items, and the giver keeps a removed one", async () => {
  const gift = (await people.ben("GET", "gifts")).body.gifts[0];
  assert.equal((await people.cat("PUT", `items/${gift.id}`, { name: "Mine" })).status, 404);
  assert.equal((await people.cat("DELETE", `items/${gift.id}`)).status, 404);
  assert.equal((await people.ana("DELETE", `items/${gift.id}`)).status, 200);
  assert.equal((await people.ben("GET", "gifts")).body.gifts[0].removed, true);
  assert.ok(!(await listOf("cat", "ana")).some((i) => i.id === gift.id));
});

test("reset links work once and log out old devices", async () => {
  const { token } = (await people.ana("POST", `members/${people.cat.id}/reset`)).body;
  const cat = client();
  assert.equal((await cat("POST", "reset/lookup", { token })).body.username, "cat");
  assert.equal((await cat("POST", "reset", { token, password: pw("c") })).status, 200);
  assert.equal((await cat("POST", "reset", { token, password: pw("d") })).status, 404);
  assert.equal((await people.cat("GET", "family")).status, 401);
  assert.equal((await client()("POST", "login", { username: "cat", password: pw("b") })).status, 401);
  assert.equal((await people.cat("POST", "login", { username: "CAT", password: pw("c") })).status, 200);
});

test("changing a password needs the old one", async () => {
  assert.equal((await people.ben("PUT", "me/password", { password: pw("x"), newPassword: pw("n") })).status, 400);
  assert.equal((await people.ben("PUT", "me/password", { password: pw("b"), newPassword: pw("n") })).status, 200);
  assert.equal((await people.ben("GET", "family")).status, 200);
  assert.equal((await client()("POST", "login", { username: "ben", password: pw("b") })).status, 401);
});

test("a locked-out organizer can reset from the server", async () => {
  const out = execFileSync(process.execPath, ["src/reset-link.js", "Ana"], { env: { ...process.env, DATA_DIR: dir }, stdio: ["ignore", "pipe", "ignore"] });
  const token = String(out).match(/reset#(\w+)/)[1];
  assert.equal((await people.ana("POST", "reset", { token, password: pw("z") })).status, 200);
});

test("cookies are https-only behind the tunnel, and only site files are served", async () => {
  const r = await fetch(`${BASE}/api/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https" },
    body: JSON.stringify({ username: "ana", password: pw("z") }),
  });
  assert.match(r.headers.get("set-cookie"), /HttpOnly.*Secure/);
  assert.match(await (await fetch(`${BASE}/my-list`)).text(), /<!doctype html>/);
  for (const path of ["/..%2fsrc/api.js", "/src/api.js", "/data/wishlist.db"]) assert.equal((await fetch(BASE + path)).status, 404);
});

test("removing someone frees what they had reserved", async () => {
  const hug = (await listOf("cat", "ana")).find((i) => i.name === "Hug");
  await people.cat("POST", `items/${hug.id}/reserve`);
  assert.equal((await people.ana("DELETE", `members/${people.cat.id}`)).status, 200);
  assert.equal((await people.cat("GET", "family")).status, 401);
  assert.equal((await listOf("ben", "ana")).find((i) => i.id === hug.id).status, "open");
});

test("other sites can't act for you, and password guessing is slowed", async () => {
  assert.equal((await people.ben("POST", "items", { name: "x" }, { Origin: "https://evil.example" })).status, 403);
  const guesser = client();
  for (let i = 0; i < 10; i++) assert.equal((await guesser("POST", "login", { username: "ana", password: pw("0") })).status, 401);
  assert.equal((await guesser("POST", "login", { username: "ana", password: pw("z") })).status, 429);
});

test("birthday countdowns", () => {
  const on = (y, m, d) => new Date(y, m - 1, d, 15);
  assert.equal(nextBirthday({ birthMonth: 1, birthDay: 1 }, on(2026, 12, 31)).days, 1);
  assert.equal(nextBirthday({ birthMonth: 12, birthDay: 31 }, on(2026, 12, 31)).days, 0);
  assert.equal(nextBirthday({ birthMonth: 12, birthDay: 30, birthYear: 2000 }, on(2026, 12, 31)).turning, 27);
  assert.equal(nextBirthday({ birthMonth: 2, birthDay: 29 }, on(2027, 2, 27)).days, 1);
  assert.equal(nextBirthday({ birthMonth: 2, birthDay: 29 }, on(2028, 2, 27)).days, 2);
});
