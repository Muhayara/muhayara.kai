import type { AccessMode } from "../../config/env.js";
import type { Command } from "../../core/types.js";

export interface InfoCommandOptions {
  readonly botName: string;
  readonly dmOnly: boolean;
  readonly accessMode: AccessMode;
  readonly startedAtMs: number;
}

function formatUptime(ms: number): string {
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

export function createInfoCommand(options: InfoCommandOptions): Command {
  return {
    name: "info",
    aliases: ["status", "runtime"],
    category: "general",
    description: "Tampilkan status runtime, penggunaan RAM, dan mode bot.",
    usage: "info",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx) {
      const mem = process.memoryUsage();
      const uptime = formatUptime(Date.now() - options.startedAtMs);
      const chatScope = options.dmOnly ? "Personal / DM Only (Grup Nonaktif)" : "Personal + Grup Whitelist";

      const lines = [
        `📊 *Status ${options.botName}*`,
        `• Mode Chat: ${chatScope}`,
        `• Mode Akses: ${options.accessMode}`,
        `• Uptime: ${uptime}`,
        `• RAM (RSS / Heap): ${formatMegabytes(mem.rss)} / ${formatMegabytes(mem.heapUsed)}`,
        `• Runtime: Node.js ${process.version} (${process.platform}/${process.arch})`,
      ];

      await ctx.reply(lines.join("\n"));
    },
  };
}
