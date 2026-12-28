import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createCapcutCommand(downloader: DownloaderService): Command {
  return {
    name: "capcut",
    aliases: ["cc"],
    category: "downloader",
    description: "Unduh video template CapCut tanpa watermark.",
    usage: "capcut <link capcut>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) => isAllowedPlatformUrl(u, "capcut"));
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("Kirim atau reply link template CapCut.\nContoh: `.capcut https://www.capcut.com/t/...`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "capcut", url });
      }
    },
  };
}
