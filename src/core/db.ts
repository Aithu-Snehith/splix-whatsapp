import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openDb(path: string): Database.Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      jid TEXT PRIMARY KEY,             -- WhatsApp JID e.g. 9199...@s.whatsapp.net
      push_name TEXT,                   -- name WhatsApp reports
      alias TEXT                        -- user-chosen name ("call me Sneh")
    );
    CREATE TABLE IF NOT EXISTS groups (
      jid TEXT PRIMARY KEY,             -- group JID e.g. 1234-5678@g.us
      name TEXT,
      currency TEXT DEFAULT '₹',
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS memberships (
      group_jid TEXT NOT NULL REFERENCES groups(jid),
      user_jid TEXT NOT NULL REFERENCES users(jid),
      active INTEGER DEFAULT 1,
      PRIMARY KEY (group_jid, user_jid)
    );
    CREATE TABLE IF NOT EXISTS message_refs (
      msg_id TEXT PRIMARY KEY,          -- WhatsApp id of a bot confirmation message
      group_jid TEXT NOT NULL,
      kind TEXT NOT NULL,               -- 'expense' | 'settlement' | 'attachment'
      tx_id INTEGER NOT NULL,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS web_tokens (
      group_jid TEXT PRIMARY KEY REFERENCES groups(jid),
      token TEXT NOT NULL UNIQUE,       -- unguessable capability URL segment
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS nicknames (
      group_jid TEXT NOT NULL REFERENCES groups(jid),
      nickname TEXT NOT NULL,           -- normalized lowercase, learned from chat
      user_jid TEXT NOT NULL REFERENCES users(jid),
      PRIMARY KEY (group_jid, nickname)
    );
    CREATE TABLE IF NOT EXISTS expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid TEXT NOT NULL REFERENCES groups(jid),
      amount_cents INTEGER NOT NULL,    -- store money as integer paise/cents
      description TEXT NOT NULL,
      created_by TEXT NOT NULL,         -- who logged it
      created_at INTEGER DEFAULT (unixepoch()),
      deleted INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS expense_splits (
      expense_id INTEGER NOT NULL REFERENCES expenses(id),
      user_jid TEXT NOT NULL REFERENCES users(jid),
      share_cents INTEGER NOT NULL,
      PRIMARY KEY (expense_id, user_jid)
    );
    CREATE TABLE IF NOT EXISTS expense_payers (
      expense_id INTEGER NOT NULL REFERENCES expenses(id),
      user_jid   TEXT    NOT NULL REFERENCES users(jid),
      paid_cents INTEGER NOT NULL,
      PRIMARY KEY (expense_id, user_jid)
    );
    CREATE TABLE IF NOT EXISTS settlements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid TEXT NOT NULL REFERENCES groups(jid),
      from_jid TEXT NOT NULL REFERENCES users(jid),
      to_jid TEXT NOT NULL REFERENCES users(jid),
      amount_cents INTEGER NOT NULL,
      note TEXT,
      created_at INTEGER DEFAULT (unixepoch()),
      deleted INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_expenses_group ON expenses(group_jid, deleted);
    CREATE INDEX IF NOT EXISTS idx_settlements_group ON settlements(group_jid, deleted);

    CREATE TABLE IF NOT EXISTS activity_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid   TEXT    NOT NULL REFERENCES groups(jid),
      actor_jid   TEXT    NOT NULL REFERENCES users(jid),
      via         TEXT    NOT NULL,          -- 'group' | 'dm'
      action      TEXT    NOT NULL,          -- add | settle | edit | delete | undo | link_rotate | attach | detach
      kind        TEXT,                      -- 'expense' | 'settlement' | NULL
      tx_id       INTEGER,
      before_json TEXT,                      -- entry snapshot before the change
      after_json  TEXT,                      -- entry snapshot after the change
      at          INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_activity_group ON activity_log(group_jid, id);
    CREATE TABLE IF NOT EXISTS attachments (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      group_jid TEXT    NOT NULL REFERENCES groups(jid),
      kind      TEXT    NOT NULL,          -- 'expense' | 'settlement'
      tx_id     INTEGER NOT NULL,
      type      TEXT    NOT NULL,          -- 'photo' | 'note'
      text      TEXT,                      -- note text, or photo caption
      file      TEXT,                      -- photo file name in the attachments dir
      mime      TEXT,
      added_by  TEXT    NOT NULL REFERENCES users(jid),
      added_at  INTEGER NOT NULL DEFAULT (unixepoch()),
      removed   INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_attachments_entry ON attachments(group_jid, kind, tx_id);
  `);
  migratePayers(db);
  return db;
}

/**
 * One-time move from expenses.payer_jid to the expense_payers table.
 * Guarded on the column still existing, so it runs exactly once and
 * re-opening a migrated database is a no-op.
 */
function migratePayers(db: Database.Database) {
  const cols = (db.prepare(`PRAGMA table_info(expenses)`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("payer_jid")) return;
  db.transaction(() => {
    // Every expense, deleted ones included — undelete must not lose the payer.
    db.exec(`INSERT INTO expense_payers (expense_id, user_jid, paid_cents)
             SELECT id, payer_jid, amount_cents FROM expenses`);
    db.exec(`ALTER TABLE expenses DROP COLUMN payer_jid`);
  })();
  console.log("[migrate] moved payers into expense_payers");
}
