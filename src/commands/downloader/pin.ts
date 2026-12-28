import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createPinCommand(downloader: DownloaderService): Command {
  return {
    name: "pin",
    aliases: ["pinterest"],
    category: "downloader",
    description: "Unduh foto resolusi penuh atau video dari Pinterest.",
    usage: "pin <link pinterest>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) => isAllowedPlatformUrl(u, "pin"));
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("Kirim atau reply link Pinterest (`pinterest.com` / `pin.it`).\nContoh: `.pin https://pin.it/...`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "pin", url });
      }
    },
  };
}
