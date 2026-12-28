import { markCommandDenied, currentTrace, markCommandFailure } from "../../services/health/command-perf.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export interface BackupCommandDeps {
  readonly dbPath: string;
  readonly scriptPath?: string;
  readonly audit?: AuditService;
}

function runBackupScript(
  scriptPath: string,
  dbPath: string,
): Promise<{ readonly code: number | null; readonly output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [scriptPath], {
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        DB_PATH: path.resolve(dbPath),
        BACKUP_SOURCE: "manual",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let combined = "";
    // The shell may be waiting on rclone. Terminate its whole process group.
    let force: NodeJS.Timeout | undefined;
    const stop = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch { /* Already exited. */ }
    };
    const timer = setTimeout(() => {
      stop("SIGTERM");
      force = setTimeout(() => stop("SIGKILL"), 3000);
    }, 75_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (combined.length < 16_384) combined += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (combined.length < 16_384) combined += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(force);
      resolve({ code, output: combined.trim() });
    });
  });
}

export function createBackupCommand(deps: BackupCommandDeps): Command {
  const scriptPath = deps.scriptPath ?? path.resolve(process.cwd(), "scripts", "backup-db.sh");

  return {
    name: "backup",
    aliases: ["backupdb"],
    category: "owner",
    description: "Buat snapshot atomik bot.db dan unggah ke Google Drive (khusus DM Owner).",
    usage: "backup",
    permission: "owner",
    cooldownMs: 10_000,
    async run(ctx) {
      if (ctx.isGroup) {
        markCommandDenied();
        await ctx.reply("🔒 Demi keamanan, jalankan `.backup` langsung di DM pribadi Owner.");
        return;
      }

      if (!fs.existsSync(scriptPath)) {
        markCommandFailure();
        await ctx.reply("⚠️ Skrip `scripts/backup-db.sh` tidak ditemukan di server.");
        return;
      }

      void ctx.react("⏳").catch(() => {});
      const startedAt = Date.now();

      try {
        const res = await runBackupScript(scriptPath, deps.dbPath);
        const durationSec = ((Date.now() - startedAt) / 1000).toFixed(1);

        if (res.code !== 0) {
          const trace = currentTrace();
          if (trace) {
            if (res.code === 75) trace.outcome = "limited";
            else {
              trace.code = res.code === 2 ? "backup_drive" : "backup_local";
              if (res.code === 2) trace.outcome = "partial";
            }
          }
          markCommandFailure();
        }
        if (res.code === 75) {
          await ctx.reply("Backup database ini masih berjalan. Periksa `.health backup` setelah selesai.");
          return;
        }
        if (res.code === 2) {
          deps.audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "SYSTEM",
            target: "manual_backup",
            status: "failed",
            severity: "warning",
            detail: { code: 2, localOk: true, driveOk: false, durationMs: Date.now() - startedAt },
          });
          void ctx.react("⚠️").catch(() => {});
          await ctx.reply(
            [
              `⚠️ *Backup Parsial* (${durationSec}s)`,
              "• Lokal: ✅ Berhasil",
              "• Google Drive: ❌ Backup offsite gagal",
              "",
              /konfigurasi rclone tidak dapat (dibaca|diperbarui)|permission denied/i.test(res.output)
                ? "Periksa kepemilikan dan izin rclone.conf serta foldernya. Akun bot perlu akses baca dan tulis untuk memperbarui token."
                : res.output.includes("GAGAL membaca daftar remote")
                  ? "rclone gagal membaca daftar remote. Periksa konfigurasi akun layanan."
                  : "Periksa akses Google Drive dan koneksi rclone.",
            ].join("\n"),
          );
          return;
        }

        if (res.code !== 0) {
          deps.audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "SYSTEM",
            target: "manual_backup",
            status: "failed",
            severity: "error",
            detail: { code: res.code, durationMs: Date.now() - startedAt },
          });
          void ctx.react("❌").catch(() => {});
          await ctx.reply(`❌ *Backup Gagal* (kode ${res.code ?? "timeout"}). Periksa log backup dan verifikasi arsip lokal.`);
          return;
        }

        const driveUploaded = res.output.includes("Google Drive: Berhasil");
        deps.audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "SYSTEM",
          target: "manual_backup",
          status: "ok",
          severity: "info",
          detail: { localOk: true, driveUploaded, durationMs: Date.now() - startedAt },
        });
        void ctx.react("✅").catch(() => {});
        await ctx.reply(
          [
            `💾 *Backup Database Selesai* (${durationSec}s)`,
            "• Lokal: ✅ Berhasil",
            `• Google Drive: ${driveUploaded ? "✅ Berhasil diunggah" : "ℹ️ Dilewati (tidak terkonfigurasi)"}`,
            "",
            "Snapshot lokal lolos verifikasi.",
          ].join("\n"),
        );
      } catch {
        markCommandFailure();
        void ctx.react("❌").catch(() => {});
        await ctx.reply("❌ *Backup gagal.* Periksa log layanan dan izin menjalankan skrip backup.");
      }
    },
  };
}
