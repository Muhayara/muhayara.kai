import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type Command, type DownloadedInboundMedia } from "../../core/types.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { markInvalidInput, markCommandFailure } from "../../services/health/command-perf.js";
import { formatQueueWait, MEDIA_QUEUE_FULL_MESSAGE, MediaQueueFullError } from "../../services/media-job-queue.js";
import type { StickerService } from "../../services/media/sticker-service.js";

export function createMediaInfoCommand(
  service: Pick<StickerService, "inspectMedia" | "isLightQueueFull">,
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
      if (!media || !(media.kind === "video" || media.kind === "audio" ||
        (media.kind === "document" && /^(video|audio)\//i.test(media.mimetype)))) {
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
      if (service.isLightQueueFull) {
        markCommandFailure(new MediaQueueFullError());
        await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
        return;
      }

      let file: DownloadedInboundMedia | undefined;
      let report: string;
      try {
        file = await ctx.downloadMedia(media, limit);
        report = await service.inspectMedia(file.filePath, (ahead, id) => ctx.reply(formatQueueWait(ahead, id)));
      } catch (error) {
        if (error instanceof JobCancelledError) throw error;
        markCommandFailure(error);
        if (error instanceof MediaQueueFullError) report = MEDIA_QUEUE_FULL_MESSAGE;
        else if (!file) report = `Media gagal diunduh. Pastikan file masih tersedia dan maksimal ${limit / 1024 / 1024} MB.`;
        else report = "Media tidak dapat dibaca. File mungkin rusak atau formatnya belum didukung.";
      } finally {
        file?.cleanup();
      }
      await ctx.reply(report);
    },
  };
}
