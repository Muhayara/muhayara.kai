// Metadata only. backup-db.sh holds the database lock through the final write.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const [db, archive, result, verified, step] = process.argv.slice(2);
const file = db + ".backup-status.json";
const tmp = file + "." + randomUUID();
const drives = ["pending", "uploaded", "skipped", "failed"];
const sources = ["manual", "weekly", "check", "update", "unknown"];
const steps = ["snapshot","verify","publish","no_rclone","config_read","config_write","list","no_remote","upload"];
const validName = /^bot-\d{8}-\d{6}\.db\.gz$/;
const updatedAt = Date.now();
const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= updatedAt;
const source = sources.includes(process.env.BACKUP_SOURCE) ? process.env.BACKUP_SOURCE : "unknown";
const failed = result === "local-failure";
function entry(value) {
  if (!validTime(value?.at) || !sources.includes(value.source) ||
      !(drives.includes(value.result) || value.result === "local-failure")) return null;
  return { at:value.at, source:value.source, result:value.result, step:steps.includes(value.step) ? value.step : undefined };
}

// Never copy arbitrary strings, paths or extra fields out of a previous file.
let snapshot = null, lastUploadAt = null, weekly = null, history = [];
try {
  const stat = fs.lstatSync(file);
  if (stat.isFile() && stat.size <= 4096) {
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    if (validTime(old.updatedAt)) {
      const s = old.snapshot;
      if (typeof s?.name === "string" && validName.test(s.name) && Number.isSafeInteger(s.size) && s.size > 0 &&
          validTime(s.verifiedAt) && s.verifiedAt <= old.updatedAt && drives.includes(s.drive)) {
        snapshot = { name:s.name, size:s.size, verifiedAt:s.verifiedAt, drive:s.drive };
        // In legacy reports, updatedAt can also refer to a later local failure.
        if (s.drive === "uploaded" && old.failed === false) lastUploadAt = old.updatedAt;
      }
      const m = old.monitor;
      if (validTime(m?.lastUploadAt) && m.lastUploadAt <= old.updatedAt) lastUploadAt = m.lastUploadAt;
      if (Array.isArray(m?.history)) history = m.history.map(entry).filter(e => e && e.at <= old.updatedAt).slice(0,12);
      const previous = entry(m?.weekly);
      if (previous?.source === "weekly" && previous.at <= old.updatedAt) weekly = previous;
    }
  }
} catch { /* Start with an empty history if the previous report is unavailable. */ }

if (!failed) {
  const name = path.basename(archive);
  const stat = fs.lstatSync(archive);
  const verifiedAt = Number(verified) * 1000;
  if (!validName.test(name) || !stat.isFile() || !stat.size || !drives.includes(result) || !validTime(verifiedAt))
    throw new Error("Invalid backup metadata");
  // Pending and the final Drive result belong to one published snapshot.
  if (result !== "pending" && history[0]?.result === "pending" &&
      snapshot?.name === name && snapshot.verifiedAt === verifiedAt) history.shift();
  snapshot = { name, size:stat.size, verifiedAt, drive:result };
}
const event = entry({ at:updatedAt, source, result, step:result === "uploaded" || result === "pending" ? undefined : step });
if (result === "uploaded") lastUploadAt = updatedAt;
if (source === "weekly") weekly = event;
const monitor = { lastUploadAt, weekly, history:[event, ...history].slice(0,12) };
try {
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt, failed, snapshot, monitor }), { flag:"wx", mode:0o600 });
  fs.renameSync(tmp, file);
} finally {
  fs.rmSync(tmp, { force:true });
}
