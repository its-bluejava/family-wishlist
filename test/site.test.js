// Runs the real server with a throwaway database, then talks to it over HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { findPhotos, isPublicAddress, photoFromLink } from "../src/photos.js";
import { MIGRATIONS, openDatabase } from "../src/db.js";
import { christmasSeasonStart, comingUp, nextBirthday } from "../public/dates.js";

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
  const call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${BASE}/api/${path}`, {
      method,
      headers: { cookie, ...(body || method === "POST" ? { "Content-Type": "application/json" } : {}), ...headers },
      body: method === "GET" || method === "DELETE" ? undefined : JSON.stringify(body ?? {}),
    });
    const set = r.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    return { status: r.status, body: await r.json() };
  };
  call.cookie = () => cookie;
  return call;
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

  const [{ invite: code }] = (await people.ana("GET", "organizer")).body.families;
  for (const name of ["ben", "cat"]) {
    people[name] = client();
    const { me } = (await people[name]("POST", "signup", { username: name, name, password: pw("b"), invite: code })).body;
    assert.equal(me.isAdmin, false);
    people[name].id = me.id;
  }
  assert.equal((await client()("POST", "signup", { username: "dan", name: "x", password: "short", invite: code })).status, 400);
  assert.equal((await client()("POST", "signup", { username: "BEN", name: "x", password: pw("b"), invite: code })).status, 409);
  assert.equal((await people.ben("GET", "organizer")).status, 403);
  assert.equal((await people.ben("DELETE", `members/${people.cat.id}`)).status, 403);
});

test("profiles validate birthdays and keep sizes", async () => {
  const profile = { name: "Ana", paper: "dots", birthMonth: "2", birthDay: "29", birthYear: "", general: "Sci-fi\nBaking", sizes: { shirt: "M", shoe: "8" } };
  assert.equal((await people.ana("PUT", "me", { ...profile, birthYear: "2001" })).status, 400);
  assert.equal((await people.ana("PUT", "me", { ...profile, birthDay: "" })).status, 400);
  assert.equal((await people.ana("PUT", "me", profile)).status, 200);
  const { member } = (await people.ben("GET", `members/${people.ana.id}`)).body;
  assert.deepEqual([member.birthMonth, member.birthDay, member.sizes.shirt, member.sizes.shoe, member.general], [2, 29, "M", "8", "Sci-fi\nBaking"]);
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
  assert.equal((await people.cat("POST", `gifts/${(await people.ben("GET", "gifts")).body.gifts[0].id}/delivered`)).status, 404);
  assert.equal((await people.cat("GET", "gifts")).body.gifts.length, 0);
  assert.equal((await people.ben("GET", "gifts")).body.gifts[0].name, "Kite");
});

test("a gift goes from reserved to delivered to given, and its owner only notices at the end", async () => {
  const gift = (await people.ben("GET", "gifts")).body.gifts[0];
  const post = async (who, action, body) => (await people[who]("POST", `gifts/${gift.id}/${action}`, body)).status;
  const mine = async () => (await people.ben("GET", "gifts")).body.gifts.find((g) => g.id === gift.id);
  const views = async () => [(await people.ana("GET", "family")).body, await listOf("ana", "ana"), await listOf("cat", "ana")];
  const before = await views();
  const bought = async () => (await people.ana("GET", `items/${gift.itemId}/bought`)).body.bought;

  assert.equal(await bought(), false); // Only reserved: stays secret even when removing.
  assert.equal(await post("ben", "given"), 404);
  assert.equal(await post("ben", "delivered", { occasion: "Nope" }), 400);
  assert.equal(await post("ben", "delivered", { occasion: "Christmas" }), 200);
  assert.equal((await mine()).occasion, "Christmas");
  assert.deepEqual(await views(), before);
  assert.equal(await bought(), true);
  assert.equal((await people.cat("GET", `items/${gift.itemId}/bought`)).status, 404);
  assert.equal(await post("ben", "release"), 404);
  assert.equal(await post("cat", "given"), 404);

  assert.equal((await people.ben("PUT", `gifts/${gift.id}/occasion`, { occasion: "Birthday" })).status, 200);
  assert.equal((await people.cat("PUT", `gifts/${gift.id}/occasion`, { occasion: "Christmas" })).status, 404);
  assert.equal((await mine()).occasion, "Birthday");

  assert.equal(await post("ben", "given"), 200);
  assert.equal((await listOf("ana", "ana")).find((i) => i.id === gift.itemId).given, 1);
  assert.equal((await people.cat("POST", `items/${gift.itemId}/reserve`)).status, 409);
  assert.equal(await post("ben", "not-given"), 200);
  assert.equal(await post("ben", "not-delivered"), 200);
  assert.deepEqual(await views(), before);
});

test("labels are private to whoever sets them", async () => {
  const put = async (who, whom, labels) => (await people[who]("PUT", `members/${people[whom].id}/labels`, { labels })).status;
  const seen = async (who, whom) => (await people[who]("GET", `members/${people[whom].id}`)).body.member.labels;
  assert.equal(await put("ben", "ana", ["mom", "partner"]), 200);
  assert.equal(await put("ben", "ana", ["mom"]), 200);
  assert.deepEqual(await seen("ben", "ana"), ["mom"]);
  assert.deepEqual((await people.ben("GET", "family")).body.members.find((m) => m.id === people.ana.id).labels, ["mom"]);
  for (const who of ["ana", "cat"]) assert.deepEqual(await seen(who, "ana"), []);
  assert.equal(await put("ben", "ana", ["boss"]), 400);

  const date = (month, day, year) => people.ben("PUT", `members/${people.ana.id}/anniversary`, { month, day, year }).then((r) => r.status);
  const saved = async () => (await people.ben("GET", `members/${people.ana.id}`)).body.member.anniversary;
  assert.equal(await date("6", "5", "2015"), 400); // Needs the Partner label.
  await put("ben", "ana", ["mom", "partner"]);
  assert.equal(await date("6", "31", ""), 400);
  assert.equal(await date("6", "5", "2015"), 200);
  assert.deepEqual(await saved(), { month: 6, day: 5, year: 2015 });
  assert.equal((await people.cat("GET", `members/${people.ana.id}`)).body.member.anniversary, null);
  await put("ben", "ana", ["mom"]);
  assert.equal(await saved(), null);
  await put("ben", "ana", ["mom", "partner"]);
  assert.deepEqual(await saved(), { month: 6, day: 5, year: 2015 });
  assert.equal(await date("", "", ""), 200);
  assert.equal(await saved(), null);
  assert.equal(await put("ben", "ben", ["dad"]), 404);
});

test("a gift that's not from the list is hidden from everyone else until it's given", async () => {
  const views = async () => [
    (await people.ana("GET", "family")).body, await listOf("ana", "ana"),
    (await people.cat("GET", "family")).body, await listOf("cat", "ana"), await listOf("ben", "ana"),
  ];
  const before = await views();
  const gift = { ownerId: people.ana.id, name: "Telescope", description: "", link: "", occasion: "Birthday" };
  assert.equal((await people.ben("POST", "gifts", { ...gift, ownerId: people.ben.id })).status, 400);
  assert.equal((await people.ben("POST", "gifts", { ...gift, ownerId: 999 })).status, 400);
  const { id } = (await people.ben("POST", "gifts", gift)).body;
  assert.deepEqual(await views(), before);
  const mine = (await people.ben("GET", "gifts")).body.gifts.find((g) => g.id === id);
  assert.deepEqual([mine.surprise, mine.delivered, mine.occasion], [true, true, "Birthday"]);

  const itemId = mine.itemId;
  // Trying the item's number gives nothing away either.
  const { ownerId, ...item } = gift;
  assert.equal((await people.ana("PUT", `items/${itemId}`, item)).status, 404);
  assert.equal((await people.ana("DELETE", `items/${itemId}`)).status, 404);
  assert.equal((await people.ana("GET", `items/${itemId}/bought`)).status, 404);
  assert.equal((await people.ana("POST", `items/${itemId}/reserve`)).status, 404);
  assert.equal((await people.cat("POST", `items/${itemId}/reserve`)).status, 404);
  assert.equal((await people.cat("PUT", `gifts/${id}`, gift)).status, 404);
  assert.equal((await people.cat("DELETE", `gifts/${id}`)).status, 404);
  assert.equal((await people.ben("POST", `gifts/${id}/not-delivered`)).status, 404);

  assert.equal((await people.ben("PUT", `gifts/${id}`, { ...gift, name: "Binoculars" })).status, 200);
  assert.equal((await people.ben("POST", `gifts/${id}/given`)).status, 200);
  assert.equal((await listOf("ana", "ana")).find((i) => i.name === "Binoculars").given, 1);
  await people.ben("POST", `gifts/${id}/not-given`);
  assert.equal((await people.ben("DELETE", `gifts/${id}`)).status, 200);
  assert.deepEqual(await views(), before);
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const photo = `data:image/png;base64,${PNG.toString("base64")}`;
const photoStatus = async (who, id) => (await people[who]("GET", `items/${id}/photo`).catch(() => ({ status: 200 }))).status; // A photo isn't JSON.

test("photos can be added, kept, replaced and removed, by those allowed to", async () => {
  const { id } = (await people.ana("POST", "items", { name: "Lamp", photo })).body;
  const seen = async () => (await listOf("cat", "ana")).find((i) => i.id === id).photo;
  const first = await seen();
  assert.match(first, new RegExp(`^/api/items/${id}/photo\\?v=\\w+$`));
  assert.equal(await photoStatus("cat", id), 200);
  assert.equal((await fetch(BASE + first)).status, 401);
  assert.equal((await people.ana("PUT", `items/${id}`, { name: "Desk lamp" })).status, 200);
  assert.equal(await seen(), first);
  assert.equal((await people.cat("PUT", `items/${id}`, { name: "x", photo: null })).status, 404);
  const svg = `data:image/png;base64,${Buffer.from("<svg onload=alert(1)>").toString("base64")}`;
  for (const bad of [svg, "https://x.example/a.png", 5, ""]) assert.equal((await people.ana("PUT", `items/${id}`, { name: "x", photo: bad })).status, 400);
  await people.ana("PUT", `items/${id}`, { name: "Lamp", photo });
  assert.notEqual(await seen(), first);
  await people.ana("PUT", `items/${id}`, { name: "Lamp", photo: null });
  assert.equal(await seen(), null);
  await people.ana("DELETE", `items/${id}`);

  // A surprise's photo is as secret as the surprise.
  const gift = (await people.ben("POST", "gifts", { ownerId: people.ana.id, name: "Shh", photo })).body.id;
  const { itemId } = (await people.ben("GET", "gifts")).body.gifts.find((g) => g.id === gift);
  assert.equal(await photoStatus("ben", itemId), 200);
  for (const who of ["ana", "cat"]) assert.equal(await photoStatus(who, itemId), 404);
  await people.ben("DELETE", `gifts/${gift}`);
});

test("photo lookups can't reach the home network", async () => {
  for (const address of ["127.0.0.1", "10.0.0.5", "192.168.1.1", "172.20.0.2", "100.100.1.1", "169.254.169.254", "0.0.0.0", "::1", "::ffff:192.168.1.1", "fe80::1", "fd00::1", "2002:c0a8:101::1", "64:ff9b::a00:1", "nonsense"]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]) assert.equal(isPublicAddress(address), true, address);

  let visits = 0;
  const home = createServer((q, r) => { visits++; r.setHeader("Content-Type", "image/png"); r.end(PNG); }).listen(0);
  await once(home, "listening");
  const { port } = home.address();
  for (const host of ["127.0.0.1", "localhost", "[::1]", "2130706433", "0x7f.1", "[::ffff:127.0.0.1]"]) {
    assert.equal(await photoFromLink(`http://${host}:${port}/a.png`), null, host);
    // Without the rule against unusual ports, the address check has to hold on its own.
    assert.equal(await photoFromLink(`http://${host}:${port}/a.png`, (a) => isPublicAddress(a)), null, host);
  }
  assert.equal(visits, 0);
  assert.equal((await people.ben("POST", "photo-from-link", { link: `${BASE}/icon.svg` })).body.photo, null);
  assert.equal((await client()("POST", "photo-from-link", { link: "https://x.example" })).status, 401);
  home.close();
});

test("photos are found on pages, through redirects, and only when they're real", async () => {
  const pages = {
    "/meta": `<meta content="/p.png?a=1&amp;b=2" property='og:image'>`,
    "/fallback": `<meta property="og:image" content="/fake.png"><script type="application/ld+json">{"@graph":[{"@type":"Product","image":[{"url":"/p.png"}]}]}</script>`,
    "/amazon": `<img alt="x" id="landingImage" data-old-hires="/p.png" src="/small.png">`,
    "/none": `<h1>Nothing</h1>`,
    "/svg": `<meta property="og:image" content="/fake.png">`,
  };
  const shop = createServer((q, r) => {
    const path = q.url.split("?")[0];
    if (path === "/p.png") return r.writeHead(200, { "Content-Type": "image/png" }).end(PNG);
    if (path === "/fake.png") return r.writeHead(200, { "Content-Type": "image/png" }).end("<svg/>");
    if (path === "/moved") return r.writeHead(302, { Location: "/meta" }).end();
    if (path === "/loop") return r.writeHead(302, { Location: "/loop" }).end();
    if (path === "/inward") return r.writeHead(302, { Location: "http://192.168.1.1/" }).end();
    if (path === "/huge") return r.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" }).end(gzipSync(Buffer.alloc(20e6)));
    r.writeHead(pages[path] ? 200 : 403, { "Content-Type": "text/html", "Content-Encoding": "gzip" }).end(gzipSync(pages[path] ?? ""));
  }).listen(0, "127.0.0.1");
  await once(shop, "listening");
  const find = (path) => photoFromLink(`http://127.0.0.1:${shop.address().port}${path}`, (a) => a === "127.0.0.1");
  for (const path of ["/meta", "/fallback", "/amazon", "/moved", "/p.png"]) assert.deepEqual((await find(path))?.data, PNG, path);
  for (const path of ["/none", "/svg", "/loop", "/inward", "/huge", "/blocked"]) assert.equal(await find(path), null, path);
  assert.deepEqual(findPhotos(pages["/meta"], "https://s.example/x"), ["https://s.example/p.png?a=1&b=2"]);
  assert.deepEqual(findPhotos(`<meta property="og:image" content="javascript:alert(1)">`, "https://s.example"), []);
  shop.close();
});

test("several people can reserve parts of an item, up to its quantity", async () => {
  assert.equal((await people.ana("POST", "items", { name: "x", quantity: 0 })).status, 400);
  assert.equal((await people.ana("POST", "items", { name: "x", quantity: "1.5" })).status, 400);
  const { id } = (await people.ana("POST", "items", { name: "Mugs", quantity: "4" })).body;
  const seenBy = async (who) => (await listOf(who, "ana")).find((i) => i.id === id);
  const reserve = async (who, count) => (await people[who]("POST", `items/${id}/reserve`, { count })).status;
  const available = async () => (await people.cat("GET", "family")).body.members.find((m) => m.id === people.ana.id).available;
  const giftOf = async (who) => (await people[who]("GET", "gifts")).body.gifts.find((g) => g.itemId === id);
  const ownBefore = await seenBy("ana");
  const openBefore = await available();

  assert.equal(await reserve("ben", 5), 409);
  assert.equal(await reserve("ben", -1), 400);
  assert.equal(await reserve("ben", 3), 200);
  assert.deepEqual(await seenBy("ana"), ownBefore);
  assert.equal(ownBefore.wanted, 4);
  const cat = await seenBy("cat");
  assert.deepEqual([cat.left, cat.mine, cat.status], [1, 0, "open"]);
  assert.equal(await available(), openBefore);

  // Both go for the last one at the same time.
  assert.deepEqual((await Promise.all([reserve("cat", 1), reserve("ben", 1)])).sort(), [200, 409]);
  assert.equal(await available(), openBefore - 1);
  assert.equal(await reserve("cat", 1), 409);
  await people.cat("POST", `items/${id}/release`);
  await people.ben("POST", `items/${id}/release`);
  assert.equal((await seenBy("cat")).left, 4);

  // Each part moves along by itself, and what's given comes off the number wanted.
  await reserve("ben", 3);
  await reserve("cat", 1);
  const ben = await giftOf("ben");
  assert.equal(ben.count, 3);
  await people.ben("POST", `gifts/${ben.id}/delivered`, { occasion: "Christmas" });
  assert.equal((await giftOf("cat")).delivered, false);
  await people.ben("POST", `gifts/${ben.id}/given`);
  assert.deepEqual([(await seenBy("ana")).wanted, (await seenBy("ana")).given], [1, 3]);
  assert.equal((await seenBy("cat")).left, 0);

  // Asking for more or fewer never tells the owner what's reserved.
  const edit = (quantity) => people.ana("PUT", `items/${id}`, { name: "Mugs", quantity });
  assert.equal((await edit(5)).status, 200);
  assert.equal((await seenBy("cat")).left, 4);
  await people.cat("POST", `items/${id}/reserve`, { count: 2 });
  assert.equal((await edit(1)).status, 200);
  assert.deepEqual((await giftOf("cat")).tooMany, { wanted: 1, reserved: 3 });
  assert.equal((await seenBy("ben")).left, 0);

  // Removing the rest keeps what was given on record.
  assert.equal((await people.ana("DELETE", `items/${id}`)).status, 200);
  assert.deepEqual([(await seenBy("ana")).wanted, (await seenBy("ana")).given], [0, 3]);
  assert.equal((await giftOf("cat")).removed, true);
  assert.equal(await reserve("ben", 1), 409);
  await people.cat("POST", `items/${id}/release`);
});

test("open pages hear about changes, but owners never hear about reservations", async () => {
  assert.equal((await client()("GET", "live")).status, 401);
  // Collects what one person's open page is told.
  const open = async (who) => {
    const { cookie } = people[who];
    const stop = new AbortController();
    const r = await fetch(`${BASE}/api/live`, { headers: { cookie: cookie() }, signal: stop.signal });
    assert.match(r.headers.get("content-type"), /event-stream/);
    const heard = { text: "", ended: false, stop };
    (async () => {
      for await (const chunk of r.body) heard.text += Buffer.from(chunk).toString();
      heard.ended = true;
    })().catch(() => {});
    return heard;
  };
  const visitor = client();
  await visitor("POST", "login", { username: "cat", password: pw("b") });
  people.visitor = visitor;
  const [ana, cat, leaving] = [await open("ana"), await open("cat"), await open("visitor")];
  delete people.visitor;
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const heard = async (page) => { await settle(); const n = page.text.split(`data: ${people.ana.id}\n`).length - 1; page.text = ""; return n; };

  const { id } = (await people.ana("POST", "items", { name: "Lamp" })).body;
  assert.deepEqual([await heard(ana), await heard(cat)], [1, 1]);
  await people.ben("POST", `items/${id}/reserve`);
  assert.deepEqual([await heard(ana), await heard(cat)], [0, 1]);
  await people.ben("POST", `items/${id}/release`);
  assert.deepEqual([await heard(ana), await heard(cat)], [0, 1]);
  await people.ben("POST", `items/${id}/reserve`);
  const gift = (await people.ben("GET", "gifts")).body.gifts.find((g) => g.itemId === id);
  await heard(cat);
  await people.ben("POST", `gifts/${gift.id}/delivered`);
  assert.deepEqual([await heard(ana), await heard(cat)], [0, 0]);
  await people.ben("POST", `gifts/${gift.id}/not-delivered`);
  await people.ben("POST", `gifts/${gift.id}/release`);
  assert.deepEqual([await heard(ana), await heard(cat)], [0, 1]);
  const surprise = (await people.ben("POST", "gifts", { ownerId: people.ana.id, name: "Secret" })).body.id;
  await people.ben("DELETE", `gifts/${surprise}`);
  assert.deepEqual([await heard(ana), await heard(cat)], [0, 0]);

  // Logging out ends that page's updates.
  await visitor("POST", "logout");
  await people.ana("DELETE", `items/${id}`);
  await settle();
  assert.equal(leaving.ended, true);
  ana.stop.abort();
  cat.stop.abort();
});

test("people can split the cost, and one of them orders", async () => {
  assert.equal((await people.ana("POST", "items", { name: "x", split: true })).status, 400);
  assert.equal((await people.ana("POST", "items", { name: "x", split: true, price: "50", quantity: 2 })).status, 400);
  assert.equal((await people.ana("POST", "items", { name: "x", price: "lots" })).status, 400);
  const add = async (name) => (await people.ana("POST", "items", { name, price: "$1,200.50", split: true })).body.id;
  const id = await add("Bike");
  const seenBy = async (who) => (await listOf(who, "ana")).find((i) => i.id === id);
  const giftOf = async (who, itemId = id) => (await people[who]("GET", "gifts")).body.gifts.find((g) => g.itemId === itemId);
  const chip = async (who, amount, itemId = id) => (await people[who]("PUT", `items/${itemId}/contribution`, { amount })).status;
  const step = async (who, path, body) => (await people[who](path.includes("paid/") || path.includes("total") ? "PUT" : "POST", `pools/${path}`, body)).status;
  const ownBefore = await seenBy("ana");
  assert.equal(ownBefore.price, 120050);
  assert.equal((await seenBy("ben")).canChipIn, true);

  assert.equal(await chip("ana", 10), 400);
  assert.equal(await chip("ben", "0"), 400);
  assert.equal(await chip("ben", "1200.51"), 409);
  assert.equal(await chip("ben", "700"), 200);
  assert.equal((await people.cat("POST", `items/${id}/reserve`)).status, 409);

  // Others see how far along it is, and only people in it see who.
  const outside = await seenBy("cat");
  assert.deepEqual(outside.pool, { id: outside.pool.id, total: 120050, raised: 70000, left: 50050, mine: 0 });
  assert.equal(outside.status, "open");
  const pool = outside.pool.id;
  assert.equal(await step("cat", `${pool}/ordered`), 404);
  assert.equal(await chip("cat", "500.51"), 409);
  assert.equal(await chip("cat", "400"), 200);
  assert.deepEqual((await giftOf("cat")).pool.people.map((p) => [p.name, p.amount]), [["ben", 70000], ["cat", 40000]]);

  // The owner changing the price or the switch doesn't disturb it, or tell them anything.
  assert.equal((await people.ana("PUT", `items/${id}`, { name: "Bike", price: "1100", split: false })).status, 200);
  assert.equal((await seenBy("ben")).pool.total, 120050);
  assert.equal(await step("ben", `${pool}/total`, { total: "1000" }), 400);
  assert.equal(await step("cat", `${pool}/total`, { total: "1100" }), 200); // Exactly what's promised, so it's covered.
  let ben = await giftOf("ben");
  assert.equal(ben.pool.orderer.me, true);
  assert.equal((await giftOf("cat")).pool.orderer.name, "ben");
  assert.equal((await seenBy("ben")).left, 0);

  // Pulling out opens it up again, and handing over the ordering works until money moves.
  assert.equal((await people.cat("DELETE", `items/${id}/contribution`)).status, 200);
  assert.equal((await giftOf("ben")).pool.orderer, null);
  assert.equal(await step("ben", `${pool}/ordered`), 409);
  assert.equal(await chip("cat", "400"), 200);
  assert.equal((await people.ben("POST", `gifts/${(await giftOf("ben")).id}/release`)).status, 404);
  assert.equal(await step("cat", `${pool}/orderer`), 200);
  assert.equal(await step("ben", `${pool}/ordered`), 409);
  assert.equal(await step("ben", `${pool}/orderer`), 200);
  assert.equal((await people.ana("GET", `items/${id}/bought`)).body.bought, false);
  assert.equal(await step("ben", `${pool}/ordered`), 200);
  assert.equal((await people.ana("GET", `items/${id}/bought`)).body.bought, true);
  assert.equal(await step("cat", `${pool}/orderer`), 409);
  assert.equal(await chip("cat", "300"), 409);
  assert.equal((await people.cat("DELETE", `items/${id}/contribution`)).status, 409);

  assert.equal(await step("cat", `${pool}/paid/${people.cat.id}`, { paid: true }), 404);
  assert.equal(await step("ben", `${pool}/paid/${people.cat.id}`, { paid: true }), 200);
  assert.equal((await giftOf("cat")).pool.people.find((p) => p.me).paid, true);
  const own = await seenBy("ana");
  assert.deepEqual(own, { ...ownBefore, price: 110000, split: false });

  // Both givers see it move along together.
  ben = await giftOf("ben");
  assert.equal((await people.cat("POST", `gifts/${ben.id}/delivered`)).status, 404);
  assert.equal((await people.ben("POST", `gifts/${ben.id}/delivered`, { occasion: "Christmas" })).status, 200);
  assert.deepEqual([(await giftOf("cat")).delivered, (await giftOf("cat")).occasion], [true, "Christmas"]);
  assert.equal((await people.ben("POST", `gifts/${ben.id}/given`)).status, 200);
  assert.deepEqual([(await seenBy("ana")).wanted, (await seenBy("ana")).given], [0, 1]);
  assert.equal(await step("ben", `${pool}/paid/${people.cat.id}`, { paid: false }), 200);

  // Two people going for the last of it can't cover it twice, and reserving outright rules it out.
  const next = await add("Desk");
  await chip("ben", "1200", next);
  await people.ben("DELETE", `items/${next}/contribution`);
  await chip("ben", "0.50", next);
  const visitor = (await people.ana("POST", "items", { name: "Chair", price: 30, split: true })).body.id;
  assert.equal((await people.ben("POST", `items/${visitor}/reserve`)).status, 200);
  assert.equal(await chip("cat", "10", visitor), 409);
  await people.ben("POST", `items/${visitor}/release`);
  await people.ben("DELETE", `items/${next}/contribution`);
  assert.equal(await giftOf("ben", next), undefined);
  for (const item of [next, visitor]) await people.ana("DELETE", `items/${item}`);
});

test("a shared gift that's not on the list is open to everyone but the person it's for", async () => {
  const before = { list: await listOf("ana", "ana"), pools: (await people.ana("GET", "pools")).body };
  const start = (who, body) => people[who]("POST", "pools", { ownerId: people.ana.id, name: "Spa day", price: 200, amount: 50, ...body });
  for (const bad of [{ price: "" }, { amount: "" }, { amount: 200 }, { ownerId: people.ben.id }]) assert.equal((await start("ben", bad)).status, 400);
  const photo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const { id, itemId } = (await start("ben", { photo })).body;
  const poolFor = async (who) => (await people[who]("GET", "pools")).body.pools.find((p) => p.itemId === itemId);
  const giftOf = async (who) => (await people[who]("GET", "gifts")).body.gifts.find((g) => g.itemId === itemId);
  const call = async (who, method, path, body) => (await people[who](method, path, body)).status;

  // Ana can't find it, whatever they try.
  const hidden = async () => {
    assert.deepEqual(await listOf("ana", "ana"), before.list);
    assert.deepEqual((await people.ana("GET", "pools")).body, before.pools);
    assert.equal(await photoStatus("ana", itemId), 404);
    assert.equal(await call("ana", "PUT", `items/${itemId}/contribution`, { amount: 5 }), 404);
    assert.equal(await call("ana", "PUT", `items/${itemId}`, { name: "x" }), 404);
    assert.equal(await call("ana", "GET", `items/${itemId}/bought`), 404);
  };
  await hidden();
  assert.ok(!(await listOf("cat", "ana")).some((i) => i.id === itemId));
  const cat = await poolFor("cat");
  assert.deepEqual(cat.pool, { id, total: 20000, raised: 5000, left: 15000, mine: 0 });
  assert.equal(await photoStatus("cat", itemId), 200);
  assert.equal(await call("cat", "POST", `items/${itemId}/reserve`), 404);
  assert.equal(await call("cat", "PUT", `pools/${id}/item`, { name: "x" }), 404);
  assert.equal(await call("ben", "PUT", `pools/${id}/item`, { name: "Spa weekend" }), 200);
  assert.equal(await call("ben", "PUT", `pools/${id}/total`, { total: 180 }), 200);
  assert.deepEqual([(await poolFor("cat")).name, (await poolFor("cat")).price], ["Spa weekend", 18000]);

  // Once it's covered it leaves the page, and goes through the usual steps.
  assert.equal(await call("cat", "PUT", `items/${itemId}/contribution`, { amount: 130 }), 200);
  assert.equal(await poolFor("ben"), undefined);
  assert.equal((await giftOf("ben")).pool.orderer.name, "cat");
  const gift = await giftOf("cat");
  assert.equal(gift.delivered, false);
  assert.equal(await call("cat", "DELETE", `gifts/${gift.id}`), 404);
  assert.equal(await call("cat", "POST", `gifts/${gift.id}/delivered`), 200);
  assert.equal(await call("cat", "POST", `gifts/${gift.id}/not-delivered`), 200);
  await hidden();
  await call("cat", "POST", `gifts/${gift.id}/delivered`);
  await call("cat", "POST", `gifts/${gift.id}/given`);
  assert.ok((await listOf("ana", "ana")).some((i) => i.id === itemId && i.given === 1));

  // If the only person in pulls out, it's gone.
  const second = (await start("ben", { name: "Balloon ride" })).body;
  assert.equal(await call("ben", "DELETE", `items/${second.itemId}/contribution`), 200);
  assert.equal((await people.ben("GET", "gifts")).body.gifts.some((g) => g.itemId === second.itemId), false);
  assert.equal(await photoStatus("ben", second.itemId), 404);
});

test("removing someone who was chipping in leaves the others in place", async () => {
  const invite = (await people.ana("GET", "organizer")).body.families[0].invite;
  const join = async (username) => {
    const person = client();
    person.id = (await person("POST", "signup", { username, name: username, password: pw("z"), invite })).body.me.id;
    return person;
  };
  const [dee, eli] = [await join("dee"), await join("eli")];
  const items = [];
  for (const name of ["Tent", "Stove"]) items.push((await people.ana("POST", "items", { name, price: 100, split: true })).body.id);
  const poolOf = async (id) => (await people.ben("GET", "gifts")).body.gifts.find((g) => g.itemId === id).pool;
  for (const id of items) {
    await people.ben("PUT", `items/${id}/contribution`, { amount: 40 });
    await dee("PUT", `items/${id}/contribution`, { amount: 60 });
    assert.equal((await poolOf(id)).orderer.name, "dee");
  }
  // One dee is ordering, and one Ben ordered with dee's money.
  await dee("POST", `pools/${(await poolOf(items[0])).id}/ordered`);
  await people.ben("POST", `pools/${(await poolOf(items[1])).id}/orderer`);
  await people.ben("POST", `pools/${(await poolOf(items[1])).id}/ordered`);
  assert.equal((await people.ana("DELETE", `members/${dee.id}`)).status, 200);
  const [open, ordered] = [await poolOf(items[0]), await poolOf(items[1])];
  assert.deepEqual([open.left, open.orderer, open.locked, open.ordered], [6000, null, false, false]);
  assert.deepEqual([ordered.left, ordered.orderer.me, ordered.people[0].name], [0, true, "Someone who left"]);
  await people.ana("DELETE", `members/${eli.id}`);
  for (const id of items) await people.ana("DELETE", `items/${id}`);
  await people.ben("DELETE", `items/${items[0]}/contribution`);
  assert.equal((await people.ben("GET", "gifts")).body.gifts.some((g) => g.itemId === items[0]), false);
});

test("only owners change their items, and the giver keeps a removed one", async () => {
  const gift = (await people.ben("GET", "gifts")).body.gifts.find((g) => !g.givenAt && !g.surprise && !g.pool);
  assert.equal((await people.cat("PUT", `items/${gift.itemId}`, { name: "Mine" })).status, 404);
  assert.equal((await people.cat("DELETE", `items/${gift.itemId}`)).status, 404);
  assert.equal((await people.ana("DELETE", `items/${gift.itemId}`)).status, 200);
  assert.equal((await people.ben("GET", "gifts")).body.gifts.find((g) => g.id === gift.id).removed, true);
  assert.ok(!(await listOf("cat", "ana")).some((i) => i.id === gift.itemId));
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

test("people only see those they share a family with", async () => {
  const { id: other } = (await people.ana("POST", "families", { name: "Lees" })).body;
  const { invite } = (await people.ana("GET", "organizer")).body.families.find((f) => f.id === other);
  const lookup = async (who) => (await who("POST", "invite/lookup", { invite })).body;
  assert.deepEqual(await lookup(client()), { name: "Lees", joined: false });
  people.lee = client();
  people.lee.id = (await people.lee("POST", "signup", { username: "lee", name: "Lee", password: pw("l"), invite })).body.me.id;

  const names = async (who) => (await people[who]("GET", "family")).body.members.map((m) => m.name.toLowerCase());
  assert.deepEqual(await names("lee"), ["ana", "lee"]);
  assert.deepEqual(await names("ben"), ["ana", "ben", "cat"]);
  assert.deepEqual(await names("ana"), ["ana", "ben", "cat", "lee"]);
  assert.deepEqual((await people.lee("GET", "family")).body.families.map((f) => f.name), ["Lees"]);

  // Not by guessing addresses either.
  const { id } = (await people.lee("POST", "items", { name: "Lamp" })).body;
  assert.equal((await people.ben("GET", `members/${people.lee.id}`)).status, 404);
  assert.equal((await people.ben("POST", `items/${id}/reserve`)).status, 404);
  assert.equal((await people.ben("POST", "families", { name: "x" })).status, 403);

  // Someone with an account can join a second family, and be taken out again.
  assert.equal((await people.ben("POST", "invite/join", { invite })).status, 200);
  assert.deepEqual(await names("ben"), ["ana", "ben", "cat", "lee"]);
  assert.equal((await people.ben("POST", `items/${id}/reserve`)).status, 200);
  assert.equal((await people.ana("DELETE", `families/${other}/members/${people.ben.id}`)).status, 200);
  assert.deepEqual(await names("ben"), ["ana", "ben", "cat"]);
  const gift = (await people.ben("GET", "gifts")).body.gifts.find((g) => g.itemId === id);
  assert.equal(gift.owner.visible, false); // Still theirs to give.

  assert.equal((await people.ana("DELETE", `families/${other}`)).status, 200);
  assert.deepEqual(await names("ana"), ["ana", "ben", "cat"]);
  assert.deepEqual(await names("lee"), ["lee"]);
});

test("updating a site from before families keeps everyone together", () => {
  const old = mkdtempSync(join(tmpdir(), "wishlist-old-"));
  const before = new DatabaseSync(join(old, "wishlist.db"));
  before.exec(MIGRATIONS[0]);
  before.exec(`PRAGMA user_version = 1;
    INSERT INTO settings VALUES ('invite', 'oldcode');
    INSERT INTO members (username, name, password_hash, is_admin) VALUES ('a', 'A', 'x:y', 1), ('b', 'B', 'x:y', 0);
    INSERT INTO items (owner_id, name, reserved_by, received_at) VALUES (2, 'Kite', 1, 5);`);
  // As left by the version that still had Grandparents Day.
  MIGRATIONS.slice(1, 7).forEach((sql) => before.exec(sql));
  before.exec(`PRAGMA user_version = 7;
    UPDATE items SET occasion = 'Grandparents Day';
    INSERT INTO items (owner_id, name, delivered_at, given_at, occasion) VALUES (2, 'Given by someone who left', 6, 7, 'Christmas');
    INSERT INTO items (owner_id, name) VALUES (2, 'Open');
    INSERT INTO labels VALUES (1, 2, 'grandparent'), (1, 2, 'mom');`);
  before.close();

  const db = openDatabase(old);
  assert.deepEqual({ ...db.get(`SELECT name, invite FROM families`) }, { name: "Our family", invite: "oldcode" });
  assert.equal(db.get(`SELECT COUNT(*) AS n FROM memberships`).n, 2);
  assert.equal(db.get(`SELECT occasion FROM reservations`).occasion, "Other");
  assert.deepEqual(db.all(`SELECT label FROM labels`).map((l) => l.label), ["mom"]);
  assert.deepEqual(db.all(`SELECT * FROM reservations`).map((x) => ({ ...x })), [
    { id: 1, item_id: 1, member_id: 1, count: 1, occasion: "Other", delivered_at: 5, given_at: null },
    { id: 2, item_id: 2, member_id: null, count: 1, occasion: "Christmas", delivered_at: 6, given_at: 7 },
  ]);
  assert.deepEqual(db.all(`SELECT quantity FROM items`).map((x) => x.quantity), [1, 1, 1]);
  db.close();
  openDatabase(old).close(); // Opening again changes nothing.
  assert.equal(readdirSync(old).filter((f) => f.startsWith("before-update-8-")).length, 1);
  rmSync(old, { recursive: true });
});

test("scripts and styles get a new address with each version", async () => {
  const html = await (await fetch(BASE)).text();
  const script = html.match(/src="(\/v\/\w+\/app\.js)"/)[1];
  assert.match(html, /href="\/v\/\w+\/style\.css"/);
  assert.equal((await fetch(BASE)).headers.get("cache-control"), "no-store");
  for (const path of [script, script.replace("app.js", "api.js")]) {
    const r = await fetch(BASE + path);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("cache-control"), /immutable/);
  }
  assert.equal((await fetch(BASE + script.replace(/v\/\w+/, "v/old"))).headers.get("cache-control"), "no-store");
});

test("removing someone frees what they had reserved", async () => {
  const hug = (await listOf("cat", "ana")).find((i) => i.name === "Hug");
  await people.cat("POST", `items/${hug.id}/reserve`);
  const hugGift = (await people.cat("GET", "gifts")).body.gifts.find((g) => g.itemId === hug.id);
  assert.equal((await people.cat("POST", `gifts/${hugGift.id}/delivered`)).status, 200);
  assert.equal((await people.ana("DELETE", `members/${people.cat.id}`)).status, 200);
  assert.equal((await people.cat("GET", "family")).status, 401);
  assert.equal((await listOf("ben", "ana")).find((i) => i.id === hug.id).status, "open");
  assert.equal((await people.ana("GET", `items/${hug.id}/bought`)).body.bought, false);
});

test("other sites can't act for you, and password guessing is slowed", async () => {
  assert.equal((await people.ben("POST", "items", { name: "x" }, { Origin: "https://evil.example" })).status, 403);
  const guesser = client();
  for (let i = 0; i < 10; i++) assert.equal((await guesser("POST", "login", { username: "ana", password: pw("0") })).status, 401);
  assert.equal((await guesser("POST", "login", { username: "ana", password: pw("z") })).status, 429);
});

test("events cover the year ahead, with holidays for the right people", () => {
  const p = (name, labels, more) => ({ name, labels, ...more });
  const list = (people, ...on) => comingUp(people, new Date(...on)).map((e) => `${e.name} ${e.date.getFullYear()}-${e.date.getMonth() + 1}-${e.date.getDate()} ${e.days}`);
  const all = [p("Mo", ["mom"]), p("Da", ["dad"], { birthMonth: 1, birthDay: 2 }), p("Pa", ["partner"])];
  assert.deepEqual(list(all, 2026, 11, 31, 15), [
    "Da's birthday 2027-1-2 2", "Valentine's Day 2027-2-14 45", "Mother's Day 2027-5-9 129",
    "Father's Day 2027-6-20 171", "Christmas 2027-12-25 359",
  ]);
  assert.match(list(all, 2026, 5, 21, 9)[0], /^Father's Day 2026-6-21 0$/); // Still listed on the day.
  assert.deepEqual(list([p("X", [])], 2026, 0, 1), ["Christmas 2026-12-25 358"]);
  assert.deepEqual(list([], 2026, 0, 1), []);
  const [first] = comingUp([p("Pa", [], { anniversary: { month: 1, day: 3, year: 2015 } })], new Date(2026, 11, 31));
  assert.deepEqual([first.name, first.days, first.count], ["Anniversary with Pa", 3, 12]);
});

test("the Christmas list starts fresh each October", () => {
  assert.equal(christmasSeasonStart(new Date(2026, 11, 31)), new Date(2026, 9, 1).getTime());
  assert.equal(christmasSeasonStart(new Date(2027, 0, 5)), new Date(2026, 9, 1).getTime());
  assert.equal(christmasSeasonStart(new Date(2027, 9, 2)), new Date(2027, 9, 1).getTime());
});

test("birthday countdowns", () => {
  const on = (y, m, d) => new Date(y, m - 1, d, 15);
  assert.equal(nextBirthday({ birthMonth: 1, birthDay: 1 }, on(2026, 12, 31)).days, 1);
  assert.equal(nextBirthday({ birthMonth: 12, birthDay: 31 }, on(2026, 12, 31)).days, 0);
  assert.equal(nextBirthday({ birthMonth: 12, birthDay: 30, birthYear: 2000 }, on(2026, 12, 31)).turning, 27);
  assert.equal(nextBirthday({ birthMonth: 2, birthDay: 29 }, on(2027, 2, 27)).days, 1);
  assert.equal(nextBirthday({ birthMonth: 2, birthDay: 29 }, on(2028, 2, 27)).days, 2);
});
