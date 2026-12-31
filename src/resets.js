import { hashToken, randomToken } from "./passwords.js";

const RESET_LENGTH = 3 * 86400_000;

export function createResetToken(db, memberId) {
  const token = randomToken();
  db.transaction(() => {
    db.run(`DELETE FROM resets WHERE member_id = ?`, memberId);
    db.run(
      `INSERT INTO resets (token_hash, member_id, expires_at) VALUES (?, ?, ?)`,
      hashToken(token), memberId, Date.now() + RESET_LENGTH,
    );
  });
  return token;
}
