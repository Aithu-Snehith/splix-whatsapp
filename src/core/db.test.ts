/**
 * Migration test: an OLD-schema database (expenses.payer_jid) must come
 * through openDb() with its payer data intact and balances unchanged.
 * Run: npm test
 */
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "splix-migrate-test-"));
const path = join(dir, "old.db");

// Build a database in the PRE-migration shape and put real rows in it.
const old = new Database(path);
old.pragma("journal_mode = WAL");
old.exec(`
  CREATE TABLE users (jid TEXT PRIMARY KEY, push_name TEXT, alias TEXT);
  CREATE TABLE groups (jid TEXT PRIMARY KEY, name TEXT, currency TEXT DEFAULT '₹', created_at INTEGER DEFAULT (unixepoch()));
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid TEXT NOT NULL REFERENCES groups(jid),
    payer_jid TEXT NOT NULL REFERENCES users(jid),
    amount_cents INTEGER NOT NULL,
    description TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER DEFAULT (unixepoch()),
    deleted INTEGER DEFAULT 0
  );
  CREATE INDEX idx_expenses_group ON expenses(group_jid, deleted);
  INSERT INTO users (jid) VALUES ('a@s.whatsapp.net'), ('b@s.whatsapp.net');
  INSERT INTO groups (jid, name) VALUES ('g@g.us', 'Test');
  INSERT INTO expenses (group_jid, payer_jid, amount_cents, description, created_by, deleted)
    VALUES ('g@g.us','a@s.whatsapp.net',120000,'dinner','a@s.whatsapp.net',0),
           ('g@g.us','b@s.whatsapp.net',60000,'cab','b@s.whatsapp.net',1);
`);
old.close();

// Migrating is just opening it.
const db = openDb(path);

const payers = db
  .prepare(`SELECT expense_id, user_jid, paid_cents FROM expense_payers ORDER BY expense_id`)
  .all() as { expense_id: number; user_jid: string; paid_cents: number }[];

assert.equal(payers.length, 2, "every expense must get a payer row");
assert.deepEqual(payers[0], { expense_id: 1, user_jid: "a@s.whatsapp.net", paid_cents: 120000 });
assert.deepEqual(payers[1], { expense_id: 2, user_jid: "b@s.whatsapp.net", paid_cents: 60000 },
  "soft-deleted expenses must migrate too, or undelete would lose the payer");

const cols = (db.prepare(`PRAGMA table_info(expenses)`).all() as { name: string }[]).map((c) => c.name);
assert.ok(!cols.includes("payer_jid"), "the old column must be gone — one representation only");

// Re-opening must be a no-op, not a crash or a double-backfill.
db.close();
const again = openDb(path);
assert.equal(
  (again.prepare(`SELECT COUNT(*) c FROM expense_payers`).get() as { c: number }).c,
  2,
  "migration must be idempotent"
);

console.log("✅ all db migration tests passed");
