import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createFbCommand(downloader: DownloaderService): Command {
  return {
    name: "fb",
    aliases: ["facebook", "fbdl"],
    category: "downloader",
    description: "Unduh video atau Reels dari Facebook dalam kualitas HD.",
    usage: "fb <link facebook>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) => isAllowedPlatformUrl(u, "fb"));
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("Kirim atau reply link video/Reels Facebook.\nContoh: `.fb https://www.facebook.com/watch/?v=...`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "fb", url });
      }
    },
  };
}
