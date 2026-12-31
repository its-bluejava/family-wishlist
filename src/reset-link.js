// For when the organizer forgets their own password:
//   docker compose exec wishlist node src/reset-link.js USERNAME
import { openDatabase } from "./db.js";
import { createResetToken } from "./resets.js";

const db = openDatabase();
const member = db.get(`SELECT id, name FROM members WHERE username = ?`, (process.argv[2] ?? "").toLowerCase());
if (member) {
  console.log(`Open your site's address with this on the end, within 3 days, to choose a new password for ${member.name}:`);
  console.log(`/reset#${createResetToken(db, member.id)}`);
} else {
  const names = db.all(`SELECT username FROM members ORDER BY username`).map((m) => m.username);
  console.error(`Give one of these usernames: ${names.join(", ") || "(nobody has signed up yet)"}`);
  process.exitCode = 1;
}
db.close();
