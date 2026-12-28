import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createThreadsCommand(downloader: DownloaderService): Command {
  return {
    name: "threads",
    aliases: ["th"],
    category: "downloader",
    description: "Unduh video atau gambar dari postingan Threads.",
    usage: "threads <link threads>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) => isAllowedPlatformUrl(u, "threads"));
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("Kirim atau reply link Threads.\nContoh: `.threads https://www.threads.net/@user/post/...`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "threads", url });
      }
    },
  };
}
