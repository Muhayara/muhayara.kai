import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { detectPlatformFromUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createDlCommand(downloader: DownloaderService): Command {
  return {
    name: "dl",
    aliases: ["download"],
    category: "downloader",
    description: "Unduh otomatis media tanpa watermark dari TikTok, Instagram, YouTube, X/Twitter, atau Reddit.",
    usage: "dl <link>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        await ctx.reply(
          "📥 *Auto Downloader*\nKirim perintah diikuti link (atau reply pesan berisi link):\n• `.dl https://vt.tiktok.com/...`\n• `.dl https://www.instagram.com/reel/...`\n• `.dl https://x.com/...`\n• `.dl https://youtu.be/...`\n• `.dl https://www.reddit.com/...`",
        );
        return;
      }

      for (const url of urls) {
        const platform = detectPlatformFromUrl(url);
        if (!platform) {
          await ctx.reply(
            `⚠️ Domain belum didukung: ${url}\nPlatform didukung: TikTok, Instagram, YouTube, X/Twitter, Reddit.`,
          );
          continue;
        }
        await runAndDeliverDownload({
          ctx,
          downloader,
          platform,
          url,
          quality: platform === "yt" ? "720" : undefined,
        });
      }
    },
  };
}
