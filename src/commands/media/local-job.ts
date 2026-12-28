import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  DEFAULT_MAX_INBOUND_MEDIA_BYTES as limit, type BotContext,
  type InboundMediaDescriptor, type OutboundMediaPayload,
} from "../../core/types.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { tempPath } from "../../services/active-temp.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { DeliveryError } from "../../core/delivery.js";
import { markCommandFailure } from "../../services/health/command-perf.js";
import { formatQueueWait, MediaQueueFullError } from "../../services/media-job-queue.js";
import type { StickerService } from "../../services/media/sticker-service.js";

export type LocalMedia = Pick<StickerService, "queueLocalMedia" | "defaultPackMeta">;

export function mediaKind(media: InboundMediaDescriptor) {
  if (media.kind !== "document") return media.kind;
  if (/^image\//i.test(media.mimetype)) return "image";
  if (/^video\//i.test(media.mimetype)) return "video";
  return null;
}

export async function withInput<T>(ctx: BotContext, media: InboundMediaDescriptor,
  process: (input: string) => Promise<T>): Promise<T> {
  if (!ctx.downloadMedia || (media.fileLengthBytes ?? 0) > limit) {
    throw new LocalMediaError(`Media tidak dapat diunduh. Batas ${limit / 1024 / 1024} MB.`);
  }
  const file = await ctx.downloadMedia(media, limit).catch(() => undefined);
  if (!file) throw new LocalMediaError("Unduhan gagal. Pastikan media masih tersedia dan maksimal 35 MB.");
  try {
    return await process(file.filePath);
  } finally {
    file.cleanup();
  }
}

// Callers with a draft can discard it only after a successful submission.
export async function runLocalJob(
  ctx: BotContext, service: LocalMedia, lane: Parameters<LocalMedia["queueLocalMedia"]>[0],
  process: (output: (ext: string) => string) => Promise<OutboundMediaPayload | string>,
): Promise<boolean> {
  const files: string[] = [];
  let sending = false;
  try {
    // Admit before downloading. Waiting jobs need neither disk space nor a socket.
    const result = await service.queueLocalMedia(lane, root => process(ext => {
      const file = tempPath(root, `local_${randomUUID()}.${ext}`);
      files.push(file);
      return file;
    }), (ahead, id) => ctx.reply(formatQueueWait(ahead, id)));
    sending = true;
    if (typeof result === "string") {
      await ctx.reply(result, { linkPreview: false });
    } else if (!await ctx.sendMedia(result, { requireAck: true })) {
      throw new LocalMediaError("Pengiriman belum dikonfirmasi WhatsApp. Periksa chat sebelum mencoba lagi.");
    }
    return true;
  } catch (error) {
    if (error instanceof JobCancelledError) throw error;
    markCommandFailure(error);
    const message = error instanceof MediaQueueFullError || error instanceof LocalMediaError || error instanceof DeliveryError
      ? error.message : sending ? "Hasil gagal dikirim ke WhatsApp." : "Gagal memproses media. Periksa format dan isi berkas.";
    await ctx.reply(message);
    return false;
  } finally {
    await Promise.all(files.map(file => rm(file, { force: true })));
  }
}
