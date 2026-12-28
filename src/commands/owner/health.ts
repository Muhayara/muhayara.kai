import { markCommandDenied, type CommandPerf } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import {
  formatBytesCompact,
  type HealthService,
} from "../../services/health/health-service.js";
import { jidToDigits } from "../../utils/jid.js";

export function createHealthCommand(
  health: HealthService,
  audit?: AuditService,
  defaultPrefix: string = ".",
  perf?: CommandPerf,
  resolveCommand?: (trigger: string) => string | undefined,
  providerReport?: () => string,
  quotaReport?: () => string,
  journalReport?: () => string,
): Command {
  return {
    name: "health",
    aliases: ["hc", "cekbot", "doctor"],
    category: "owner",
    description: "Pemeriksaan kesehatan operasional menyeluruh semua subsistem bot & pembersih temp.",
    usage: "health [clean | perf [perintah] | provider | resources | quota | backup]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, args) {
      if (ctx.isGroup || !ctx.isOwner) {
        markCommandDenied();
        await ctx.reply("Diagnostik hanya tersedia di DM Owner.");
        return;
      }
      const sub = (args[0] ?? "").trim().toLowerCase();

      if (sub === "backup") {
        await ctx.reply(await health.backupReport());
        return;
      }

      if (sub === "quota") {
        await ctx.reply(quotaReport?.() ?? "Laporan kuota belum tersedia.");
        return;
      }

      if (sub === "resources") {
        await ctx.reply([await health.resourceReport(), health.deliveryReport?.(), perf?.queueSummary()].filter(Boolean).join("\n"));
        return;
      }

      if (sub === "provider") {
        await ctx.reply(providerReport?.() ?? "Laporan provider belum tersedia.");
        return;
      }

      if (sub === "perf") {
        const trigger = args[1]?.toLowerCase().replace(/^\./, "");
        const name = trigger ? resolveCommand?.(trigger) ?? trigger : undefined;
        await ctx.reply(perf?.report(defaultPrefix, name) ?? "Belum ada sampel untuk laporan ini.");
        return;
      }

      if (sub === "clean" || sub === "sweep" || sub === "bersih") {
        const forceAll = (args[1] ?? "").toLowerCase() === "all";
        const maxAgeMs = forceAll ? 0 : 30 * 60 * 1000;
        const { deletedFiles, freedBytes } = health.cleanTemp(maxAgeMs);

        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "CLEANUP",
          target: forceAll ? "data/tmp (all)" : "data/tmp (>30m)",
          status: "ok",
          severity: "info",
          detail: { deletedFiles, freedBytes },
        });

        await ctx.reply(
          `🧹 *Temp Sweeper Selesai*\n• File dihapus: *${deletedFiles}* file\n• Ruang dibersihkan: *${formatBytesCompact(freedBytes)}*`,
        );
        return;
      }

      void ctx.react("🩺").catch(() => {});
      const r = await health.checkAll();

      const verdictHeader =
        r.level === "healthy"
          ? "🟢 *STATUS KESELURUHAN: SEHAT (OPERASIONAL PENUH)*"
          : r.level === "degraded"
            ? "🟡 *STATUS KESELURUHAN: PERLU DICEK (DEGRADED)*"
            : "🔴 *STATUS KESELURUHAN: KRITIS (TINDAKAN DIPERLUKAN)*";

      const lines: string[] = [
        "🩺 *HEALTH CHECK OPERASIONAL BOT*",
        verdictHeader,
        ...(journalReport ? [journalReport()] : []),
      ];

      if (r.reasons.length > 0) {
        lines.push(...r.reasons.map((reason) => `  ↳ ⚠️ _${reason}_`));
      }

      // 1. WhatsApp Socket & Auth
      const auth = r.connection.authStorage === "sqlite"
        ? "SQLite • baris kredensial"
        : "File • creds.json (" + r.connection.authFilesCount + " file key)";
      const botPhone = r.connection.botUserJid ? "••••" + jidToDigits(r.connection.botUserJid).slice(-4) : "-";
      lines.push(
        "",
        "📡 *1. Koneksi WhatsApp & Sesi Auth*",
        `• Socket WA: ${r.connection.connected ? `🟢 Terhubung (\`${botPhone}\`)` : "🔴 Terputus"}`,
        `• Reconnect tercatat: *${r.connection.reconnectCount}x*`,
        `• Kredensial Auth: ${auth} • ${r.connection.credsPresent ? "✅ tersedia" : "❌ tidak terbaca"}`,
      );

      // 2. Database SQLite
      const tc = r.database.tableCounts;
      lines.push(
        "",
        "🗄️ *2. Database SQLite & Tabel*",
        `• Integritas (\`quick_check\`): ${r.database.ok ? `✅ OK (${r.database.journalMode.toUpperCase()})` : `❌ ${r.database.message}`}`,
        `• Ukuran DB Operasional: *${formatBytesCompact(r.database.dbSizeBytes)}* (WAL: ${formatBytesCompact(r.database.walSizeBytes)})`,
        `• Baris Tabel: WL *${tc.whitelistedUsers}* | Grup *${tc.whitelistedGroups}* | LID *${tc.jidMappings}* | Cmd *${tc.commandStats}* | DL *${tc.downloadStats}* | Audit *${tc.auditLogs}* | AI *${tc.aiSessions}*`,
      );

      // 3. System Binaries & Codecs
      const enc = r.binaries.media.encoders;
      lines.push(
        "",
        "⚙️ *3. Binary Media & Codec Sistem*",
        `• \`yt-dlp\`: ${r.binaries.ytdlp.available ? `✅ v${r.binaries.ytdlp.version}` : "❌ Tidak ditemukan"}`,
        `• \`ffmpeg\`: ${r.binaries.media.ffmpeg.available ? `✅ v${r.binaries.media.ffmpeg.version}` : "❌ Tidak ditemukan"}`,
        `• \`ffprobe\`: ${r.binaries.media.ffprobe.available ? "✅ Siap" : "❌ Tidak ditemukan"}`,
        `• Encoder: WebP ${enc.libwebp ? "✅" : "❌"} | AnimWebP ${enc.libwebpAnim ? "✅" : "⚠️"} | Opus ${enc.libopus ? "✅" : "❌"} | MP3 ${enc.libmp3lame ? "✅" : "⚠️"}`,
      );

      // 4. API Integrations & Features
      lines.push(
        "",
        "🔌 *4. Integrasi API & Fitur*",
        `• Gemini AI: ${r.integrations.geminiConfigured ? `✅ Siap (\`${r.integrations.activeGeminiModel}\`)` : "⚠️ GEMINI_API_KEY kosong"}`,
        `• JereXD API: ${r.integrations.jerexdKeysCount > 0 ? `✅ Aktif (*${r.integrations.jerexdKeysCount} Akun* — Rotasi & Failover)` : "Kosong"}`,
        `• RapidAPI IG: ${r.integrations.rapidApiConfigured ? "✅ Aktif (+ fallback yt-dlp)" : "Kosong (mode langsung yt-dlp)"}`,
        `• Proxy Reddit: ${r.integrations.redditProxyConfigured ? "✅ Worker Aktif" : "Direct JSON"}`,
        `• Sound Sticker WA Beta: ${r.integrations.soundStickerEnabled ? "✅ Aktif" : "Nonaktif"}`,
      );

      // 5. Cookies
      const cookieLines = r.cookies.map((c) => {
        if (!c.present) return `• \`${c.fileName}\`: ⚪ Tidak dipasang _(opsional)_`;
        const expText =
          c.earliestExpiryDays !== null
            ? c.earliestExpiryDays <= 5
              ? ` ⚠️ exp ${c.earliestExpiryDays}h`
              : ` (exp ~${c.earliestExpiryDays}h)`
            : "";
        return `• \`${c.fileName}\`: ✅ ${formatBytesCompact(c.sizeBytes)}${expText}`;
      });
      lines.push("", "🍪 *5. Status File Cookie (`data/cookies/`)*", ...cookieLines);

      // 6. Runtime, Queues & Temp
      const queueText =
        r.runtime.queues.length > 0
          ? r.runtime.queues.map((q) => `${q.name}: ${q.running} jalan / ${q.queued} antre`).join(" | ")
          : "Idle";
      lines.push(
        "",
        "🚦 *6. Antrean, Memori & Folder Temp*",
        `• Event Loop Lag: *${r.runtime.eventLoopLagMs.toFixed(2)} ms*`,
        `• Memori Proses: RSS *${formatBytesCompact(r.runtime.rssBytes)}* | Heap *${formatBytesCompact(r.runtime.heapUsedBytes)}*`,
        `• Antrean: ${queueText}`,
        health.deliveryReport(),
        `• Temp (\`data/tmp\`): *${r.runtime.temp.totalFiles}* file (${formatBytesCompact(r.runtime.temp.totalBytes)}) • Gantung >30m: *${r.runtime.temp.staleFiles}* file`,
      );

      // 7. 24h Telemetry
      const t = r.telemetry24h;
      lines.push(
        "",
        "📈 *7. Telemetri Audit 24 Jam Terakhir*",
        `• Total Event: *${t.totalEvents}* (✅ OK: ${t.okCount} | ❌ Gagal: ${t.failedCount} | ⛔ Ditolak: ${t.deniedCount} | 🚨 Alert: ${t.alertCount})`,
        `• Pemakaian Modul: Download *${t.downloadsCount}x* | AI *${t.aiQueriesCount}x* | Stiker *${t.stickersCount}x*`,
      );

      if (r.runtime.temp.staleFiles > 0) {
        lines.push(
          "",
          `💡 Ketik \`${defaultPrefix}health clean\` untuk membersihkan file temp gantung (>30 menit).`,
        );
      }

      await ctx.reply(lines.join("\n"));
    },
  };
}
