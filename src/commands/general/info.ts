import { activeServiceBytes } from "../../utils/memory.js";
import { usageBar } from "../../utils/usage-bar.js";
import type { AccessMode } from "../../config/env.js";
import type { CommandRegistry } from "../../core/registry.js";
import type { Command } from "../../core/types.js";
import type { BotDatabase } from "../../services/db/store.js";
import { botHeader, divider } from "../../utils/bot-header.js";
import { collectSystemSnapshot, type SystemSnapshot } from "../../utils/system-info.js";
import type { QueueSnapshot } from "../../services/health/health-service.js";

export interface ConnectionStatusView {
  readonly connected: boolean;
  readonly botUserJid: string | null;
  readonly reconnectCount: number;
}

interface ServiceLoad {
  queues: readonly QueueSnapshot[];
  responseP95Ms?: number;
  memory?: { current: number; inactive: number; limit?: number };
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
  readonly getLoad?: () => ServiceLoad;
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (days > 0) parts.push(`${days} hari`);
  if (hours > 0) parts.push(`${hours} jam`);
  if (minutes > 0) parts.push(`${minutes} menit`);
  if (!parts.length) parts.push(`${seconds} detik`);
  return parts.join(" ");
}

function mb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function describePerformance(sys: SystemSnapshot, load?: ServiceLoad) {
  const mem = load?.memory;
  // Ignore reclaimable file cache. Keep the existing RAM bars relative to the host.
  const ram = mem?.limit ? activeServiceBytes(mem) / mem.limit
    : sys.totalMemBytes > 0 ? sys.botRssBytes / sys.totalMemBytes : 0;
  const cpu = sys.processCpuPercent ?? 0;
  const wait = (load?.queues ?? []).reduce((max, q) => q.queued > 0 ? Math.max(max, q.oldestMs ?? 0) : max, 0);
  const response = load?.responseP95Ms ?? 0;
  if (sys.eventLoopLagMs >= 100 || cpu >= 90 || ram >= 0.9 || wait >= 30_000 || response >= 5000) return "Sibuk";
  if (sys.eventLoopLagMs >= 20 || cpu >= 75 || ram >= 0.75 || wait >= 5000 || response >= 1500) return "Sedang";
  return "Normal";
}

function describeCallerVia(senderPn: string | null, senderLid: string | null): string {
  if (senderPn && senderLid) return "PN & LID";
  if (senderPn) return "PN";
  if (senderLid) return "LID";
  return "JID";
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

      const header = botHeader(options.botName, ctx.pushName);
      const groups = options.store.listWhitelistedGroups().length;
      const chat = options.dmOnly && groups === 0 ? "Personal" : "Personal & Group";
      const commands = options.registry.listAll().filter(c => ctx.isOwner || c.permission !== "owner");
      const top = options.store.getCommandStats().slice(0, 5);
      const mode = options.accessMode.charAt(0).toUpperCase() + options.accessMode.slice(1);
      const cpu = sys.cpuModel.replace(/\s+\d+-Core Processor$/i, "").replace(/\s+/g, " ");
      const lines = [
        ...header.lines,
        "> Status: " + (conn.connected ? "Online" : "Offline"),
        "> Performa: " + describePerformance(sys, options.getLoad?.()),
        "> Uptime: " + formatDuration(Date.now() - options.startedAtMs),
        "",
        "```Bot Information```",
        "Nama: `" + options.botName + "`",
        "Prefix: " + options.prefixes.map(p => "`" + p + "`").join(" "),
        "Mode: `" + mode + "`",
        "Chat: `" + chat + "`",
        "Command: `" + commands.length + "`",
        "Reconnect: `" + conn.reconnectCount + "x`",
        "",
        "```Performance```",
        "RAM Bot (RSS): `" + mb(sys.botRssBytes) + " MiB`",
        usageBar(sys.botRssBytes, sys.totalMemBytes, "compact") + " RAM server",
        "Heap: `" + mb(sys.botHeapUsedBytes) + " / " + mb(sys.botHeapTotalBytes) + " MiB`",
        usageBar(sys.botHeapUsedBytes, sys.botHeapTotalBytes, "wide"),
        "Event Loop: `" + sys.eventLoopLagMs + " ms`",
        "Runtime: `Node.js " + sys.nodeVersion + "`",
        "",
        "```Server```",
        "OS: `" + sys.osPretty + "`",
        "CPU: `" + cpu + "`",
        "Core: `" + sys.cpuCores + " vCPU`",
        "RAM server: `" + mb(sys.usedMemBytes) + " / " + mb(sys.totalMemBytes) + " MiB`",
        usageBar(sys.usedMemBytes, sys.totalMemBytes, "compact"),
        "Load: `" + sys.loadAvg.map(n => n.toFixed(2)).join("  ") + "`",
        "Uptime: `" + formatDuration(sys.deviceUptimeMs) + "`",
        "",
        "```Statistics```",
        "Owner: `" + options.ownersCount + "`",
        "Whitelist: `" + options.store.listWhitelistedUsers().length + "`",
        "Group: `" + groups + "`",
        "JID Mapping: `" + options.store.countJidMappings() + "`",
        "",
        "```Top Commands```",
        ...top.map((row, i) => (i + 1) + ". `" + defaultPrefix + row.command + "` — " + row.count + "x"),
        ...(top.length ? [] : ["Belum ada riwayat perintah."]),
        "",
        "```Your Profile```",
        "Nama: `" + (header.name || "—") + "`",
        "Role: `" + (ctx.isOwner ? "Owner" : "Whitelist") + "`",
        "Identity: `" + describeCallerVia(ctx.senderPn, ctx.senderLid) + "`",
        "",
        divider,
        "⌕ `" + defaultPrefix + "help <perintah>`",
        "⌗ `" + defaultPrefix + "menu`",
        "",
        "© " + options.botName,
      ];
      await ctx.reply(lines.join("\n"), { linkPreview: false });
    },
  };
}
