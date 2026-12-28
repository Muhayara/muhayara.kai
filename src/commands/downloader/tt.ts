import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createTikTokCommand(downloader: DownloaderService, defaultPrefix: string = "."): Command {
  return {
    name: "tt",
    aliases: ["tiktok", "vt"],
    category: "downloader",
    description: "Unduh video TikTok HD tanpa watermark, foto slideshow, atau audio MP3.",
    usage: "tt [audio] <link tiktok>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, args, rawArgs) {
      const firstToken = (args[0] ?? "").toLowerCase();
      const wantAudio = firstToken === "audio" || firstToken === "mp3";
      const urls = extractTargetUrls(ctx, rawArgs);

      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply(
          [
            "🎵 *TikTok Downloader Tanpa Watermark*",
            `• Video HD / Foto Slideshow: \`${defaultPrefix}tt https://vt.tiktok.com/...\``,
            `• Ambil Audio / Sound MP3: \`${defaultPrefix}tt audio https://vt.tiktok.com/...\``,
            "_Bisa juga dengan me-reply pesan yang berisi link TikTok._",
          ].join("\n"),
        );
        return;
      }

      for (const url of urls) {
        if (!isAllowedPlatformUrl(url, "tiktok")) {
          markInvalidInput();
          await ctx.reply(`⚠️ Bukan link resmi TikTok: ${url}`);
          continue;
        }
        await runAndDeliverDownload({
          ctx,
          downloader,
          platform: "tiktok",
          url,
          quality: wantAudio ? "audio" : undefined,
        });
      }
    },
  };
}
