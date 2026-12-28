import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createXCommand(downloader: DownloaderService): Command {
  return {
    name: "x",
    aliases: ["twitter", "tw"],
    category: "downloader",
    description: "Unduh video HD, foto, atau GIF dari Twitter / X.",
    usage: "x <link_x_twitter>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("⚠️ Masukkan link X/Twitter. Contoh: `.x https://x.com/user/status/123456`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "x", url });
      }
    },
  };
}
