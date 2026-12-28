import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type Command } from "../../core/types.js";
import { inspectable } from "../../services/media/input-kind.js";
import { inspectMediaFile } from "../../services/media/media-info.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { runLocalJob, withInput } from "./local-job.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import type { StickerService } from "../../services/media/sticker-service.js";

export function createMediaInfoCommand(
  service: Pick<StickerService, "queueLocalMedia">,
  prefix = ".",
): Command {
  return {
    name: "mediainfo",
    category: "media",
    description: "Cek resolusi, FPS, rasio, codec, bitrate, durasi, ukuran dan trek audio.",
    usage: "mediainfo (reply video atau audio)",
    permission: "whitelist",
    cooldownMs: 2500,
    async run(ctx) {
      const media = ctx.quoted?.media;
      if (!media || !inspectable(media)) {
        markInvalidInput();
        await ctx.reply(`Balas video, audio, atau voice note dengan \`${prefix}mediainfo\`.`);
        return;
      }
      if (!ctx.downloadMedia) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("Pengunduh media belum siap.");
        return;
      }
      const limit = DEFAULT_MAX_INBOUND_MEDIA_BYTES;
      if ((media.fileLengthBytes ?? 0) > limit) {
        markInvalidInput();
        await ctx.reply(`Ukuran media melebihi batas ${limit / 1024 / 1024} MB.`);
        return;
      }
      await runLocalJob(ctx, service, "light", () => withInput(ctx, media, async file => {
        try { return await inspectMediaFile(file); }
        catch { throw new LocalMediaError("Media tidak dapat dibaca. File mungkin rusak atau formatnya belum didukung."); }
      }));
    },
  };
}
