import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const COST = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = (password, salt) => promisify(scrypt)(password.normalize("NFKC"), salt, 32, COST);

export async function hashPassword(password) {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt)).toString("hex")}`;
}

export async function passwordMatches(password, stored) {
  const [salt, hash] = stored.split(":").map((part) => Buffer.from(part, "hex"));
  return timingSafeEqual(await derive(password, salt), hash);
}

// Login and reset tokens are random, so a plain hash is enough to store them.
export const randomToken = (size = 32) => randomBytes(size).toString("hex");
export const hashToken = (token) => createHash("sha256").update(token).digest("hex");
