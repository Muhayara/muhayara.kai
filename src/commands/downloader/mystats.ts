import type { Command } from "../../core/types.js";
import type { BotDatabase } from "../../services/db/store.js";
import { PLATFORM_LABELS, type DownloadPlatform } from "../../services/downloader/types.js";
import { botHeader, divider } from "../../utils/bot-header.js";
import { usageBar } from "../../utils/usage-bar.js";

function platformLabel(platform: string): string {
  if (platform === "mediafire") return "MediaFire";
  if (platform === "terabox") return "TeraBox";
  return PLATFORM_LABELS[platform as DownloadPlatform] ?? platform.toUpperCase();
}

export function createMystatsCommand(store: BotDatabase, botName: string, prefix: string): Command {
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
      const total = rows.reduce((sum, row) => sum + row.count, 0);
      const header = botHeader(botName, ctx.pushName);
      const lines = [...header.lines];
      const favorite = rows[0];
      if (!favorite) {
        lines.push("> 0 unduhan berhasil", "", "```Download Statistics```", "",
          "Kamu belum memiliki riwayat unduhan.",
          "Mulai dengan mengirim tautan media.", "", "*`" + prefix + "dl　<link>`*");
      } else {
        lines.push("> Total: " + total + " unduhan", "> Platform: " + rows.length,
          "> Favorit: " + platformLabel(favorite.platform), "", "```Top Platforms```");

        for (const [index, row] of rows.entries()) {
          const label = platformLabel(row.platform);
          if (index < 3) {
            lines.push("", (index + 1) + ". " + label + " — `" + row.count + "x`",
              usageBar(row.count, total, "wide"));
          } else {
            if (index === 3) lines.push("", "```Other Platforms```");
            lines.push(label + ": `" + row.count + "x`", usageBar(row.count, total, "compact"));
          }
        }
        lines.push("", "```Your Profile```", "Nama: `" + (header.name || "—") + "`",
          "Role: `" + (ctx.isOwner ? "Owner" : "Whitelist") + "`");
      }
      lines.push("", divider, "⌕ `" + prefix + "help dl`", "⌗ `" + prefix + "menu downloader`",
        "", "© " + botName);
      await ctx.reply(lines.join("\n"), { linkPreview: false });
    },
  };
}
