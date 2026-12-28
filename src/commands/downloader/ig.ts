import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createIgCommand(downloader: DownloaderService): Command {
  return {
    name: "ig",
    aliases: ["instagram", "reels"],
    category: "downloader",
    description: "Unduh foto, carousel, atau Reels dari Instagram.",
    usage: "ig <link_instagram>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("⚠️ Masukkan link Instagram. Contoh: `.ig https://www.instagram.com/reel/xxx`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "ig", url });
      }
    },
  };
}
