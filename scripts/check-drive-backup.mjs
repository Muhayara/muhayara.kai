// Operator-only. Never called by the dashboard, cron or the normal backup path.
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const root = path.resolve(import.meta.dirname, "..");
const db = path.resolve(process.env.DB_PATH || path.join(root, "data/bot.db"));
const status = db + ".backup-status.json";
const target = db + ".backup-check.json";
const host = os.hostname().split(".")[0].replace(/[^a-zA-Z0-9._-]/g, "") || "host";
const remote = process.env.BACKUP_RCLONE_REMOTE || "gdrive:Backup-wabot/" + host;
const validTime = n => Number.isSafeInteger(n) && n > 0 && n <= Date.now();

function latest() {
  const stat = fs.lstatSync(status);
  if (!stat.isFile() || stat.size > 4096) throw Error();
  const report = JSON.parse(fs.readFileSync(status, "utf8"));
  const s = report.snapshot, at = report.monitor?.lastUploadAt ?? (report.failed === false ? report.updatedAt : null);
  if (s?.drive !== "uploaded" || typeof s.name !== "string" || !/^bot-\d{8}-\d{6}\.db\.gz$/.test(s.name)
    || !validTime(at) || !validTime(s.verifiedAt) || s.verifiedAt > at || !Number.isSafeInteger(s.size) || s.size < 1) throw Error();
  return { at, name:s.name, size:s.size };
}

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function check() {
  const { at, name, size } = latest();
  const local = path.join(process.env.BACKUP_DIR || path.join(root,"data/backups"),name);
  const stat = fs.lstatSync(local);
  if (!stat.isFile() || stat.size !== size) throw Error();
  const expected = await checksum(local);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"wabot-drive-"));
  const copy = path.join(dir,name);
  const tmp = target+"."+randomUUID();
  try {
    const fd = fs.openSync(copy,"wx",0o600);
    let result;
    try {
      result = spawnSync("rclone",["cat","--count",String(size+1),"--",remote+"/"+name],{
        stdio:["ignore",fd,"ignore"], timeout:60000, killSignal:"SIGKILL",
      });
    } finally { fs.closeSync(fd); }
    const matched = result.status === 0 && fs.statSync(copy).size === size && await checksum(copy) === expected;
    const restored = matched ? spawnSync(process.execPath,[path.join(root,"scripts/verify-backup.mjs"),copy],{
      stdio:"ignore", timeout:60000, killSignal:"SIGKILL",
    }).status === 0 : null;
    const current = latest();
    if (current.at !== at || current.name !== name) throw Error();
    const evidence = { uploadAt:at, checkedAt:Date.now(), matched, restored };
    fs.writeFileSync(tmp,JSON.stringify(evidence),{flag:"wx",mode:0o600});
    fs.renameSync(tmp,target);
    console.log(matched ? "Salinan Drive cocok dengan arsip lokal." : "Salinan Drive tidak terbaca atau tidak cocok.");
    if (matched) console.log(restored ? "Uji pemulihan sementara lulus." : "Uji pemulihan sementara gagal.");
    if (!restored) process.exitCode=1;
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
    fs.rmSync(tmp,{force:true});
  }
}
try {
  if (process.getuid?.() === 0 || process.argv.length !== 2) throw Error();
  await check();
} catch {
  console.error("Pemeriksaan terhenti. Gunakan akun bot dan pastikan snapshot terakhir terunggah, tersedia lokal dan tidak berubah.");
  process.exitCode=1;
}
