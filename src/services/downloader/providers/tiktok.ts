import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { JereXdKeyPool } from "../jerexd-client.js";
import type { DownloadedMediaFile } from "../types.js";
import {
  assertSafePublicUrl,
  DEFAULT_HTTP_HEADERS,
  FileTooLargeError,
  streamHttpDownload,
} from "../url-guard.js";
import { listDownloadedFiles, runYtDlp } from "../ytdlp-runner.js";

const TIKWM_API_URL = "https://www.tikwm.com/api/";
const MAX_SLIDESHOW_IMAGES = 15;

const TikWmDataSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  hdplay: z.string().optional(),
  play: z.string().optional(),
  music: z.string().optional(),
  images: z.array(z.string()).optional(),
});

const TikWmResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: TikWmDataSchema.optional(),
});

export interface TikTokExtractedCandidate {
  readonly url: string;
  readonly kind: "video" | "image" | "audio";
  readonly ext: ".mp4" | ".jpg" | ".mp3";
}

function normalizeTikWmMediaUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("https://") || trimmed.startsWith("http://")) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    return `https://www.tikwm.com${trimmed}`;
  }
  return null;
}

export function extractTikWmMediaItems(
  payload: unknown,
  mode: "auto" | "audio" = "auto",
): {
  readonly title: string;
  readonly items: TikTokExtractedCandidate[];
  readonly truncatedCount: number;
} {
  const parsed = TikWmResponseSchema.safeParse(payload);
  if (!parsed.success || parsed.data.code !== 0 || !parsed.data.data) {
    return { title: "TikTok", items: [], truncatedCount: 0 };
  }

  const d = parsed.data.data;
  const title = (d.title ?? "").trim() || "TikTok";

  if (mode === "audio") {
    const audioUrl = d.music ? normalizeTikWmMediaUrl(d.music) : null;
    return {
      title,
      items: audioUrl ? [{ url: audioUrl, kind: "audio", ext: ".mp3" }] : [],
      truncatedCount: 0,
    };
  }

  // Mode foto slideshow TikTok
  if (Array.isArray(d.images) && d.images.length > 0) {
    const validImages = d.images
      .map((u) => normalizeTikWmMediaUrl(u))
      .filter((u): u is string => Boolean(u));

    const sliced = validImages.slice(0, MAX_SLIDESHOW_IMAGES);
    const truncatedCount = Math.max(0, validImages.length - sliced.length);

    return {
      title,
      items: sliced.map((url) => ({ url, kind: "image" as const, ext: ".jpg" as const })),
      truncatedCount,
    };
  }

  // Mode video tanpa watermark (prioritaskan HD -> standar tanpa watermark)
  const videoUrl =
    (d.hdplay ? normalizeTikWmMediaUrl(d.hdplay) : null) ??
    (d.play ? normalizeTikWmMediaUrl(d.play) : null);

  if (videoUrl) {
    return {
      title,
      items: [{ url: videoUrl, kind: "video", ext: ".mp4" }],
      truncatedCount: 0,
    };
  }

  return { title, items: [], truncatedCount: 0 };
}

async function tryTikWmDownload(params: {
  readonly url: string;
  readonly mode: "auto" | "audio";
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly logger: Logger;
}): Promise<{ files: DownloadedMediaFile[]; notes: string[] }> {
  await assertSafePublicUrl(TIKWM_API_URL);

  const body = new URLSearchParams({
    url: params.url,
    hd: "1",
  });

  const resp = await fetch(TIKWM_API_URL, {
    method: "POST",
    headers: {
      ...DEFAULT_HTTP_HEADERS,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Accept: "application/json",
    },
    body: body.toString(),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  });

  if (!resp.ok) {
    throw new Error(`TikWM HTTP ${resp.status}`);
  }

  const rawJson = (await resp.json()) as unknown;
  const extracted = extractTikWmMediaItems(rawJson, params.mode);
  if (extracted.items.length === 0) {
    return { files: [], notes: [] };
  }

  const files: DownloadedMediaFile[] = [];
  const notes: string[] = [];

  if (extracted.truncatedCount > 0) {
    notes.push(`Slideshow dibatasi ${MAX_SLIDESHOW_IMAGES} foto pertama (${extracted.truncatedCount} foto sisanya dilewati).`);
  }

  for (const [index, candidate] of extracted.items.entries()) {
    const destPath = path.join(
      params.jobDir,
      `tt_${String(index + 1).padStart(2, "0")}${candidate.ext}`,
    );

    try {
      const ok = await streamHttpDownload({
        url: candidate.url,
        destPath,
        maxBytes: params.maxBytes,
        headers: {
          ...DEFAULT_HTTP_HEADERS,
          Referer: "https://www.tikwm.com/",
        },
      });
      if (ok && fs.existsSync(destPath)) {
        const st = fs.statSync(destPath);
        files.push({
          filePath: destPath,
          kind: candidate.kind,
          sizeBytes: st.size,
          title: extracted.title,
        });
      }
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        throw err;
      }
      params.logger.debug(
        { err: String(err), idx: index },
        "Gagal mengunduh salah satu item TikWM, lanjut mencoba fallback bila kosong",
      );
    }
  }

  return { files, notes };
}

async function fallbackYtDlpTikTok(params: {
  readonly url: string;
  readonly mode: "auto" | "audio";
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly cookiePath?: string;
}): Promise<DownloadedMediaFile[]> {
  const maxMb = Math.max(5, Math.floor(params.maxBytes / (1024 * 1024)));
  fs.mkdirSync(params.jobDir, { recursive: true });
  const outTemplate = path.join(params.jobDir, "tt_ytdlp_%(autonumber)02d.%(ext)s");
  const args: string[] = [
    "--ignore-config",
    "--no-playlist",
    "--proto",
    "http,https",
    "--max-filesize",
    `${maxMb}M`,
    "-o",
    outTemplate,
  ];

  if (params.cookiePath) {
    args.push("--cookies", params.cookiePath);
  }

  if (params.mode === "audio") {
    args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
  } else {
    args.push(
      "-S",
      "vcodec:h264,acodec:aac,ext:mp4:m4a",
      "-f",
      "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
      "--merge-output-format",
      "mp4",
    );
  }

  args.push("--", params.url);

  const res = await runYtDlp(args, 120_000);
  if (res.timedOut) {
    throw new Error("Unduhan TikTok melebihi batas waktu (timeout).");
  }

  const diskFiles = listDownloadedFiles(params.jobDir).filter((f) =>
    path.basename(f).startsWith("tt_ytdlp_"),
  );
  if (diskFiles.length === 0 && res.code !== 0) {
    const tail = res.stderr.trim().split(/\r?\n/).slice(-2).join(" ");
    throw new Error(tail || "yt-dlp gagal mengunduh konten TikTok.");
  }

  const results: DownloadedMediaFile[] = [];
  for (const filePath of diskFiles.slice(0, MAX_SLIDESHOW_IMAGES)) {
    const st = fs.statSync(filePath);
    if (st.size > params.maxBytes) {
      fs.rmSync(filePath, { force: true });
      throw new FileTooLargeError(`${(st.size / (1024 * 1024)).toFixed(1)} MB`);
    }
    const lower = filePath.toLowerCase();
    const kind: "video" | "audio" | "image" =
      lower.endsWith(".mp3") || lower.endsWith(".m4a") || lower.endsWith(".ogg")
        ? "audio"
        : lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png") || lower.endsWith(".webp")
          ? "image"
          : "video";

    results.push({
      filePath,
      kind,
      sizeBytes: st.size,
    });
  }

  return results;
}

export async function downloadTikTokMedia(params: {
  readonly url: string;
  readonly quality?: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly jerexdPool?: JereXdKeyPool;
  readonly cookiesDir: string;
  readonly logger: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[] }> {
  const mode: "auto" | "audio" =
    params.quality?.toLowerCase() === "audio" || params.quality?.toLowerCase() === "mp3"
      ? "audio"
      : "auto";

  // 1. Jalur utama: TikWM HD No-Watermark + Photo Slideshow
  try {
    const primary = await tryTikWmDownload({
      url: params.url,
      mode,
      jobDir: params.jobDir,
      maxBytes: params.maxBytes,
      logger: params.logger,
    });
    if (primary.files.length > 0) {
      return { files: primary.files, errors: primary.notes };
    }
  } catch (err) {
    if (err instanceof FileTooLargeError) {
      const limitMb = Math.floor(params.maxBytes / (1024 * 1024));
      return {
        files: [],
        errors: [`Ukuran media TikTok (${err.message}) melebihi batas ${limitMb} MB.`],
      };
    }
    params.logger.debug(
      { err: String(err) },
      "Provider utama TikTok gagal, mencoba JereXD / yt-dlp...",
    );
  }

  // 2. Jalur kedua: JereXD Dual-Key API Pool (No-Watermark Video, Slideshow, & Audio MP3)
  if (params.jerexdPool?.hasKeys) {
    try {
      const jereRes = await params.jerexdPool.fetchTikTokMedia(params.url, mode);
      const jereFiles: DownloadedMediaFile[] = [];
      const jereNotes: string[] = [];

      if (jereRes.truncatedCount > 0) {
        jereNotes.push(
          `Slideshow memiliki banyak foto; mengirim ${MAX_SLIDESHOW_IMAGES} foto pertama.`,
        );
      }

      for (const [index, item] of jereRes.items.entries()) {
        const destPath = path.join(
          params.jobDir,
          `tt_jerexd_${String(index + 1).padStart(2, "0")}${item.ext}`,
        );
        const ok = await streamHttpDownload({
          url: item.url,
          destPath,
          maxBytes: params.maxBytes,
          headers: {
            ...DEFAULT_HTTP_HEADERS,
            Referer: "https://www.tiktok.com/",
          },
        });
        if (ok && fs.existsSync(destPath)) {
          jereFiles.push({
            filePath: destPath,
            kind: item.kind,
            sizeBytes: fs.statSync(destPath).size,
          });
        }
      }

      if (jereFiles.length > 0) {
        return { files: jereFiles, errors: jereNotes };
      }
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        const limitMb = Math.floor(params.maxBytes / (1024 * 1024));
        return {
          files: [],
          errors: [`Ukuran media TikTok (${err.message}) melebihi batas ${limitMb} MB.`],
        };
      }
      params.logger.debug(
        { err: String(err) },
        "Provider JereXD TikTok gagal, beralih ke fallback yt-dlp...",
      );
    }
  }

  const cookiePath = path.resolve(params.cookiesDir, "tiktok_cookies.txt");
  const cookieAvailable = fs.existsSync(cookiePath) && fs.statSync(cookiePath).size > 0;
  let lastError = "Konten TikTok tidak ditemukan atau bersifat privat.";
  for (const useCookies of cookieAvailable ? [false, true] : [false]) {
    try {
      const files = await fallbackYtDlpTikTok({
        url: params.url,
        mode,
        jobDir: path.join(params.jobDir, useCookies ? "yt-cookies" : "yt-public"),
        maxBytes: params.maxBytes,
        cookiePath: useCookies ? cookiePath : undefined,
      });
      if (files.length > 0) return { files, errors: [] };
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        const limitMb = Math.floor(params.maxBytes / (1024 * 1024));
        return { files: [], errors: [`Ukuran media TikTok (${err.message}) melebihi batas ${limitMb} MB.`] };
      }
      lastError = `Gagal mengunduh TikTok: ${err instanceof Error ? err.message : String(err)}`;
    }
  }
  return { files: [], errors: [lastError] };
}
