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
    const db = new DatabaseSync(source);
    try {
      db.exec(`
        CREATE TABLE whitelisted_users (lid TEXT);
        INSERT INTO whitelisted_users VALUES ('synthetic-lid');
        CREATE TABLE whitelisted_groups (settings_json TEXT);
        INSERT INTO whitelisted_groups VALUES ('{"muted":true}');
        CREATE TABLE reminders (status TEXT, trigger_at INTEGER, message TEXT);
        INSERT INTO reminders VALUES ('unconfirmed', 1, 'private fixture reminder');
        INSERT INTO reminders VALUES ('done', 1, 'private fixture reminder');
      `);
    } finally {
      db.close();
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
