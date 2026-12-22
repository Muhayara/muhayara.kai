// Metadata only. Keep the last verified snapshot when a later attempt fails.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const [db, archive, drive, verified] = process.argv.slice(2);
const file = db + ".backup-status.json";
const tmp = file + "." + randomUUID();
const drives = ["pending", "uploaded", "skipped", "failed"];
const validName = /^bot-\d{8}-\d{6}\.db\.gz$/;
const updatedAt = Date.now();
let snapshot = null;
if (drive === "local-failure") {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isFile() && stat.size <= 4096) {
      const old = JSON.parse(fs.readFileSync(file, "utf8")).snapshot;
      if (old && typeof old.name === "string" && validName.test(old.name) &&
          Number.isSafeInteger(old.size) && Number.isSafeInteger(old.verifiedAt) && drives.includes(old.drive)) {
        snapshot = { name: old.name, size: old.size, verifiedAt: old.verifiedAt, drive: old.drive };
      }
    }
  } catch { /* No previous status. */ }
} else {
  const name = path.basename(archive);
  const stat = fs.lstatSync(archive);
  if (!validName.test(name) || !stat.isFile() || !drives.includes(drive)) throw new Error("Invalid backup metadata");
  snapshot = { name, size: stat.size, verifiedAt: Number(verified) * 1000, drive };
}

try {
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt, failed: drive === "local-failure", snapshot }),
    { flag: "wx", mode: 0o600 });
  fs.renameSync(tmp, file);
} finally {
  fs.rmSync(tmp, { force: true });
}
