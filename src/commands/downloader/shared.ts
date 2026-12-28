import { safeErrorText } from "../../utils/logger.js";
import { DeliveryError } from "../../core/delivery.js";
import { providerDelivered } from "../../services/downloader/provider-metrics.js";
import { CommandJobs, JobCancelledError, replyGuard } from "../../services/command-jobs.js";
import { draftKey } from "../../core/draft-key.js";
import { markCommandFailure } from "../../services/health/command-perf.js";
import fs from "node:fs";
import path from "node:path";
import type { BotContext } from "../../core/types.js";
import type { DownloaderService } from "../../services/downloader/downloader-service.js";
import {
  PLATFORM_LABELS,
  type AlbumPlan,
  type AlbumSource,
  type DownloadedMediaFile,
  type DownloadPlatform,
} from "../../services/downloader/types.js";
import { formatQueueWait, MEDIA_QUEUE_FULL_MESSAGE, MediaQueueFullError } from "../../services/media-job-queue.js";
import { extractUrlsFromText } from "../../services/downloader/url-guard.js";

export const DIRECT_DOCUMENT_THRESHOLD_BYTES = 100 * 1024 * 1024;
const INLINE_FALLBACK_RETRY_THRESHOLD_BYTES = 50 * 1024 * 1024;

export function extractTargetUrls(ctx: BotContext, rawArgs: string): string[] {
  const fromArgs = extractUrlsFromText(rawArgs);
  if (fromArgs.length > 0) return fromArgs;
  if (ctx.quoted?.text) {
    return extractUrlsFromText(ctx.quoted.text);
  }
  return [];
}

function inferMimeType(filePath: string, kind: "image" | "video" | "audio"): string {
  const lower = filePath.toLowerCase();
  if (kind === "audio") {
    if (lower.endsWith(".m4a")) return "audio/mp4";
    if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg; codecs=opus";
    return "audio/mpeg";
  }
  if (kind === "video") {
    return "video/mp4";
  }
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  return "image/jpeg";
}

function resolveFileSizeBytes(file: DownloadedMediaFile): number {
  if (typeof file.sizeBytes === "number" && file.sizeBytes >= 0) {
    return file.sizeBytes;
  }
  try {
    return fs.existsSync(file.filePath) ? fs.statSync(file.filePath).size : 0;
  } catch {
    return 0;
  }
}

export async function sendSingleDownloadedFile(ctx: BotContext, file: DownloadedMediaFile) {
  const mimetype = file.documentMime ?? inferMimeType(file.filePath, file.kind);
  const fileName = file.fileName ?? path.basename(file.filePath);
  const filePath = file.filePath;
  const sizeBytes = resolveFileSizeBytes(file);
  const options = { requireAck: true };
  const document = () => ctx.sendMedia({ kind: "document", filePath, fileName, mimetype }, options);
  if (file.documentMime) return document();
  if (file.kind === "image") return ctx.sendMedia({ kind: "image", filePath, mimetype }, options);
  if (sizeBytes > DIRECT_DOCUMENT_THRESHOLD_BYTES) return document();

  try {
    return file.kind === "audio"
      ? await ctx.sendMedia({ kind: "audio", filePath, mimetype, fileName, ptt: false }, options)
      : await ctx.sendMedia({ kind: "video", filePath, mimetype, gifPlayback: Boolean(file.isGif) }, options);
  } catch (err) {
    // Only a definite rejection permits a second submission as a document.
    if (err instanceof DeliveryError && err.status === "rejected" && sizeBytes > INLINE_FALLBACK_RETRY_THRESHOLD_BYTES)
      return document();
    throw err;
  }
}

export async function deliverFiles(
  ctx: BotContext,
  downloader: DownloaderService,
  platform: DownloadPlatform,
  files: readonly DownloadedMediaFile[],
  errors: readonly string[] = [],
  album?: AlbumPlan,
  sources?: readonly AlbumSource[],
): Promise<boolean> {
  const requested = album?.requested ?? files.length;
  const skipped = album?.skipped ?? 0;
  const positions = files.map((file, i) => file.sourceIndex ?? i + 1);
  const present = new Set(positions);
  const missing = Array.from({ length: requested }, (_, i) => i + 1).filter(i => !present.has(i));
  const partial = !!(missing.length || errors.length || skipped || album?.incompleteExtra);
  let confirmed = 0;
  let failure = "";
  let definiteFailure = false;
  try {
    for (const file of files) {
      try {
        CommandJobs.progress("kirim", confirmed, requested + skipped);
        if (!await sendSingleDownloadedFile(ctx, file)) {
          failure = "Belum dikonfirmasi WhatsApp";
          break;
        }
        confirmed++;
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        if (err instanceof DeliveryError) {
          definiteFailure = err.status === "rejected";
          failure = err.status === "rejected" ? "Ditolak WhatsApp" : "Belum dikonfirmasi WhatsApp";
        } else if (err instanceof MediaQueueFullError) {
          definiteFailure = true;
          failure = "Antrean penuh";
        }
        else if (requested > 1) failure = "Pengiriman belum dikonfirmasi";
        else throw err;
        break;
      }
    }
  } finally {
    providerDelivered(files[0], confirmed === requested + skipped && !partial, confirmed);
    downloader.recordDelivery(ctx.senderId, platform, confirmed, requested + skipped, partial);
  }
  if (confirmed === requested && !partial && !failure) return true;

  markCommandFailure(failure === "Antrean penuh" ? new MediaQueueFullError()
    : failure ? new DeliveryError(definiteFailure ? "rejected" : "unconfirmed") : undefined);
  void ctx.react("❌").catch(() => {});
  const lines = [`WhatsApp mengonfirmasi ${confirmed} dari ${requested + skipped} media.`];
  if (missing.length) lines.push("Gagal diunduh atau diproses • nomor " + missing.join(", "));
  if (skipped) lines.push(`${skipped} item terakhir dilewati karena batas slideshow.`);
  if (failure) {
    lines.push(`${failure} • nomor ${positions[confirmed]}`);
    const rest = positions.slice(confirmed + 1);
    if (rest.length) lines.push("Belum dikirim • nomor " + rest.join(", "));
  }
  if (errors.length) lines.push(errors.map(safeErrorText).join(" | "));
  if (album && sources) {
    const retryable = definiteFailure ? [...missing, positions[confirmed]!] : missing;
    const eligible = !skipped && !album.incompleteExtra && confirmed + retryable.length === requested;
    const ticket = downloader.retries.offer(draftKey(ctx), platform, requested + skipped, confirmed, eligible, retryable, sources);
    if (ticket) {
      lines.push(`Ulangi nomor ${ticket.indices.join(", ")} • ketik \`${downloader.prefix}ulang ${ticket.id}\` (5 menit, sekali per item).`);
    }
  }
  lines.push("Statistik belum bertambah.");
  await ctx.reply(lines.join("\n"), { linkPreview: false });
  return false;
}

export async function runAndDeliverDownload(params: {
  readonly ctx: BotContext;
  readonly downloader: DownloaderService;
  readonly platform: DownloadPlatform;
  readonly url: string;
  readonly quality?: string;
  readonly notifyQueue?: boolean;
  readonly youtubePrefix?: string;
  readonly youtubeCurrent?: () => boolean;
}): Promise<false | void> {
  const { ctx, downloader, platform, url, quality } = params;
  const label = PLATFORM_LABELS[platform];

  if (params.youtubeCurrent && !params.youtubeCurrent()) {
    markCommandFailure(new JobCancelledError());
    return false;
  }
  if (downloader.isQueueFull) {
    markCommandFailure(new MediaQueueFullError());
    await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
    return false;
  }

  void ctx.react("⏳").catch(() => {});

  const outcome = await downloader.download({
    userId: ctx.senderId,
    platform,
    url,
    quality,
    ...(params.notifyQueue ? { onQueued: (jobsAhead, id) => ctx.reply(formatQueueWait(jobsAhead, id)) } : {}),
  });

  try {
    if (params.youtubeCurrent && !params.youtubeCurrent()) {
      markCommandFailure(new JobCancelledError());
      return false;
    }
    if (outcome.queueFull) {
      markCommandFailure(new MediaQueueFullError());
      await ctx.reply(MEDIA_QUEUE_FULL_MESSAGE);
      return false;
    }
    if (outcome.youtubeAlternative) {
      const { file, height } = outcome.youtubeAlternative;
      const key = draftKey(ctx);
      const prefix = params.youtubePrefix ?? ".";
      const current = params.youtubeCurrent;
      if (!current?.()) return false;
      if (!downloader.canOfferYoutubeVideo(file)) {
        markCommandFailure();
        await ctx.reply(`1080p belum tersedia. Video ${height}p melebihi batas penyimpanan sementara.`);
        return false;
      }
      const menuId = await replyGuard.run(current, () => ctx.reply([
        `1080p belum tersedia. Video *${height}p* dengan audio sudah siap.`,
        `Ketik \`${prefix}yt 1\` untuk mengirim ${height}p atau \`${prefix}yt 0\` untuk membatalkan.`,
        "Pilihan berlaku 10 menit di chat ini.",
      ].join("\n")));
      if (menuId && current()) downloader.offerYoutubeVideo(key, url, file, height, menuId);
      return false;
    }
    if (outcome.files.length === 0 && !outcome.album) {
      markCommandFailure(outcome.errors[0]);
      void ctx.react("❌").catch(() => {});
      const errDetail = outcome.errors[0] ?? `Gagal mengunduh media dari ${label}.`;
      await ctx.reply(`❌ *${label}:* ${safeErrorText(errDetail)}`);
      return;
    }

    if (!await deliverFiles(ctx, downloader, platform, outcome.files, outcome.errors, outcome.album, outcome.sources)) return false;
    await ctx.react("✅").catch(() => {});
  } finally {
    await outcome.cleanup();
  }
}
