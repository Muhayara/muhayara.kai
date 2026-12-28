import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";

const timestamp = z.number().int().positive();
const record = z.object({
  updatedAt: timestamp,
  failed: z.boolean(),
  // Optional dashboard history is never displayed by the DM report.
  monitor: z.unknown().optional(),
  snapshot: z.object({
    name: z.string().regex(/^bot-\d{8}-\d{6}\.db\.gz$/),
    size: z.number().int().positive(),
    verifiedAt: timestamp,
    drive: z.enum(["pending", "uploaded", "skipped", "failed"]),
  }).strict().nullable(),
}).strict();

const driveLabels = {
  pending: "belum ada hasil unggahan",
  uploaded: "unggahan berhasil",
  skipped: "unggahan dilewati",
  failed: "unggahan gagal",
};

function age(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  return minutes < 1 ? "<1 menit" : minutes < 60 ? minutes + " menit" :
    minutes < 1440 ? Math.floor(minutes / 60) + " jam " + minutes % 60 + " menit" :
    Math.floor(minutes / 1440) + " hari " + Math.floor(minutes / 60) % 24 + " jam";
}

// Only read the small sidecar. Do not open archives, contact Drive or echo paths.
export async function backupReport(env: Pick<AppEnv, "dbPath" | "backupDir">, now = Date.now()) {
  const file = path.resolve(env.dbPath) + ".backup-status.json";
  const invalid = "Status backup tidak dapat divalidasi. Periksa skrip backup dan waktu sistem.";
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4096) return invalid;
    const { updatedAt, failed, snapshot } = record.parse(JSON.parse(await readFile(file, "utf8")));
    if (updatedAt > now || (snapshot && snapshot.verifiedAt > updatedAt) || (!failed && !snapshot)) return invalid;
    const lines = ["*Backup database*", failed
      ? "Percobaan lokal terakhir gagal • " + age(now - updatedAt) + " lalu"
      : "Snapshot lokal lolos verifikasi saat dibuat."];
    if (!snapshot) return [...lines, "Belum ada snapshot terverifikasi yang tercatat."].join("\n");
    const db = path.resolve(env.dbPath);
    const dir = env.backupDir || (path.basename(db) === "bot.db" ? path.join(path.dirname(db), "backups") : db + ".backups");
    const archive = await lstat(path.resolve(dir, snapshot.name)).catch(() => null);
    lines.push("Verifikasi terakhir • " + age(now - snapshot.verifiedAt) + " lalu",
      archive?.isFile() && archive.size === snapshot.size
        ? "Arsip lokal tersedia • ukuran sesuai catatan"
        : "⚠️ Arsip lokal hilang, berubah, atau tidak dapat diakses.",
      "Google Drive • " + driveLabels[snapshot.drive] + " untuk snapshot ini",
      "Status berdasarkan catatan skrip backup. Isi arsip dan Drive tidak diperiksa ulang.");
    return lines.join("\n");
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "ENOENT"
      ? "Belum ada catatan backup untuk database ini. Status tersedia setelah skrip backup terbaru dijalankan."
      : invalid;
  }
}
