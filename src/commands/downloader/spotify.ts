import { safeErrorText } from "../../utils/logger.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { deliverFiles, extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createSpotifyCommand(
  downloader: DownloaderService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "spotify",
    aliases: ["sp"],
    category: "downloader",
    description: "Unduh lagu MP3 dari tautan Spotify atau berdasarkan pencarian judul lagu.",
    usage: "spotify <link track spotify | judul lagu>",
    permission: "whitelist",
    cooldownMs: 3_500,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) => isAllowedPlatformUrl(u, "spotify"));
      if (urls.length > 0) {
        for (const url of urls) {
          await runAndDeliverDownload({ ctx, downloader, platform: "spotify", url });
        }
        return;
      }

      const query = rawArgs.trim() || ctx.quoted?.text?.trim() || "";
      if (!query) {
        markInvalidInput();
        await ctx.reply(
          `🎵 *Spotify Downloader*\nKirim link track Spotify atau judul lagu:\n• \`${defaultPrefix}spotify https://open.spotify.com/track/...\`\n• \`${defaultPrefix}spotify Tulus Monokrom\``,
        );
        return;
      }

      void ctx.react("⏳").catch(() => {});
      const outcome = await downloader.playSong({ userId: ctx.senderId, query });
      try {
        if (outcome.files.length === 0) {
          markCommandFailure(outcome.errors[0]);
          void ctx.react("❌").catch(() => {});
          await ctx.reply(`❌ *Spotify/Play:* ${safeErrorText(outcome.errors[0] ?? "Lagu tidak ditemukan.")}`);
          return;
        }
        if (!await deliverFiles(ctx, downloader, "yt", [outcome.files[0]!], outcome.errors)) return;
        await ctx.react("🎵").catch(() => {});
      } finally {
        await outcome.cleanup();
      }
    },
  };
}
