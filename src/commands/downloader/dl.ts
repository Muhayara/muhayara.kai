import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { detectPlatformFromUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createDlCommand(downloader: DownloaderService): Command {
  return {
    name: "dl",
    aliases: ["download"],
    category: "downloader",
    description:
      "Unduh otomatis media dari 11 platform (TikTok, IG, YouTube, X, Reddit, FB, Threads, Pinterest, CapCut, Spotify, SoundCloud).",
    usage: "dl <link>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs);
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply(
          [
            "*Auto Multi-Platform Downloader (11 Platform)*",
            "Kirim `.dl <link>` atau reply pesan berisi link dari:",
            "• TikTok, Instagram, YouTube, X/Twitter, Reddit",
            "• Facebook, Threads, Pinterest, CapCut, Spotify, SoundCloud",
          ].join("\n"),
        );
        return;
      }

      for (const url of urls) {
        const platform = detectPlatformFromUrl(url);
        if (!platform) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Domain belum didukung: ${url}\nPlatform didukung: TikTok, IG, YouTube, X, Reddit, FB, Threads, Pinterest, CapCut, Spotify, SoundCloud.`,
          );
          continue;
        }
        const accepted = await runAndDeliverDownload({
          ctx,
          downloader,
          platform,
          url,
          quality: platform === "yt" ? "720" : undefined,
          notifyQueue: true,
        });
        if (accepted === false) return;
      }
    },
  };
}
