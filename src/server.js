import { createServer } from "node:http";
import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "./db.js";
import { handleApi } from "./api.js";
import { closeAll } from "./live.js";

const PORT = Number(process.env.PORT ?? 3000);
const PUBLIC = fileURLToPath(new URL("../public", import.meta.url));
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
};

// The site is small, so every page file is read once at startup. Only these
// exact paths can be served, which rules out reaching other files.
const files = new Map(
  readdirSync(PUBLIC, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const body = readFileSync(path);
      const etag = `"${createHash("sha256").update(body).digest("hex").slice(0, 20)}"`;
      return [`/${relative(PUBLIC, path)}`, { body, etag, type: TYPES[extname(path)] ?? "application/octet-stream" }];
    }),
);

// Browsers and Cloudflare can hold on to old scripts and styles after an update.
// So the page asks for them under an address that changes whenever they do.
const version = createHash("sha256").update([...files.values()].map((f) => f.etag).join()).digest("hex").slice(0, 12);
const page = files.get("/index.html");
page.body = Buffer.from(page.body.toString().replace(/"\/(app\.js|style\.css)"/g, `"/v/${version}/$1"`));
page.etag = `"${version}"`;

function serveFile(request, response, address) {
  const [, asked, name] = address.match(/^\/v\/(\w+)(\/.+)$/) ?? [];
  const path = name ?? address;
  if (request.method !== "GET" && request.method !== "HEAD") return response.writeHead(405).end();
  // Addresses like /my-list are pages inside the app, so they get index.html.
  const file = files.get(path) ?? (extname(path) ? null : files.get("/index.html"));
  if (!file) return response.writeHead(404).end("Not found");
  const headers = { "Content-Type": file.type, "Cache-Control": asked === version ? "public, max-age=31536000, immutable" : "no-store", ETag: file.etag };
  if (request.headers["if-none-match"]?.includes(file.etag)) return response.writeHead(304, headers).end();
  response.writeHead(200, { ...headers, "Content-Length": file.body.length }).end(request.method === "HEAD" ? undefined : file.body);
}

const db = openDatabase();
const server = createServer(async (request, response) => {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) response.setHeader(name, value);
  const path = request.url.split("?")[0];
  if (path.startsWith("/api/")) await handleApi(request, response, path, db);
  else serveFile(request, response, path);
});
server.listen(PORT, () => console.log(`Family Wishlists is running on port ${PORT}`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    closeAll();
    server.closeIdleConnections();
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
