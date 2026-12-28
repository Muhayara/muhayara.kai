import { ranked, measuredYtDlp } from "../provider-metrics.js";
import { ProviderHealth } from "../provider-health.js";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { DownloadedMediaFile } from "../types.js";
import { FileTooLargeError, streamHttpDownload } from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles } from "../ytdlp-runner.js";

const FXTWITTER_API = "https://api.fxtwitter.com";
const VXTWITTER_API = "https://api.vxtwitter.com";
const FX_HEADERS = { "User-Agent": "MuhayaraKaiBot/1.0" };

const FxVariantSchema = z.object({
  bitrate: z.number().optional(),
  url: z.string().url().optional(),
});

const FxMediaItemSchema = z.object({
  type: z.string().optional(),
  url: z.string().url().optional(),
  variants: z.array(FxVariantSchema).optional(),
});

const FxTweetObjectSchema = z.object({
  media: z
    .object({
      all: z.array(FxMediaItemSchema).optional(),
      photos: z.array(z.object({ url: z.string().url().optional() })).optional(),
    })
    .optional(),
});

const FxApiResponseSchema = z.object({
  tweet: FxTweetObjectSchema.optional(),
});
const VxMediaItemSchema = z.object({ url: z.string().url(), type: z.string().optional() });
const VxApiResponseSchema = z.object({ media_extended: z.array(z.unknown()).optional() });

export interface ExtractedXMedia {
  readonly url: string;
  readonly ext: ".mp4" | ".jpg";
  readonly kind: "video" | "image";
  readonly isGif: boolean;
}

export function extractFxTwitterMedia(rawTweet: unknown): ExtractedXMedia[] {
  const parsed = FxTweetObjectSchema.safeParse(rawTweet);
  if (!parsed.success) return [];

  const media = parsed.data.media;
  const results: ExtractedXMedia[] = [];

  for (const item of media?.all ?? []) {
    const type = item.type ?? "";
    if (type === "photo" && item.url) {
      results.push({ url: item.url, ext: ".jpg", kind: "image", isGif: false });
    } else if (type === "animated_gif" && item.url) {
      results.push({ url: item.url, ext: ".mp4", kind: "video", isGif: true });
    } else if (type === "video") {
      const variants = (item.variants ?? []).filter(
        (v): v is { bitrate?: number; url: string } => typeof v.url === "string",
      );
      const withBitrate = variants.filter((v) => typeof v.bitrate === "number");
      let chosenUrl: string | undefined;
      if (withBitrate.length > 0) {
        withBitrate.sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0));
        chosenUrl = withBitrate[0]?.url;
      } else {
        chosenUrl = item.url ?? variants.at(-1)?.url;
      }
      if (chosenUrl) {
        results.push({ url: chosenUrl, ext: ".mp4", kind: "video", isGif: false });
      }
    }
  }

  if (results.length === 0) {
    for (const p of media?.photos ?? []) {
      if (p.url) {
        results.push({ url: p.url, ext: ".jpg", kind: "image", isGif: false });
      }
    }
  }

  return results;
}

export async function downloadTwitterMedia(params: {
  readonly health?: ProviderHealth;
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly logger?: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[] }> {
  const match = /\/status\/(\d+)/.exec(params.url);
  if (!match?.[1]) {
    return { files: [], errors: ["Format URL Twitter/X tidak dikenali (pastikan ada /status/<id>)."] };
  }
  const tweetId = match[1];
  const health = params.health ?? new ProviderHealth();
  const errors: string[] = [];

  for (const route of ranked(["fx", "vx"], id => id)) {
    if (route === "fx") {
      try {
        const json = await health.json("fx", 3000, signal => fetch(`${FXTWITTER_API}/status/${tweetId}`, {
          headers: FX_HEADERS, signal, redirect: "error",
        }));
        const parsed = FxApiResponseSchema.safeParse(json);
        const tweet = parsed.success ? parsed.data.tweet : undefined;
        if (tweet) {
          const items = extractFxTwitterMedia(tweet);
          const files: DownloadedMediaFile[] = [];
          for (const [idx, item] of items.slice(0, 12).entries()) {
            const dest = path.join(params.jobDir, `x_${tweetId}_${idx + 1}${item.ext}`);
            try {
              const ok = await streamHttpDownload({
                url: item.url,
                destPath: dest,
                maxBytes: params.maxBytes,
                headers: FX_HEADERS,
              });
              if (ok) {
                files.push({ filePath: dest, kind: item.kind, isGif: item.isGif });
              }
            } catch (err) {
              if (err instanceof FileTooLargeError) {
                errors.push(`Media #${idx + 1} melebihi batas ukuran (${err.message}).`);
              } else {
                params.logger?.warn({ err: String(err), tweetId }, "Gagal unduh media X");
              }
            }
          }

          if (files.length > 0) {
            return { files, errors };
          }
        }
      } catch (err) {
        params.logger?.warn({ err: String(err), tweetId }, "FixTweet API gagal");
      }
    } else {
      try {
        const json = await health.json("vx", 3500, signal => fetch(`${VXTWITTER_API}/Twitter/status/${tweetId}`, {
          headers: FX_HEADERS, signal, redirect: "error",
        }));
        const vxJson = VxApiResponseSchema.safeParse(json);
        const extList = vxJson.success ? (vxJson.data.media_extended ?? []) : [];
        const vxFiles: DownloadedMediaFile[] = [];
        for (const [idx, rawItem] of extList.slice(0, 12).entries()) {
          const item = VxMediaItemSchema.safeParse(rawItem);
          if (!item.success) continue;
          const m = item.data;
          if (!/^https?:\/\//i.test(m.url)) continue;
          const mType = (m.type ?? "").toLowerCase();
          const isVid = mType === "video" || mType === "gif";
          const dest = path.join(params.jobDir, `x_vx_${tweetId}_${idx + 1}${isVid ? ".mp4" : ".jpg"}`);
          const ok = await streamHttpDownload({
            url: m.url,
            destPath: dest,
            maxBytes: params.maxBytes,
            headers: FX_HEADERS,
          }).catch(() => false);
          if (ok) {
            vxFiles.push({ filePath: dest, kind: isVid ? "video" : "image", isGif: mType === "gif" });
          }
        }
        if (vxFiles.length > 0) {
          return { files: vxFiles, errors };
        }
      } catch {
        // Coba jalur berikutnya
      }
    }
  }

  // Fallback ke yt-dlp bila tersedia
  if (hasSystemBinary("yt-dlp")) {
    try {
      const outTpl = path.join(params.jobDir, `x_${tweetId}_%(autonumber)s.%(ext)s`);
      await measuredYtDlp("yt-dlp",
        [
          "--no-playlist",
          "--max-filesize",
          String(params.maxBytes),
          "-S",
          "vcodec:h264,acodec:aac,ext:mp4:m4a",
          "--merge-output-format",
          "mp4",
          "-o",
          outTpl,
          "--",
          params.url,
        ],
        90_000,
      );
      const rawFiles = listDownloadedFiles(params.jobDir);
      if (rawFiles.length > 0) {
        return {
          files: rawFiles.map((fp) => ({
            filePath: fp,
            kind: /\.(mp4|mkv|webm|mov)$/i.test(fp) ? "video" : "image",
          })),
          errors,
        };
      }
    } catch {
      // Ignore fallback error
    }
  }

  if (errors.length === 0) {
    errors.push("Gagal mengambil media dari Twitter/X (mungkin tweet dihapus atau akun terkunci).");
  }
  return { files: [], errors };
}
