import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

// Each entry runs once, in order. To change the database later, add a new
// entry at the end; never edit one that is already in use.
export const MIGRATIONS = [
  `CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE members (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     username TEXT NOT NULL UNIQUE,
     name TEXT NOT NULL,
     password_hash TEXT NOT NULL,
     is_admin INTEGER NOT NULL DEFAULT 0,
     birth_month INTEGER, birth_day INTEGER, birth_year INTEGER,
     size_shirt TEXT NOT NULL DEFAULT '',
     size_pants TEXT NOT NULL DEFAULT '',
     size_shoe TEXT NOT NULL DEFAULT '',
     size_notes TEXT NOT NULL DEFAULT '',
     paper TEXT NOT NULL DEFAULT 'stripes'
   );
   CREATE TABLE sessions (
     token_hash TEXT PRIMARY KEY,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     expires_at INTEGER NOT NULL
   );
   CREATE TABLE resets (
     token_hash TEXT PRIMARY KEY,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     expires_at INTEGER NOT NULL
   );
   CREATE TABLE items (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     owner_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     link TEXT NOT NULL DEFAULT '',
     reserved_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
     received_at INTEGER,
     deleted_at INTEGER
   );
   CREATE INDEX items_owner ON items(owner_id);
   CREATE INDEX items_reserved ON items(reserved_by);`,

  // Several families on one site. Everyone already here goes into one family,
  // which keeps the existing invite link. (view_family_id is no longer used.)
  `CREATE TABLE families (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     name TEXT NOT NULL,
     invite TEXT NOT NULL UNIQUE
   );
   CREATE TABLE memberships (
     family_id INTEGER NOT NULL REFERENCES families(id) ON DELETE CASCADE,
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     PRIMARY KEY (family_id, member_id)
   ) WITHOUT ROWID;
   CREATE INDEX memberships_member ON memberships(member_id);
   ALTER TABLE members ADD COLUMN view_family_id INTEGER REFERENCES families(id) ON DELETE SET NULL;
   INSERT INTO families (name, invite) SELECT 'Our family', value FROM settings WHERE key = 'invite';
   INSERT INTO memberships (family_id, member_id) SELECT f.id, m.id FROM families f, members m;
   DROP TABLE settings;`,

  // Interests, for when someone needs gift ideas beyond the wishlist.
  `ALTER TABLE members ADD COLUMN general TEXT NOT NULL DEFAULT '';`,

  // Reserved gifts are first delivered to the giver, then given.
  `ALTER TABLE items RENAME COLUMN received_at TO delivered_at;
   ALTER TABLE items ADD COLUMN given_at INTEGER;
   ALTER TABLE items ADD COLUMN occasion TEXT NOT NULL DEFAULT '';`,

  // What someone is to the person who labeled them, like "dad". Private to the labeler.
  `CREATE TABLE labels (
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     other_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     label TEXT NOT NULL,
     PRIMARY KEY (member_id, other_id, label)
   ) WITHOUT ROWID;`,

  // Gifts the giver came up with. They were never on the wishlist, so only
  // the giver knows about them until they're given.
  `ALTER TABLE items ADD COLUMN surprise INTEGER NOT NULL DEFAULT 0;`,

  // Kept if the Partner label is switched off, so a slip doesn't lose the date.
  `CREATE TABLE anniversaries (
     member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     other_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
     month INTEGER NOT NULL, day INTEGER NOT NULL, year INTEGER,
     PRIMARY KEY (member_id, other_id)
   ) WITHOUT ROWID;`,

  // These occasions and the grandparent label are no longer offered.
  `UPDATE items SET occasion = 'Other' WHERE occasion IN ('Hanukkah', 'Wedding', 'Graduation', 'Grandparents Day');
   DELETE FROM labels WHERE label = 'grandparent';`,

  `CREATE TABLE photos (
     item_id INTEGER PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
     version TEXT NOT NULL,
     type TEXT NOT NULL,
     data BLOB NOT NULL
   );`,

  // Items can be wanted more than once, so reservations get their own table:
  // one row for each time someone reserves some. Given ones outlive the giver.
  `ALTER TABLE items ADD COLUMN quantity INTEGER NOT NULL DEFAULT 1;
   CREATE TABLE reservations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
     member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
     count INTEGER NOT NULL DEFAULT 1,
     occasion TEXT NOT NULL DEFAULT '',
     delivered_at INTEGER,
     given_at INTEGER
   );
   INSERT INTO reservations (item_id, member_id, occasion, delivered_at, given_at)
     SELECT id, reserved_by, occasion, delivered_at, given_at FROM items
     WHERE reserved_by IS NOT NULL OR given_at IS NOT NULL ORDER BY id;
   CREATE INDEX reservations_item ON reservations(item_id);
   CREATE INDEX reservations_member ON reservations(member_id);
   DROP INDEX items_reserved;
   ALTER TABLE items DROP COLUMN reserved_by;
   ALTER TABLE items DROP COLUMN delivered_at;
   ALTER TABLE items DROP COLUMN given_at;
   ALTER TABLE items DROP COLUMN occasion;`,

  // People can split the cost of an item. Money is in cents. Once a pool is
  // full, it gets a reservation that belongs to whoever orders the gift.
  `ALTER TABLE items ADD COLUMN price INTEGER;
   ALTER TABLE items ADD COLUMN split INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE pools (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
     reservation_id INTEGER REFERENCES reservations(id) ON DELETE SET NULL,
     total INTEGER NOT NULL,
     ordered_at INTEGER
   );
   CREATE INDEX pools_item ON pools(item_id);
   CREATE INDEX pools_reservation ON pools(reservation_id);
   CREATE TABLE contributions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     pool_id INTEGER NOT NULL REFERENCES pools(id) ON DELETE CASCADE,
     member_id INTEGER REFERENCES members(id) ON DELETE SET NULL,
     amount INTEGER NOT NULL,
     paid_at INTEGER,
     UNIQUE (pool_id, member_id)
   );
   CREATE INDEX contributions_member ON contributions(member_id);`,
];

export function openDatabase(dir = process.env.DATA_DIR ?? "data") {
  mkdirSync(dir, { recursive: true });
  const sqlite = new DatabaseSync(join(dir, "wishlist.db"));
  sqlite.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`);

  const db = {
    get: (sql, ...values) => sqlite.prepare(sql).get(...values),
    all: (sql, ...values) => sqlite.prepare(sql).all(...values),
    // Runs a change and returns how many rows it affected.
    run: (sql, ...values) => Number(sqlite.prepare(sql).run(...values).changes),
    transaction(work) {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => sqlite.close(),
  };

  const { user_version: version } = db.get(`PRAGMA user_version`);
  if (version > 0 && version < MIGRATIONS.length) {
    // Keep a copy of the data as it was before an update changes it.
    const copy = join(dir, `before-update-${version + 1}-${Date.now()}.db`);
    db.run(`VACUUM INTO ?`, copy);
    console.log(`Updating the database. A copy from before the update is at ${copy}`);
  }
  db.transaction(() => {
    MIGRATIONS.slice(version).forEach((sql) => sqlite.exec(sql));
    sqlite.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
  });
  return db;
}
