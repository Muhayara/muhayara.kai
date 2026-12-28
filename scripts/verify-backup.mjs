import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

// Keep the verifier standalone, including on hosts without a dist/ build.
// Project the same columns as BotDatabase, even when a table is empty.
// Optional tables are created by migrate() if absent. Views cannot replace them.
function checkApplicationReads(db) {
  const tables = new Map(db.prepare("PRAGMA main.table_list").all().map(row => [row.name, row.type]));
  const check = (table, fields, clause = "", required = false, ...params) => {
    if (!required && !tables.has(table)) return;
    if (tables.get(table) !== "table") throw new Error(`Tabel aplikasi tidak tersedia: ${table}.`);
    // Only hard-coded identifiers and clauses are used here. Never print row values.
    const columns = new Set(db.prepare(`PRAGMA main.table_info(${table})`).all().map(col => col.name));
    for (const field of fields.split(", ")) {
      if (!columns.has(field)) throw new Error(`Kolom wajib tidak tersedia: ${table}.${field}.`);
    }
    db.prepare(`SELECT ${fields} FROM ${table} ${clause} LIMIT 1`).get(...params);
    return columns;
  };

  check("whitelisted_users", "id, pn, lid, note, added_by, created_at", "ORDER BY id ASC", true);
  const groups = check("whitelisted_groups", "jid, name, note, added_by, created_at", "ORDER BY created_at ASC, name ASC", true);
  check("reminders", "id, chat_id, user_id, message, trigger_at, status, created_at",
    "WHERE status = 'pending' AND trigger_at <= ? ORDER BY trigger_at ASC", true, Date.now());
  check("jid_mappings", "lid, pn, updated_at");
  check("blacklisted_groups", "jid, name, added_by, created_at");
  check("command_stats", "command, count, last_used_at");
  check("api_usage", "service, day, attempts, limited, retry_at");
  check("api_reservations", "request_hash, expires");
  check("settings", "key, value");
  check("profile_names", "jid, name, updated_at");
  check("download_stats", "user_id, platform, count, last_used_at");
  check("audit_logs", "id, ts_ms, actor_id, actor_name, action, target, status, severity, detail_json");
  check("ai_sessions", "chat_id, last_interaction_id, model, turns_count, updated_at");
  // No Wrapped tables is valid for old or self-mode snapshots. Never regenerate a
  // missing secret for existing pseudonymous data or silently drop opt-outs.
  if (["wrapped_meta", "wrapped_counts", "wrapped_off"].some(name => tables.has(name))) {
    check("wrapped_meta", "id, secret, since", "", true);
    check("wrapped_counts", "day, hour, actor, room, cmd, category, platform, n, ok", "", true);
    check("wrapped_off", "actor", "", true);
    if (!db.prepare(`SELECT 1 FROM wrapped_meta WHERE id=1 AND typeof(secret)='blob'
        AND length(secret)=32 AND typeof(since)='integer' AND since>0`).get())
      throw new Error("Metadata wrapped_meta tidak valid.");
    if (db.prepare(`SELECT 1 FROM wrapped_counts WHERE typeof(n)!='integer' OR n<1
        OR typeof(ok)!='integer' OR ok<0 OR ok>n OR typeof(hour)!='integer' OR hour NOT BETWEEN 0 AND 23
        OR typeof(day)!='integer' LIMIT 1`).get())
      throw new Error("Data wrapped_counts tidak valid.");
    // Prepare only, to verify the same conflict target used for writes.
    db.prepare(`INSERT INTO wrapped_counts(day,hour,actor,room,cmd,category,platform,n,ok)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(day,hour,actor,room,cmd,platform) DO NOTHING`);
  }
  // Old snapshots can omit additive columns such as settings_json, priority and finished_at.
  return groups.has("settings_json");
}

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

    const hasSettings = checkApplicationReads(db);
    const whitelist = db.prepare(`
      SELECT count(*) AS users,
             count(CASE WHEN trim(lid) <> '' THEN 1 END) AS usersWithLid,
             (SELECT count(*) FROM whitelisted_groups) AS groups
      FROM whitelisted_users
    `).get();

    const groupSettings = { custom: 0, defaults: 0, invalid: 0, antilink: 0, welcome: 0, goodbye: 0, muted: 0 };
    const settings = hasSettings ? "SELECT settings_json FROM whitelisted_groups"
      : "SELECT '{}' AS settings_json FROM whitelisted_groups";
    for (const { settings_json: raw } of db.prepare(settings).iterate()) {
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

// Exercise the installed application on the disposable copy only. The verifier
// can also be copied to a machine without the bot for standalone schema checks.
async function rehearseStartup(file) {
  const module = new URL("../dist/services/db/store.js", import.meta.url);
  if (!existsSync(module) && !existsSync(new URL("../dist/index.js", import.meta.url))) return false;
  let store;
  try {
    const { BotDatabase } = await import(module.href);
    store = new BotDatabase(file);
    const wrapped = store.enableWrapped();
    wrapped.report("verification", false, "all", false);
    store.getUserDownloadStats("verification");
    store.listDuePendingReminders();
    return true;
  } catch {
    throw new Error("Inisialisasi database aplikasi atau Wrapped gagal pada salinan sementara.");
  } finally {
    store?.close();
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
    const result = inspectSnapshot(restoredFile);
    const startup = await rehearseStartup(restoredFile);
    return { ...result, startup };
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
    const { whitelist, groupSettings, reminders, startup } = await verifyArchive(archive);
    console.log(`Arsip: ${path.basename(archive)}`);
    console.log("Integritas: gzip dan SQLite OK, tanpa pelanggaran foreign key.");
    console.log("Skema dan kueri baca aplikasi OK.");
    console.log(startup ? "Uji inisialisasi database dan Wrapped OK." :
      "Mode mandiri tanpa build. Uji inisialisasi aplikasi dilewati.");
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
