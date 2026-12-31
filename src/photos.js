// Finds a product photo at a link someone pasted. The link can be anything, and
// this server sits on a home network, so every connection is checked: only
// ordinary public websites can be reached, never devices at home.
import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import zlib from "node:zlib";

const PAGE_LIMIT = 5 * 1024 * 1024;
const PHOTO_LIMIT = 8 * 1024 * 1024;
const TIME_LIMIT = 10_000;
const MAX_REDIRECTS = 5;

const notPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) notPublic.addSubnet(address, prefix, "ipv4");
// Public IPv6 is all inside 2000::/3, apart from ranges that wrap other addresses.
const publicV6 = new BlockList();
publicV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]]) {
  notPublic.addSubnet(address, prefix, "ipv6");
}

export function isPublicAddress(address) {
  if (isIP(address) === 4) return !notPublic.check(address, "ipv4");
  if (isIP(address) === 6) return publicV6.check(address, "ipv6") && !notPublic.check(address, "ipv6");
  return false;
}

// Checking inside the connection's own lookup means the address that was
// checked is the address that gets used.
const checkedLookup = (allowed) => (host, options, callback) =>
  lookup(host, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || !addresses.every((a) => allowed(a.address))) return callback(new Error("Not a public website"));
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  });

function request(url, { allowed, signal, accept }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return reject(new Error("Not a web page"));
    // Addresses written as numbers skip the lookup, so check them here.
    if (isIP(host) && !allowed(host)) return reject(new Error("Not a public website"));
    if (url.port && allowed === isPublicAddress) return reject(new Error("Not an ordinary website"));
    const client = url.protocol === "https:" ? https : http;
    client
      .get(url, {
        signal,
        agent: false,
        lookup: checkedLookup(allowed),
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; FamilyWishlists/1.0; link preview)",
          Accept: accept,
          "Accept-Language": "en-US,en;q=0.8",
          "Accept-Encoding": "gzip, br",
        },
      }, resolve)
      .on("error", reject);
  });
}

async function download(link, options) {
  let url = new URL(link);
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    const response = await request(url, options);
    if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error(`The site answered ${response.statusCode}`);
    }
    const type = (response.headers["content-type"] ?? "").toLowerCase();
    const limit = type.startsWith("image/") ? PHOTO_LIMIT : PAGE_LIMIT;
    const encoding = response.headers["content-encoding"];
    const unzip = encoding === "gzip" ? zlib.createGunzip() : encoding === "br" ? zlib.createBrotliDecompress() : null;
    if (unzip) response.on("error", (error) => unzip.destroy(error));
    const chunks = [];
    let size = 0;
    for await (const chunk of unzip ? response.pipe(unzip) : response) {
      size += chunk.length;
      if (size > limit) {
        response.destroy();
        throw new Error("Too big");
      }
      chunks.push(chunk);
    }
    return { url, type, body: Buffer.concat(chunks) };
  }
  throw new Error("Too many redirects");
}

// Goes by the file's first bytes, not by what the site or browser claims.
export function photoType(bytes) {
  const text = (start, end) => bytes.toString("latin1", start, end);
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (text(0, 8) === "\x89PNG\r\n\x1a\n") return "image/png";
  if (text(0, 4) === "RIFF" && text(8, 12) === "WEBP") return "image/webp";
  if (/^GIF8[79]a/.test(text(0, 6))) return "image/gif";
  if (/^ftypavi[fs]/.test(text(4, 12))) return "image/avif";
  return null;
}

const decode = (text) =>
  text.replace(/&(amp|quot|#39|#x27|apos|lt|gt|#x2f|#47);/gi, (_, name) =>
    ({ amp: "&", quot: '"', "#39": "'", "#x27": "'", apos: "'", lt: "<", gt: ">", "#x2f": "/", "#47": "/" })[name.toLowerCase()]);

function attributes(tag) {
  const found = {};
  for (const [, name, double, single, bare] of tag.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    found[name.toLowerCase()] ??= decode(double ?? single ?? bare);
  }
  return found;
}

function productImage(data, depth = 0) {
  if (!data || typeof data !== "object" || depth > 6) return null;
  if (Array.isArray(data)) return data.map((d) => productImage(d, depth + 1)).find(Boolean) ?? null;
  if ([data["@type"]].flat().some((t) => /^Product(Group)?$/.test(t))) {
    const image = [data.image].flat()[0];
    const address = typeof image === "string" ? image : image?.url ?? image?.contentUrl;
    if (typeof address === "string") return address;
  }
  return productImage(data["@graph"] ?? data.mainEntity ?? data.hasVariant, depth + 1);
}

// Lists the page's likely product photos, best first.
export function findPhotos(html, pageUrl) {
  const found = [];
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map(([tag]) => attributes(tag));
  for (const name of ["og:image:secure_url", "og:image", "og:image:url", "twitter:image", "twitter:image:src"]) {
    found.push(metas.find((m) => (m.property ?? m.name)?.toLowerCase() === name && m.content)?.content);
  }
  for (const [, json] of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      found.push(productImage(JSON.parse(json)));
    } catch {
      // Some sites publish broken data; skip it.
    }
  }
  // Amazon marks its main photo this way instead.
  const landing = html.match(/<img\b[^>]*\bid=["']?landingImage["']?[^>]*>/i);
  if (landing) {
    const image = attributes(landing[0]);
    found.push(image["data-old-hires"], image.src);
  }
  const usable = found.filter(Boolean).map((address) => URL.parse(address, pageUrl)?.href).filter((a) => /^https?:/.test(a ?? ""));
  return [...new Set(usable)];
}

// Returns { type, data } or null when the page has no photo we can use.
// `allowed` decides which addresses may be reached; only the tests change it.
export async function photoFromLink(link, allowed = isPublicAddress) {
  const signal = AbortSignal.timeout(TIME_LIMIT);
  const asPhoto = ({ body }) => (photoType(body) ? { type: photoType(body), data: body } : null);
  try {
    const page = await download(link, { allowed, signal, accept: "text/html,application/xhtml+xml,image/*;q=0.8" });
    if (page.type.startsWith("image/")) return asPhoto(page);
    for (const address of findPhotos(page.body.toString("utf8"), page.url).slice(0, 3)) {
      const photo = await download(address, { allowed, signal, accept: "image/jpeg,image/png,image/webp,image/*;q=0.8" }).then(asPhoto, () => null);
      if (photo) return photo;
    }
  } catch {
    // Unreachable, blocked or too slow all mean the same to the person: no photo.
  }
  return null;
}
