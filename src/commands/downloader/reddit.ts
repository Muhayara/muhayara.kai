import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createRedditCommand(downloader: DownloaderService): Command {
  return {
    name: "reddit",
    aliases: ["rd"],
    category: "downloader",
    description: "Unduh video (dengan audio), galeri foto, atau GIF dari Reddit.",
    usage: "reddit <link_reddit>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply(
          "⚠️ Masukkan link Reddit. Contoh: `.reddit https://www.reddit.com/r/sub/comments/xxx`",
        );
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "reddit", url });
      }
    },
  };
}
