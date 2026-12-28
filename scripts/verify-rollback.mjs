// Exercise both builds on one disposable database. Never open DB_PATH or an
// operator-supplied database, even when this script is run outside the updater.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";

const load = dir => import(pathToFileURL(resolve(dir, "services/db/store.js")).href);
const previous = await load("dist");
const candidate = await load(process.argv[2]);
const folder = mkdtempSync(join(tmpdir(), "wa-rollback-"));
const file = join(folder, "test.db");

function exercise({ BotDatabase }, expected) {
  const db = new BotDatabase(file);
  try {
    db.enableWrapped().report("probe", false, "all", false);
    db.listDuePendingReminders();
    db.incrementCommandStat("ping");
    assert.equal(db.getCommandStats().find(row => row.command === "ping")?.count, expected);
  } finally { db.close(); }
}

function columns() {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    return new Set(db.prepare(`SELECT m.name AS tbl, c.name AS col, c.type, c.pk, c."notnull" AS required
      FROM sqlite_schema m, pragma_table_info(m.name) c
      WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'`).all().map(row => JSON.stringify(row)));
  } finally { db.close(); }
}

try {
  exercise(previous, 1);
  const original = columns();
  exercise(candidate, 2);
  const migrated = columns();
  for (const column of original) assert(migrated.has(column), "Kolom lama berubah atau hilang.");
  exercise(previous, 3);
} finally {
  rmSync(folder, {recursive:true, force:true});
}
