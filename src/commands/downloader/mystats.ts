import type { Command } from "../../core/types.js";
import type { BotDatabase } from "../../services/db/store.js";
import { PLATFORM_LABELS, type DownloadPlatform } from "../../services/downloader/types.js";

export function createMystatsCommand(store: BotDatabase): Command {
  return {
    name: "mystats",
    aliases: ["dlstats"],
    category: "downloader",
    description: "Lihat jumlah unduhan per platform yang pengirimannya dikonfirmasi WhatsApp.",
    usage: "mystats",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx) {
      const rows = store.getUserDownloadStats(ctx.senderId);
      if (rows.length === 0) {
        await ctx.reply("📊 Kamu belum memiliki riwayat unduhan media.");
        return;
      }

      const total = rows.reduce((sum, r) => sum + r.count, 0);
      const details = rows.map((r) => {
        const label = PLATFORM_LABELS[r.platform as DownloadPlatform] ?? r.platform.toUpperCase();
        return `• *${label}:* ${r.count}x`;
      });

      const lines = [
        `📊 *Statistik Download — ${ctx.pushName}*`,
        ...details,
        "",
        `Total berhasil: *${total} unduhan*`,
      ];
      await ctx.reply(lines.join("\n"));
    },
  };
}
