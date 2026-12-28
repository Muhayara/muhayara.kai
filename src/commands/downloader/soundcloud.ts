import { markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import { isAllowedPlatformUrl } from "../../services/downloader/url-guard.js";
import { extractTargetUrls, runAndDeliverDownload } from "./shared.js";

export function createSoundCloudCommand(downloader: DownloaderService): Command {
  return {
    name: "soundcloud",
    aliases: ["sc"],
    category: "downloader",
    description: "Unduh musik audio MP3 dari tautan SoundCloud.",
    usage: "soundcloud <link soundcloud>",
    permission: "whitelist",
    cooldownMs: 3_000,
    async run(ctx, _args, rawArgs) {
      const urls = extractTargetUrls(ctx, rawArgs).filter((u) =>
        isAllowedPlatformUrl(u, "soundcloud"),
      );
      if (urls.length === 0) {
        markInvalidInput();
        await ctx.reply("Kirim atau reply link trek SoundCloud.\nContoh: `.sc https://soundcloud.com/...`");
        return;
      }
      for (const url of urls) {
        await runAndDeliverDownload({ ctx, downloader, platform: "soundcloud", url });
      }
    },
  };
}
