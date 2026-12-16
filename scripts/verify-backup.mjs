import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

function inspectSnapshot(filePath) {
  const db = new DatabaseSync(filePath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;");
    const integrity = db.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
      throw new Error("Integritas SQLite gagal.");
    }
    if (db.prepare("PRAGMA foreign_key_check").get()) {
      throw new Error("Ditemukan pelanggaran foreign key.");
    }

    const whitelist = db.prepare(`
      SELECT count(*) AS users,
             count(CASE WHEN trim(lid) <> '' THEN 1 END) AS usersWithLid,
             (SELECT count(*) FROM whitelisted_groups) AS groups
      FROM whitelisted_users
    `).get();

    const groupSettings = { custom: 0, defaults: 0, invalid: 0, antilink: 0, welcome: 0, goodbye: 0, muted: 0 };
    for (const { settings_json: raw } of db.prepare("SELECT settings_json FROM whitelisted_groups").iterate()) {
      let options;
      try {
        options = JSON.parse(raw);
      } catch {
        groupSettings.invalid++;
        continue;
      }
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        groupSettings.invalid++;
        continue;
      }

      if (Object.keys(options).length > 0) groupSettings.custom++;
      else groupSettings.defaults++;

      const flags = ["antilink", "welcome", "goodbye", "muted"];
      const templates = ["welcomeText", "goodbyeText"];
      if (flags.some((key) => key in options && typeof options[key] !== "boolean") ||
          templates.some((key) => key in options && typeof options[key] !== "string")) {
        groupSettings.invalid++;
      }
      for (const key of flags) {
        if (options[key] === true) groupSettings[key]++;
      }
    }

    const reminders = db.prepare(`
      SELECT count(*) AS total,
             count(CASE WHEN status = 'pending' THEN 1 END) AS pending,
             count(CASE WHEN status = 'done' THEN 1 END) AS done,
             count(CASE WHEN status = 'unconfirmed' THEN 1 END) AS unconfirmed,
             count(CASE WHEN status = 'missed' THEN 1 END) AS missed,
             count(CASE WHEN status = 'cancelled' THEN 1 END) AS cancelled,
             count(CASE WHEN status = 'pending' AND trigger_at <= ? THEN 1 END) AS overdue,
             count(CASE WHEN status IS NULL OR status NOT IN ('pending', 'unconfirmed', 'done', 'missed', 'cancelled') THEN 1 END) AS invalidStatus,
             count(CASE WHEN typeof(trigger_at) <> 'integer' OR trigger_at <= 0 THEN 1 END) AS invalidTrigger
      FROM reminders
    `).get(Date.now());

    return { whitelist, groupSettings, reminders };
  } finally {
    db.close();
  }
}

async function verifyArchive(archive) {
  if (!(await stat(archive)).isFile()) throw new Error("Input harus berupa file arsip.");

  const temporaryDirectory = await mkdtemp(path.join(os.tmpdir(), "wabot-verify-backup-"));
  try {
    const restoredFile = path.join(temporaryDirectory, "snapshot.db");
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(restoredFile, {
      flags: "wx",
      mode: 0o600,
    }));
    return inspectSnapshot(restoredFile);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

const [archive, ...extra] = process.argv.slice(2);
if (!archive || extra.length > 0 || !/^bot-.+\.db\.gz$/.test(path.basename(archive))) {
  console.error("Penggunaan: node scripts/verify-backup.mjs <bot-*.db.gz>");
  process.exitCode = 1;
} else {
  try {
    const { whitelist, groupSettings, reminders } = await verifyArchive(archive);
    console.log(`Arsip: ${path.basename(archive)}`);
    console.log("Integritas: gzip dan SQLite OK, tanpa pelanggaran foreign key.");
    console.log(`Whitelist: ${whitelist.users} pengguna (${whitelist.usersWithLid} punya LID), ${whitelist.groups} grup.`);
    console.log(`Pengaturan grup: ${groupSettings.custom} berisi opsi, ${groupSettings.defaults} bawaan kosong, ${groupSettings.invalid} tidak valid.`);
    console.log(`Aktif per grup: antilink ${groupSettings.antilink}, welcome ${groupSettings.welcome}, goodbye ${groupSettings.goodbye}, mute ${groupSettings.muted}.`);
    console.log(`Pengingat: ${reminders.total} total, ${reminders.pending} pending (${reminders.overdue} lewat jadwal), ${reminders.done} selesai, ${reminders.unconfirmed} belum dikonfirmasi, ${reminders.missed} terlewat, ${reminders.cancelled} batal.`);
    console.log(`Data pengingat tidak valid: ${reminders.invalidStatus} status, ${reminders.invalidTrigger} waktu.`);
    if (groupSettings.invalid || reminders.invalidStatus || reminders.invalidTrigger) {
      console.error("Verifikasi gagal. Ada data aplikasi yang tidak valid.");
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(`Verifikasi gagal: ${err.message}`);
    process.exitCode = 1;
  }
}
