import { BotDatabase } from "../../src/services/db/store.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gzipSync } from "node:zlib";
import { expect, it } from "vitest";

it("validates a snapshot in a temporary copy and rejects corrupted archives", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-verify-test-"));
  try {
    const source = path.join(dir, "fixture.db");
    const db = new BotDatabase(source);
    try {
      db.addWhitelistedUser({ pn: "12345678", lid: "1234@lid", addedBy: "fixture" });
      db.addWhitelistedGroup({ jid: "1@g.us", name: "test", addedBy: "fixture" });
      db.updateGroupSettings("1@g.us", { muted: true });
      const reminder = { chatId: "1@g.us", userId: "tester", triggerAt: 1, message: "private fixture reminder" };
      db.createReminder(reminder);
      db.createReminder(reminder);
    } finally { db.close(); }
    const raw = new DatabaseSync(source);
    try {
      raw.exec("UPDATE reminders SET status = CASE id WHEN 1 THEN 'unconfirmed' ELSE 'done' END");
    } finally {
      raw.close();
    }

    const archive = path.join(dir, "bot-fixture.db.gz");
    const gzip = gzipSync(fs.readFileSync(source));
    fs.writeFileSync(archive, gzip);
    const run = () => spawnSync(process.execPath, ["scripts/verify-backup.mjs", archive], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: dir, DB_PATH: path.join(dir, "unused.db") },
    });

    const verified = run();
    expect(verified.status, verified.stderr).toBe(0);
    expect(verified.stdout).toContain("Whitelist: 1 pengguna (1 punya LID), 1 grup.");
    expect(verified.stdout).toContain("mute 1");
    expect(verified.stdout).toContain("1 selesai");
    expect(verified.stdout).toContain("1 belum dikonfirmasi");
    expect(verified.stdout).not.toContain("private fixture reminder");
    expect(fs.readFileSync(archive)).toEqual(gzip);
    expect(fs.readdirSync(dir).sort()).toEqual(["bot-fixture.db.gz", "fixture.db"]);

    fs.writeFileSync(archive, gzip.subarray(0, gzip.length - 5));
    const rejected = run();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("Verifikasi gagal");
    expect(fs.readdirSync(dir).sort()).toEqual(["bot-fixture.db.gz", "fixture.db"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  ["current", "", ""],
  ["wrapped", "", ""],
  ["wrapped missing column", "ALTER TABLE wrapped_meta RENAME COLUMN secret TO legacy_secret", "wrapped_meta.secret"],
  ["wrapped invalid key", "UPDATE wrapped_meta SET secret = zeroblob(3)", "wrapped_meta"],
  ["wrapped partial", "DROP TABLE wrapped_off", "wrapped_off"],
  ["wrapped counts", "ALTER TABLE wrapped_counts DROP COLUMN ok", "wrapped_counts.ok"],
  ["wrapped corrupt data", "INSERT INTO wrapped_counts VALUES(1,1,'a','','test','tools','',1,2)", "wrapped_counts"],
  ["legacy", "ALTER TABLE whitelisted_groups DROP COLUMN settings_json; ALTER TABLE profile_names DROP COLUMN priority; DROP TABLE api_usage", ""],
  ["pre-retention", "DROP INDEX idx_reminders_finished; ALTER TABLE reminders DROP COLUMN finished_at", ""],
  ["reminders", "ALTER TABLE reminders RENAME COLUMN message TO body", "reminders.message"],
  ["whitelist", "ALTER TABLE whitelisted_users RENAME COLUMN pn TO phone", "whitelisted_users.pn"],
  ["group", "ALTER TABLE whitelisted_groups RENAME COLUMN name TO title", "whitelisted_groups.name"],
  ["AI", "ALTER TABLE ai_sessions DROP COLUMN model", "ai_sessions.model"],
  ["view", "DROP TABLE reminders; CREATE VIEW reminders AS SELECT 1 AS id", "reminders"],
])("checks application reads even for an empty reminder table (%s)", (_name, sql, failure) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-schema-"));
  try {
    const file = path.join(dir, "fixture.db");
    const store = new BotDatabase(file);
    try {
      store.addWhitelistedGroup({ jid: "1@g.us", name: "test", addedBy: "fixture" });
      if (_name.startsWith("wrapped")) store.enableWrapped().preference("test", "off");
    }
    finally { store.close(); }
    const raw = new DatabaseSync(file);
    try { if (sql) raw.exec(sql); }
    finally { raw.close(); }
    const archive = path.join(dir, "bot-empty.db.gz");
    fs.writeFileSync(archive, gzipSync(fs.readFileSync(file)));
    const result = spawnSync(process.execPath, ["scripts/verify-backup.mjs", archive], {
      encoding: "utf8", env: { TMPDIR: dir },
    });
    expect(fs.readdirSync(dir).sort()).toEqual(["bot-empty.db.gz", "fixture.db"]);
    if (failure) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(failure);
    } else {
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Pengingat: 0 total");
      expect(result.stdout).toContain("1 bawaan kosong");
      const restored = new BotDatabase(file);
      try {
        expect(restored.enableWrapped().report("test", false, "all", false).includes("dijeda")).toBe(_name === "wrapped");
        expect(restored.listWhitelistedGroups()).toHaveLength(1);
        expect(restored.getGroupSettings("1@g.us").muted).toBe(false);
        expect(restored.listDuePendingReminders()).toEqual([]);
      } finally { restored.close(); }
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
