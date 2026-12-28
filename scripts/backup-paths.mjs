import { createHash } from "node:crypto";
import os from "node:os";
import path from "node:path";

export function backupPaths(database) {
  const db = path.resolve(database);
  const host = os.hostname().split(".")[0].replace(/[^a-zA-Z0-9._-]/g, "") || "host";
  // Keep the existing production folder. Other databases use siblings so
  // retention on one destination cannot recurse into another instance.
  const suffix = db === path.resolve(import.meta.dirname, "../data/bot.db")
    ? "" : "-db-" + createHash("sha256").update(db).digest("hex").slice(0, 16);
  return {
    dir: path.basename(db) === "bot.db" ? path.join(path.dirname(db), "backups") : db + ".backups",
    remote: "gdrive:Backup-wabot/" + host + suffix,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  process.stdout.write(backupPaths(process.argv[2])[process.argv[3]]);
}
