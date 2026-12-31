// Each entry runs once, in order. To change the database later, add a new
// entry at the end; never edit one that has already been deployed.
const MIGRATIONS = [
  [
    `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      salt TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      birth_month INTEGER, birth_day INTEGER, birth_year INTEGER,
      size_shirt TEXT NOT NULL DEFAULT '',
      size_pants TEXT NOT NULL DEFAULT '',
      size_shoe TEXT NOT NULL DEFAULT '',
      size_notes TEXT NOT NULL DEFAULT '',
      paper TEXT NOT NULL DEFAULT 'stripes'
    )`,
    `CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS resets (
      token_hash TEXT PRIMARY KEY,
      member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      link TEXT NOT NULL DEFAULT '',
      reserved_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
      received_at INTEGER,
      deleted_at INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS items_owner ON items(owner_id)`,
    `CREATE INDEX IF NOT EXISTS items_reserved ON items(reserved_by)`,
    `CREATE TABLE IF NOT EXISTS login_failures (key TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE INDEX IF NOT EXISTS login_failures_key ON login_failures(key, at)`,
  ],
];

let ready;

export function ensureSchema(db) {
  ready ??= migrate(db).catch((error) => {
    ready = undefined;
    throw error;
  });
  return ready;
}

async function migrate(db) {
  await db.prepare(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)`).run();
  const current = (await db.prepare(`SELECT MAX(version) AS v FROM schema_version`).first("v")) ?? 0;
  for (let i = current; i < MIGRATIONS.length; i++) {
    await db.batch([
      ...MIGRATIONS[i].map((sql) => db.prepare(sql)),
      db.prepare(`INSERT OR IGNORE INTO schema_version (version) VALUES (?)`).bind(i + 1),
    ]);
  }
}
