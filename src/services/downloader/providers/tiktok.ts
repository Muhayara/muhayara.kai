import { workspace } from "../temp-budget.js";
import { measuredYtDlp } from "../provider-metrics.js";
import { ProviderHealth } from "../provider-health.js";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { JereXdKeyPool } from "../jerexd-client.js";
import { probeMediaFile } from "../media-normalizer.js";
import type { AlbumPlan, AlbumSource, DownloadedMediaFile } from "../types.js";
import {
  assertSafePublicUrl,
  DEFAULT_HTTP_HEADERS,
  FileTooLargeError,
  streamHttpDownload,
} from "../url-guard.js";
import { listDownloadedFiles } from "../ytdlp-runner.js";

const TIKWM_API_URL = "https://www.tikwm.com/api/";
const MAX_SLIDESHOW_IMAGES = 15;
const TIKWM_API_TIMEOUT_MS = 3_500;
const JEREXD_API_BUDGET_MS = 7_000;
const CDN_TIMEOUT_MS = 15_000;
const CDN_BATCH_BUDGET_MS = 35_000;
const LONG_VIDEO_SECONDS = 120;
const EARLY_H264_MIN_DIMENSION = 540;

const TikWmDataSchema = z.object({
  id: z.string().optional(),
  title: z.string().optional(),
  hdplay: z.string().optional(),
  play: z.string().optional(),
  music: z.string().optional(),
  images: z.array(z.string().catch("")).optional(),
  duration: z.number().positive().optional().catch(undefined),
});

const TikWmResponseSchema = z.object({
  code: z.number(),
  msg: z.string().optional(),
  data: TikWmDataSchema.optional(),
});

export interface TikTokExtractedCandidate {
  readonly sourceIndex?: number;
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
  readonly requestedCount?: number;
  readonly truncatedCount: number;
  readonly durationSeconds?: number;
  readonly standardVideoUrl?: string;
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
    const selected = d.images.slice(0, MAX_SLIDESHOW_IMAGES);
    return {
      title,
      items: selected.flatMap((raw, i) => {
        const url = normalizeTikWmMediaUrl(raw);
        return url ? [{ url, kind: "image" as const, ext: ".jpg" as const, sourceIndex: i + 1 }] : [];
      }),
      requestedCount: selected.length,
      truncatedCount: d.images.length - selected.length,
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
      durationSeconds: d.duration,
      standardVideoUrl: d.play ? normalizeTikWmMediaUrl(d.play) ?? undefined : undefined,
    };
  }

  return { title, items: [], truncatedCount: 0 };
}

async function fetchTikWmMedia(health: ProviderHealth, url: string, mode: "auto" | "audio"): Promise<ReturnType<typeof extractTikWmMediaItems>> {
  health.check("tikwm");
  await assertSafePublicUrl(TIKWM_API_URL);
  const body = new URLSearchParams({ url, hd: "1" });

  const json = await health.json("tikwm", TIKWM_API_TIMEOUT_MS, signal => fetch(TIKWM_API_URL, {
    method: "POST",
    headers: {
      ...DEFAULT_HTTP_HEADERS,
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Accept: "application/json",
    },
    body: body.toString(),
    redirect: "manual",
    signal,
  }));
  return extractTikWmMediaItems(json, mode);
}

async function downloadTikWmMedia(params: {
  readonly media: ReturnType<typeof extractTikWmMediaItems>;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly logger: Logger;
}): Promise<{ files: DownloadedMediaFile[] }> {
  const { media } = params;
  const files: DownloadedMediaFile[] = [];
  const transferBudget = AbortSignal.timeout(CDN_BATCH_BUDGET_MS);

  const candidates = [...media.items];
  const standardUrl = media.standardVideoUrl;
  if (candidates[0]?.kind === "video" && standardUrl && standardUrl !== candidates[0].url) {
    candidates.push({ ...candidates[0], url: standardUrl });
  }

  let tooLarge: FileTooLargeError | undefined;
  for (const [index, candidate] of candidates.entries()) {
    if (transferBudget.aborted) break;
    const destPath = path.join(
      params.jobDir,
      `tt_${String(index + 1).padStart(2, "0")}${candidate.ext}`,
    );

    try {
      const ok = await streamHttpDownload({
        url: candidate.url,
        destPath,
        maxBytes: params.maxBytes,
        timeoutMs: CDN_TIMEOUT_MS,
        signal: transferBudget,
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
          ...(candidate.kind === "image" ? { sourceIndex: candidate.sourceIndex ?? index + 1 } : {}),
          sizeBytes: st.size,
          title: media.title,
        });
        if (candidate.kind === "video") break;
      }
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        tooLarge = err;
        continue;
      }
      params.logger.debug(
        { err: String(err), idx: index },
        "Gagal mengunduh salah satu item TikWM, lanjut mencoba fallback bila kosong",
      );
    }
  }

  if (!files.length && tooLarge) throw tooLarge;
  return { files };
}

async function fallbackYtDlpTikTok(params: {
  readonly url: string;
  readonly mode: "auto" | "audio";
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly cookiePath?: string;
  readonly minCompatibleDimension?: number;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[]; album?: AlbumPlan }> {
  const maxMb = Math.max(5, Math.floor(params.maxBytes / (1024 * 1024)));
  fs.mkdirSync(params.jobDir, { recursive: true });
  const outTemplate = path.join(params.jobDir, "tt_ytdlp_%(autonumber)02d.%(ext)s");
  const args: string[] = [
    "--ignore-config",
    "--no-playlist",
    "--socket-timeout", "8",
    "--retries", "1",
    "--extractor-retries", "0",
    "--fragment-retries", "1",
    "--max-filesize",
    `${maxMb}M`,
    "-o",
    outTemplate,
  ];

  if (params.cookiePath) {
    args.push("--cookies", params.cookiePath);
  }

  if (params.minCompatibleDimension !== undefined) {
    const compatible = `[ext=mp4][vcodec~='^(avc1|h264)'][width>=${params.minCompatibleDimension}][height>=${params.minCompatibleDimension}]`;
    args.push("-f", `b${compatible}/bv${compatible}+ba[ext=m4a]`, "--merge-output-format", "mp4");
  } else if (params.mode === "audio") {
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

  const compatibleOnly = params.minCompatibleDimension !== undefined;
  const route = compatibleOnly ? "compatible" : params.cookiePath ? "cookies" : "yt-dlp";
  const res = await measuredYtDlp(route, args, compatibleOnly ? 15_000 : 120_000);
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

  const skipped = diskFiles.length - results.length;
  return {
    files: results,
    errors: res.code === 0 ? [] : ["yt-dlp belum menyelesaikan seluruh unduhan TikTok."],
    album: skipped || results.length > 1 ? { requested: results.length, skipped } : undefined,
  };
}

async function downloadCompatibleTikTokVideo(params: {
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly logger: Logger;
  readonly duration: number;
  readonly minDimension: number;
  readonly requireAudio: boolean;
  readonly title?: string;
}): Promise<DownloadedMediaFile | undefined> {
  try {
    const { files: alternatives, errors } = await fallbackYtDlpTikTok({
      url: params.url,
      mode: "auto",
      jobDir: path.join(params.jobDir, "yt-compatible"),
      maxBytes: params.maxBytes,
      minCompatibleDimension: params.minDimension,
    });
    const alternative = alternatives[0];
    if (!errors.length && alternatives.length === 1 && alternative?.kind === "video") {
      const result = await probeMediaFile(alternative.filePath);
      const compatibleVideo = result?.streams?.some((stream) =>
        stream.codec_name === "h264" && stream.pix_fmt === "yuv420p" &&
        Math.min(stream.width ?? 0, stream.height ?? 0) >= params.minDimension,
      );
      const durationMatches = Math.abs(Number(result?.format?.duration) - params.duration) <= Math.max(2, params.duration * 0.02);
      if (compatibleVideo && durationMatches && (!params.requireAudio || result?.streams?.some((stream) => stream.codec_type === "audio"))) {
        params.logger.debug("TikTok memakai format H.264 siap kirim");
        return { ...alternative, title: params.title };
      }
    }
  } catch {
    params.logger.debug("Format H.264 TikTok tidak tersedia dalam batas waktu");
  }
}

export async function downloadTikTokMedia(params: {
  readonly health?: ProviderHealth;
  readonly url: string;
  readonly quality?: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly jerexdPool?: JereXdKeyPool;
  readonly cookiesDir: string;
  readonly logger: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[]; album?: AlbumPlan; sources?: AlbumSource[] }> {
  const mode: "auto" | "audio" =
    params.quality?.toLowerCase() === "audio" || params.quality?.toLowerCase() === "mp3"
      ? "audio"
      : "auto";

  // HD and standard video URLs are alternatives for one item, never an album.
  function plan(source: { items: readonly TikTokExtractedCandidate[]; requestedCount?: number; truncatedCount: number },
    referer: AlbumSource["referer"]) {
    if (source.items[0]?.kind !== "image") return {};
    const album = { requested: source.requestedCount ?? source.items.length, skipped: source.truncatedCount };
    const job = workspace.getStore();
    if (job && album.requested + album.skipped > 1) job.album = true;
    const sources: AlbumSource[] = source.items.map((item, i) => ({
      kind: "image", url: item.url, referer, sourceIndex: item.sourceIndex ?? i + 1,
    }));
    return { album, sources };
  }
  let triedCompatibleVideo = false;

  async function prepareProviderFiles(files: DownloadedMediaFile[]): Promise<DownloadedMediaFile[]> {
    const original = files[0];
    if (triedCompatibleVideo || files.length !== 1 || original?.kind !== "video") return files;

    const probe = await probeMediaFile(original.filePath);
    const video = probe?.streams?.find((stream) => stream.codec_type === "video");
    const duration = Number(probe?.format?.duration);
    if (!video || video.codec_name === "h264" || !Number.isFinite(duration) || duration < LONG_VIDEO_SECONDS) return files;

    triedCompatibleVideo = true;
    const alternative = await downloadCompatibleTikTokVideo({
      ...params,
      duration,
      minDimension: Math.max(360, Math.floor(Math.min(video.width ?? 0, video.height ?? 0) * 0.75)),
      requireAudio: probe?.streams?.some((stream) => stream.codec_type === "audio") ?? false,
      title: original.title,
    });
    return alternative ? [alternative] : files;
  }

  try {
    const media = await fetchTikWmMedia(params.health ?? new ProviderHealth(), params.url, mode);
    if (media.durationSeconds !== undefined && media.durationSeconds >= LONG_VIDEO_SECONDS) {
      triedCompatibleVideo = true;
      const compatible = await downloadCompatibleTikTokVideo({
        ...params,
        duration: media.durationSeconds,
        minDimension: EARLY_H264_MIN_DIMENSION,
        requireAudio: true,
        title: media.title,
      });
      if (compatible) return { files: [compatible], errors: [] };
    }

    const selection = plan(media, "https://www.tikwm.com/");
    const primary = await downloadTikWmMedia({ ...params, media });
    if (primary.files.length > 0 || workspace.getStore()?.limited) {
      return { files: await prepareProviderFiles(primary.files), errors: [], ...selection };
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
      const jereRes = await params.jerexdPool.fetchTikTokMedia(params.url, mode, AbortSignal.timeout(JEREXD_API_BUDGET_MS));
      const selection = plan(jereRes, "https://www.tiktok.com/");
      const jereFiles: DownloadedMediaFile[] = [];
      const transferBudget = AbortSignal.timeout(CDN_BATCH_BUDGET_MS);

      for (const [index, item] of jereRes.items.entries()) {
        if (transferBudget.aborted) break;
        const destPath = path.join(
          params.jobDir,
          `tt_jerexd_${String(index + 1).padStart(2, "0")}${item.ext}`,
        );
        const ok = await streamHttpDownload({
          url: item.url,
          destPath,
          maxBytes: params.maxBytes,
          timeoutMs: CDN_TIMEOUT_MS,
          signal: transferBudget,
          headers: {
            ...DEFAULT_HTTP_HEADERS,
            Referer: "https://www.tiktok.com/",
          },
        }).catch((err: unknown) => {
          if (err instanceof FileTooLargeError && item.kind !== "image") throw err;
          return false;
        });
        if (ok && fs.existsSync(destPath)) {
          jereFiles.push({
            filePath: destPath,
            kind: item.kind,
            ...(item.kind === "image" ? { sourceIndex: item.sourceIndex ?? index + 1 } : {}),
            sizeBytes: fs.statSync(destPath).size,
          });
        }
      }

      if (jereFiles.length > 0 || workspace.getStore()?.limited) {
        return { files: await prepareProviderFiles(jereFiles), errors: [], ...selection };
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
      const fallback = await fallbackYtDlpTikTok({
        url: params.url,
        mode,
        jobDir: path.join(params.jobDir, useCookies ? "yt-cookies" : "yt-public"),
        maxBytes: params.maxBytes,
        cookiePath: useCookies ? cookiePath : undefined,
      });
      if (fallback.files.length > 0) return fallback;
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        const limitMb = Math.floor(params.maxBytes / (1024 * 1024));
        return { files: [], errors: [`Ukuran media TikTok (${err.message}) melebihi batas ${limitMb} MB.`] };
      }
      lastError = "Gagal mengunduh TikTok. Coba lagi atau periksa apakah tautannya publik.";
    }
  }
  return { files: [], errors: [lastError] };
}
