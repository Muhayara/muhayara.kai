import type { AccessMode } from "../../config/env.js";
import type { CommandRegistry } from "../../core/registry.js";
import type { Command } from "../../core/types.js";
import type { BotDatabase } from "../../services/db/store.js";
import { jidToDigits } from "../../utils/jid.js";
import { collectSystemSnapshot } from "../../utils/system-info.js";

export interface ConnectionStatusView {
  readonly connected: boolean;
  readonly botUserJid: string | null;
  readonly reconnectCount: number;
}

export interface InfoCommandOptions {
  readonly botName: string;
  readonly prefixes: readonly string[];
  readonly dmOnly: boolean;
  readonly accessMode: AccessMode;
  readonly ownersCount: number;
  readonly startedAtMs: number;
  readonly registry: CommandRegistry;
  readonly store: BotDatabase;
  readonly getConnectionStatus: () => ConnectionStatusView;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days}h`);
  if (hours > 0) parts.push(`${hours}j`);
  if (minutes > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}d`);
  return parts.join(" ");
}

function formatMegabytes(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatGigabytesOrMb(bytes: number): string {
  const gb = bytes / (1024 * 1024 * 1024);
  if (gb >= 1) {
    return `${gb.toFixed(1)} GB`;
  }
  return formatMegabytes(bytes);
}

function describeLagHealth(lagMs: number): string {
  if (lagMs < 20) return "Normal";
  if (lagMs < 100) return "Sedang";
  return "Sibuk";
}

function describeCallerVia(senderPn: string | null, senderLid: string | null): string {
  if (senderPn && senderLid) return "via PN & LID";
  if (senderPn) return "via PN";
  if (senderLid) return "via LID";
  return "via JID";
}

export function createInfoCommand(options: InfoCommandOptions): Command {
  const defaultPrefix = options.prefixes[0] ?? "!";

  return {
    name: "info",
    aliases: ["status", "runtime"],
    category: "general",
    description: "Tampilkan info sistem, koneksi, performa, dan statistik bot (Owner & Whitelist).",
    usage: "info",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx) {
      // Defense-in-depth: perintah !info dikunci khusus Owner & nomor terpilih (Whitelist) saja
      if (!ctx.isOwner && !ctx.isWhitelisted) {
        return;
      }

      const sys = await collectSystemSnapshot();
      const conn = options.getConnectionStatus();

      const botDigits = conn.botUserJid ? jidToDigits(conn.botUserJid) : "-";
      const connLabel = conn.connected
        ? `Terhubung (${botDigits || "aktif"}) • Reconnect: ${conn.reconnectCount}x`
        : `Terputus • Reconnect: ${conn.reconnectCount}x`;

      const prefixDisplay = options.prefixes.map((p) => `\`${p}\``).join(" ");
      const whitelistedCount = options.store.listWhitelistedUsers().length;
      const whitelistedGroupsCount = options.store.listWhitelistedGroups().length;
      const chatScope =
        options.dmOnly && whitelistedGroupsCount === 0
          ? "Personal / DM Only"
          : "Personal + Grup Whitelist";
      const jidMappingsCount = options.store.countJidMappings();
      const topStats = options.store.getCommandStats().slice(0, 5);
      const topStatsText =
        topStats.length > 0
          ? topStats
              .map((row, idx) => `  ${idx + 1}. \`${defaultPrefix}${row.command}\` — ${row.count}x`)
              .join("\n")
          : "  • Belum ada riwayat perintah";

      const cpuSpeedPart = sys.cpuSpeedMhz > 0 ? ` @ ${sys.cpuSpeedMhz} MHz` : "";
      const loadAvgText = sys.loadAvg.map((n) => n.toFixed(2)).join(", ");

      const callerRole = ctx.isOwner ? "Owner" : "Whitelist";
      const callerVia = describeCallerVia(ctx.senderPn, ctx.senderLid);

      // Catatan: Sisa storage / disk sengaja TIDAK disertakan sesuai spesifikasi terkunci.
      const lines = [
        "📊 *INFO & STATUS BOT*",
        "",
        "🤖 *Bot & Koneksi*",
        `• Nama: *${options.botName}*`,
        `• Prefix: ${prefixDisplay}`,
        `• Mode Chat: ${chatScope}`,
        `• Mode Akses: ${options.accessMode}`,
        `• Koneksi: ${connLabel}`,
        `• Uptime Bot: ${formatDuration(Date.now() - options.startedAtMs)}`,
        `• Uptime Perangkat: ${formatDuration(sys.deviceUptimeMs)}`,
        `• Command Aktif: ${options.registry.listAll().length} perintah`,
        "",
        "⚡ *Performa & Runtime*",
        `• Runtime: Node.js ${sys.nodeVersion} (${sys.platformArch}) • PID: ${sys.pid}`,
        `• RAM Bot: RSS ${formatMegabytes(sys.botRssBytes)} | Heap ${formatMegabytes(sys.botHeapUsedBytes)} / ${formatMegabytes(sys.botHeapTotalBytes)}`,
        `• CPU Bot: ${sys.botCpuUserSec}s user / ${sys.botCpuSystemSec}s sys`,
        `• Event Loop Lag: ${sys.eventLoopLagMs} ms (${describeLagHealth(sys.eventLoopLagMs)})`,
        "",
        "💻 *Perangkat Host*",
        `• Hostname: ${sys.hostname}`,
        `• OS: ${sys.osPretty} (${sys.kernel})`,
        `• CPU: ${sys.cpuModel} (${sys.cpuCores} cores${cpuSpeedPart})`,
        `• Load Avg: ${loadAvgText}`,
        `• RAM Perangkat: ${formatGigabytesOrMb(sys.usedMemBytes)} / ${formatGigabytesOrMb(sys.totalMemBytes)} (${sys.usedMemPercent}% terpakai, sisa ${formatGigabytesOrMb(sys.freeMemBytes)})`,
        `• Baterai: ${sys.batteryStatus}`,
        "",
        "📈 *Statistik & Akses*",
        `• User Terdaftar: ${options.ownersCount} Owner, ${whitelistedCount} Whitelist`,
        `• Grup Whitelist: ${whitelistedGroupsCount} grup`,
        `• Mapping JID: ${jidMappingsCount} pasangan (PN ↔ LID)`,
        "• Top 5 Command:",
        topStatsText,
        "",
        "👤 *Pemanggil*",
        `• ${ctx.pushName} — Role: ${callerRole} (${callerVia})`,
      ];

      await ctx.reply(lines.join("\n"));
    },
  };
}
