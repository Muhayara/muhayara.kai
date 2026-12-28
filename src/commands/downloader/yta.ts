import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createYtaCommand(downloader: DownloaderService): Command {
  return {
    name: "yta",
    aliases: ["ytmp3"],
    category: "downloader",
    description: "Unduh audio MP3 (192 kbps) langsung dari link YouTube.",
    usage: "yta <link_youtube>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("⚠️ Masukkan link YouTube. Contoh: `.yta https://youtu.be/xxx`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({
          ctx,
          downloader,
          platform: "yt",
          url,
          quality: "audio",
        });
      }
    },
  };
}
