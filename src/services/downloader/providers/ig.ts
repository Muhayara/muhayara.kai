import { workspace } from "../temp-budget.js";
import { JobCancelledError } from "../../command-jobs.js";
import { computeQueue } from "../../media/resources.js";
import { ranked, measuredYtDlp, beginProvider, supplementOnly } from "../provider-metrics.js";
import { ProviderHealth } from "../provider-health.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import { isMetaDashOnlyTrackUrl, type JereXdKeyPool } from "../jerexd-client.js";
import { LOCAL_MEDIA_INPUT_ARGS, probeMediaFile } from "../media-normalizer.js";
import type { AlbumPlan, AlbumSource, DownloadedMediaFile } from "../types.js";
import { DEFAULT_HTTP_HEADERS, FileTooLargeError, readProviderJson, streamHttpDownload } from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles } from "../ytdlp-runner.js";

const ANYCAST_CDN_HOST = "scontent.cdninstagram.com";
const IG_BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const IG_WEB_APP_ID = "936619743392459";

const RAPIDAPI_HOST_PRIMARY = "instagram-looter2.p.rapidapi.com";
const RAPIDAPI_HOST_FALLBACK = "instagram-downloader-download-instagram-stories-videos4.p.rapidapi.com";
const RAPIDAPI_HOST_TERTIARY = "instagram-post-reels-stories-downloader-api.p.rapidapi.com";

export type IgPostClassification = "image" | "image_with_audio" | "video_with_audio";

export interface ExtractedIgMedia {
  readonly url: string;
  readonly ext: ".mp4" | ".jpg";
  readonly kind: "video" | "image";
}

export interface ExtractedIgMusicTrack {
  readonly audioUrl: string;
  readonly startMs: number;
  readonly durationMs: number;
  readonly title?: string;
  readonly artist?: string;
}

const IgResourceSchema = z.object({ src: z.string().url().optional() });
const IgNodeSchema = z.object({
  is_video: z.boolean().optional(),
  media_type: z.number().optional(),
  video_url: z.string().url().optional(),
  display_url: z.string().url().optional(),
  display_resources: z.array(IgResourceSchema).optional(),
});

const IgPrimaryResponseSchema = z.object({
  status: z.boolean().optional(),
  id: z.union([z.string(), z.number()]).optional(),
  is_video: z.boolean().optional(),
  media_type: z.number().optional(),
  video_url: z.string().url().optional(),
  display_url: z.string().url().optional(),
  display_resources: z.array(IgResourceSchema).optional(),
  edge_sidecar_to_children: z
    .object({
      edges: z.array(z.object({ node: IgNodeSchema.optional() })).optional(),
    })
    .optional(),
});

const IgFallbackResponseSchema = z.object({
  media: z
    .array(
      z.object({
        url: z.string().url().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

const IgTertiaryResponseSchema = z.object({
  status: z.boolean().optional(),
  result: z
    .array(
      z.object({
        url: z.string().url().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null ? (val as Record<string, unknown>) : null;
}

function asHttpUrl(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function clampMusicWindow(startRaw: unknown, durRaw: unknown): {
  readonly startMs: number;
  readonly durationMs: number;
} {
  const startNum = typeof startRaw === "number" && Number.isFinite(startRaw) ? startRaw : 0;
  const durNum = typeof durRaw === "number" && Number.isFinite(durRaw) ? durRaw : 30_000;
  const startMs = Math.max(0, Math.min(600_000, Math.round(startNum)));
  const durationMs = Math.max(3_000, Math.min(60_000, Math.round(durNum > 0 ? durNum : 30_000)));
  return { startMs, durationMs };
}

/**
 * Mengubah shortcode publik Instagram (mis. `Df2PNMUOzA2`) menjadi numeric `media_id`
 * (`4032477393632047158`) secara instan tanpa request tambahan.
 */
export function shortcodeToInstagramMediaId(shortcode: string): string | null {
  const clean = shortcode.trim();
  if (clean.length < 5 || clean.length > 12) return null;

  let id = 0n;
  for (const ch of clean) {
    const idx = IG_BASE64_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    id = id * 64n + BigInt(idx);
  }
  return id > 0n ? id.toString(10) : null;
}

/**
 * Mengekstrak metadata musik latar (`music_metadata` / `clips_metadata` / `original_sound_info`)
 * dari respons API Mobile V1 Instagram maupun provider RapidAPI yang mendukung audio postingan foto.
 */
function isIgAudioItem(item: { url?: string; type?: string }): boolean {
  return /audio|mp3|m4a|opus|ogg/i.test(item.type ?? "") ||
    /\.(mp3|m4a|opus|ogg)(?:[?#]|$)/i.test(item.url ?? "");
}

export function extractIgMusicTrack(raw: unknown): ExtractedIgMusicTrack | null {
  const root = asRecord(raw);
  if (!root) return null;

  const itemsArr = Array.isArray(root.items) ? root.items : null;
  const target = (itemsArr && itemsArr.length > 0 ? asRecord(itemsArr[0]) : null) ?? root;
  if (!target) return null;

  const musicMeta = asRecord(target.music_metadata);
  const clipsMeta = asRecord(target.clips_metadata);

  const musicInfo =
    asRecord(musicMeta?.music_info) ??
    asRecord(clipsMeta?.music_info) ??
    asRecord(target.music_info);

  if (musicInfo) {
    const asset = asRecord(musicInfo.music_asset_info);
    const consumption = asRecord(musicInfo.music_consumption_info);
    const audioUrl =
      asHttpUrl(asset?.progressive_download_url) ?? asHttpUrl(asset?.fast_start_progressive_download_url);
    if (audioUrl) {
      const highlights = Array.isArray(asset?.highlight_start_times_in_ms)
        ? asset.highlight_start_times_in_ms
        : [];
      const rawStart =
        consumption?.audio_asset_start_time_in_ms ??
        (typeof highlights[0] === "number" ? highlights[0] : 0);
      const rawDur =
        consumption?.overlap_duration_in_ms ??
        asset?.duration_in_ms ??
        30_000;
      const { startMs, durationMs } = clampMusicWindow(rawStart, rawDur);
      return {
        audioUrl,
        startMs,
        durationMs,
        title: typeof asset?.title === "string" ? asset.title : undefined,
        artist: typeof asset?.display_artist === "string" ? asset.display_artist : undefined,
      };
    }
  }

  const origSound =
    asRecord(clipsMeta?.original_sound_info) ??
    asRecord(musicMeta?.original_sound_info) ??
    asRecord(target.original_sound_info);

  if (origSound) {
    const audioUrl = asHttpUrl(origSound.progressive_download_url);
    if (audioUrl) {
      const { startMs, durationMs } = clampMusicWindow(0, origSound.duration_in_ms ?? 30_000);
      return {
        audioUrl,
        startMs,
        durationMs,
        title:
          typeof origSound.original_audio_title === "string"
            ? origSound.original_audio_title
            : undefined,
      };
    }
  }

  const mediaItems = Array.isArray(target.media) ? target.media : Array.isArray(target.result) ? target.result : [];
  const listedAudio = mediaItems
    .map(asRecord)
    .find((item) => item && typeof item.url === "string" && isIgAudioItem({
      url: item.url,
      type: typeof item.type === "string" ? item.type : undefined,
    }));
  const directAudio =
    asHttpUrl(target.audio_url) ??
    asHttpUrl(target.music_url) ??
    asHttpUrl(asRecord(target.music)?.url) ??
    asHttpUrl(listedAudio?.url);
  if (directAudio) {
    return {
      audioUrl: directAudio,
      startMs: 0,
      durationMs: 30_000,
    };
  }

  return null;
}

/**
 * Membedakan 3 tipe postingan Instagram:
 * 1. `image` — Gambar biasa / carousel gambar tanpa musik
 * 2. `image_with_audio` — Gambar / carousel gambar yang memiliki musik latar (`music_metadata`)
 * 3. `video_with_audio` — Video / Reels
 */
export function classifyInstagramPost(
  items: readonly ExtractedIgMedia[],
  music: ExtractedIgMusicTrack | null,
): IgPostClassification {
  if (items.some((m) => m.kind === "video")) {
    return "video_with_audio";
  }
  if (music !== null && items.length > 0) {
    return "image_with_audio";
  }
  return "image";
}

export function parseInstagramPrimaryJson(raw: unknown): ExtractedIgMedia[] {
  const parsed = IgPrimaryResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status === false) return [];

  const data = parsed.data;
  const edges = data.edge_sidecar_to_children?.edges ?? [];
  if (edges.length > 0) {
    const out: ExtractedIgMedia[] = [];
    for (const edge of edges) {
      const node = edge.node;
      if (!node) continue;
      if (node.is_video && node.video_url) {
        out.push({ url: node.video_url, ext: ".mp4", kind: "video" });
      } else {
        const bestImg = node.display_resources?.at(-1)?.src ?? node.display_url;
        if (bestImg) {
          out.push({ url: bestImg, ext: ".jpg", kind: "image" });
        }
      }
    }
    return out;
  }

  if ((data.is_video || data.media_type === 2) && data.video_url) {
    return [{ url: data.video_url, ext: ".mp4", kind: "video" }];
  }

  const singleImg = data.display_resources?.at(-1)?.src ?? data.display_url;
  if (singleImg) {
    return [{ url: singleImg, ext: ".jpg", kind: "image" }];
  }
  return [];
}

function extractBestV1NodeMedia(node: Record<string, unknown>): ExtractedIgMedia | null {
  const mediaType = typeof node.media_type === "number" ? node.media_type : 0;
  const videoVersions = Array.isArray(node.video_versions) ? node.video_versions : [];
  if (mediaType === 2 || videoVersions.length > 0) {
    let chosenVidUrl: string | null = null;
    for (const rawVer of videoVersions) {
      const candidate = asHttpUrl(asRecord(rawVer)?.url);
      if (candidate && !isMetaDashOnlyTrackUrl(candidate)) {
        chosenVidUrl = candidate;
        break;
      }
    }
    const fallbackNodeUrl = asHttpUrl(node.video_url);
    const vidUrl =
      chosenVidUrl ??
      (fallbackNodeUrl && !isMetaDashOnlyTrackUrl(fallbackNodeUrl) ? fallbackNodeUrl : null);
    if (vidUrl) {
      return { url: vidUrl, ext: ".mp4", kind: "video" };
    }
  }

  const imgVersions = asRecord(node.image_versions2);
  const candidates = Array.isArray(imgVersions?.candidates) ? imgVersions.candidates : [];
  let bestImgUrl: string | null = null;
  let bestArea = -1;
  for (const cand of candidates) {
    const rec = asRecord(cand);
    const u = asHttpUrl(rec?.url);
    if (!u) continue;
    const w = typeof rec?.width === "number" ? rec.width : 0;
    const h = typeof rec?.height === "number" ? rec.height : 0;
    const area = w * h;
    if (area > bestArea) {
      bestArea = area;
      bestImgUrl = u;
    }
  }
  if (!bestImgUrl) {
    bestImgUrl = asHttpUrl(node.display_url);
  }
  return bestImgUrl ? { url: bestImgUrl, ext: ".jpg", kind: "image" } : null;
}

export function parseInstagramV1MediaInfo(raw: unknown): {
  readonly items: ExtractedIgMedia[];
  readonly music: ExtractedIgMusicTrack | null;
  readonly classification: IgPostClassification;
} {
  const root = asRecord(raw);
  const itemsArr = Array.isArray(root?.items) ? root.items : [];
  const item = asRecord(itemsArr[0]) ?? root;
  if (!item) {
    return { items: [], music: null, classification: "image" };
  }

  const extracted: ExtractedIgMedia[] = [];
  const carousel = Array.isArray(item.carousel_media) ? item.carousel_media : [];
  if (carousel.length > 0) {
    for (const slide of carousel) {
      const slideRec = asRecord(slide);
      if (!slideRec) continue;
      const m = extractBestV1NodeMedia(slideRec);
      if (m) extracted.push(m);
    }
  } else {
    const single = extractBestV1NodeMedia(item);
    if (single) extracted.push(single);
  }

  const music = extractIgMusicTrack(raw);
  return {
    items: extracted,
    music,
    classification: classifyInstagramPost(extracted, music),
  };
}

export function parseNetscapeInstagramCookies(content: string): {
  readonly cookieHeader: string;
  readonly csrfToken: string;
  readonly hasSession: boolean;
} | null {
  const map = new Map<string, string>();
  const nowSec = Math.floor(Date.now() / 1000);

  for (const rawLine of content.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#HttpOnly_")) {
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }

    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const domain = (parts[0] ?? "").toLowerCase();
    if (!domain.endsWith("instagram.com")) continue;

    const expiry = Number(parts[4] ?? "0");
    if (Number.isFinite(expiry) && expiry > 0 && expiry < nowSec) {
      continue;
    }

    const name = (parts[5] ?? "").trim();
    const value = (parts[6] ?? "").trim();
    if (name && value) {
      map.set(name, value);
    }
  }

  if (map.size === 0) return null;
  const cookieHeader = [...map.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  return {
    cookieHeader,
    csrfToken: map.get("csrftoken") ?? "",
    hasSession: Boolean(map.get("sessionid")),
  };
}

async function fetchInstagramV1MediaInfoWithCookies(
  mediaId: string,
  cookieFilePath: string,
  timeoutMs: number = 12_000,
): Promise<unknown> {
  if (!fs.existsSync(cookieFilePath)) return null;
  const parsedCookies = parseNetscapeInstagramCookies(fs.readFileSync(cookieFilePath, "utf8"));
  if (!parsedCookies?.hasSession) return null;

  const finish = beginProvider("ig-v1");
  try {
    const resp = await fetch(`https://www.instagram.com/api/v1/media/${mediaId}/info/`, {
      headers: {
        ...DEFAULT_HTTP_HEADERS,
        Accept: "application/json, text/plain, */*",
        Cookie: parsedCookies.cookieHeader,
        "X-IG-App-ID": IG_WEB_APP_ID,
        ...(parsedCookies.csrfToken ? { "X-CSRFToken": parsedCookies.csrfToken } : {}),
        Referer: "https://www.instagram.com/",
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) {
      finish?.(`HTTP ${resp.status}`);
      return null;
    }
    const result = await readProviderJson(resp);
    finish?.();
    return result;
  } catch (error) {
    finish?.(error);
    throw error;
  }
}

function runFfmpegArgs(args: readonly string[], timeoutMs: number = 45_000): Promise<boolean> {
  if (!hasSystemBinary("ffmpeg")) return Promise.resolve(false);

  return computeQueue.add(() => new Promise<boolean>((resolve) => {
    const child = spawn("ffmpeg", ["-filter_threads", "1", "-threads", "1", "-max_pixels", "24000000", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args], {
      stdio: "ignore",
    });
    let expired = false;
    let forceKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      expired = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000).unref();
    }, timeoutMs);

    child.on("error", () => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve(!expired && code === 0);
    });
  }));
}

async function muxStillImageAndMusicToMp4(params: {
  readonly imagePath: string;
  readonly rawAudioPath: string;
  readonly outMp4Path: string;
  readonly startMs: number;
  readonly durationMs: number;
}): Promise<boolean> {
  const startSec = (params.startMs / 1000).toFixed(2);
  const durSec = (params.durationMs / 1000).toFixed(2);

  const ok = await runFfmpegArgs([
    "-loop",
    "1",
    "-framerate",
    "2",
    ...LOCAL_MEDIA_INPUT_ARGS,
    "-i",
    params.imagePath,
    "-ss",
    startSec,
    "-t",
    durSec,
    ...LOCAL_MEDIA_INPUT_ARGS,
    "-i",
    params.rawAudioPath,
    "-t",
    durSec,
    "-map",
    "0:v:0",
    "-map",
    "1:a:0",
    "-vf",
    "scale='min(1080,trunc(iw/2)*2)':'min(1920,trunc(ih/2)*2)'",
    "-c:v",
    "libx264", "-threads", "2", "-x264-params", "rc-lookahead=4:ref=1",
    "-preset",
    "veryfast",
    "-tune",
    "stillimage",
    "-crf",
    "24",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-b:a",
    "128k",
    "-movflags",
    "+faststart",
    "-shortest",
    params.outMp4Path,
  ]);
  return ok && fs.existsSync(params.outMp4Path) && fs.statSync(params.outMp4Path).size > 0;
}

async function trimMusicToMp3(params: {
  readonly rawAudioPath: string;
  readonly outMp3Path: string;
  readonly startMs: number;
  readonly durationMs: number;
}): Promise<boolean> {
  const startSec = (params.startMs / 1000).toFixed(2);
  const durSec = (params.durationMs / 1000).toFixed(2);

  const ok = await runFfmpegArgs([
    "-ss",
    startSec,
    "-t",
    durSec,
    ...LOCAL_MEDIA_INPUT_ARGS,
    "-i",
    params.rawAudioPath,
    "-vn",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "128k",
    params.outMp3Path,
  ]);
  return ok && fs.existsSync(params.outMp3Path) && fs.statSync(params.outMp3Path).size > 0;
}

export function buildInstagramCdnCandidates(mediaUrl: string): string[] {
  const candidates = [mediaUrl];
  let parsed: URL;
  try {
    parsed = new URL(mediaUrl);
  } catch {
    return candidates;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === ANYCAST_CDN_HOST) {
    return candidates;
  }
  if (!host.endsWith(".fbcdn.net") && !host.endsWith(".cdninstagram.com")) {
    return candidates;
  }

  const swappedHost = new URL(parsed.toString());
  swappedHost.hostname = ANYCAST_CDN_HOST;
  const s1 = swappedHost.toString();
  if (!candidates.includes(s1)) {
    candidates.push(s1);
  }

  if (parsed.searchParams.has("_nc_ht")) {
    const swappedBoth = new URL(s1);
    swappedBoth.searchParams.set("_nc_ht", ANYCAST_CDN_HOST);
    const s2 = swappedBoth.toString();
    if (!candidates.includes(s2)) {
      candidates.push(s2);
    }
  }

  return candidates;
}

async function downloadWithIgCdnFallback(params: {
  readonly mediaUrl: string;
  readonly destPath: string;
  readonly maxBytes: number;
}): Promise<boolean> {
  const candidates = buildInstagramCdnCandidates(params.mediaUrl);
  let lastErr: unknown;

  for (const [idx, candidate] of candidates.entries()) {
    try {
      const ok = await streamHttpDownload({
        url: candidate,
        destPath: params.destPath,
        maxBytes: params.maxBytes,
        timeoutMs: idx === 0 ? 15_000 : 35_000,
      });
      if (ok) return true;
    } catch (err) {
      if (err instanceof FileTooLargeError) throw err;
      lastErr = err;
    }
  }

  if (lastErr) throw lastErr;
  return false;
}

async function fetchRapidApiJson(
  health: ProviderHealth,
  endpointUrl: string,
  host: string,
  rapidApiKey: string,
  timeoutMs: number = 12_000,
): Promise<unknown> {
  return health.json(host, Math.min(timeoutMs, 4500), signal => fetch(endpointUrl, {
    headers: {
      ...DEFAULT_HTTP_HEADERS,
      "x-rapidapi-key": rapidApiKey,
      "x-rapidapi-host": host,
    },
    redirect: "error",
    signal,
  }));
}

async function attachMusicToDownloadedImages(params: {
  readonly shortcode: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly downloaded: DownloadedMediaFile[];
  readonly music: ExtractedIgMusicTrack;
  readonly logger?: Logger;
}): Promise<void> {
  const rawAudioPath = path.join(params.jobDir, `ig_${params.shortcode}_raw_music.m4a`);
  try {
    const audioOk = await downloadWithIgCdnFallback({
      mediaUrl: params.music.audioUrl,
      destPath: rawAudioPath,
      maxBytes: Math.min(params.maxBytes, 30 * 1024 * 1024),
    });
    if (!audioOk) return;
    if (hasSystemBinary("ffprobe")) {
      const probe = await probeMediaFile(rawAudioPath);
      if (!probe?.streams?.some((stream) => stream.codec_type === "audio")) return;
    }

    // 1 Foto + Musik -> Kirim Foto HD asli + Video MP4 ringan bersuara (siap diputar langsung di WA)
    if (params.downloaded.length === 1 && params.downloaded[0]?.kind === "image") {
      const muxedMp4Path = path.join(params.jobDir, `ig_${params.shortcode}_music.mp4`);
      const muxedOk = await muxStillImageAndMusicToMp4({
        imagePath: params.downloaded[0].filePath,
        rawAudioPath,
        outMp4Path: muxedMp4Path,
        startMs: params.music.startMs,
        durationMs: params.music.durationMs,
      });
      if (muxedOk) {
        params.downloaded.push({
          filePath: muxedMp4Path,
          kind: "video",
          fileName: `${params.shortcode}_with_sound.mp4`,
        });
        return;
      }
    }

    // Carousel Banyak Foto + Musik (atau fallback bila ffmpeg gagal mux video) -> Lampirkan MP3 potongan lagunya
    const trimmedMp3Path = path.join(params.jobDir, `ig_${params.shortcode}_music.mp3`);
    const mp3Ok = await trimMusicToMp3({
      rawAudioPath,
      outMp3Path: trimmedMp3Path,
      startMs: params.music.startMs,
      durationMs: params.music.durationMs,
    });
    if (mp3Ok) {
      const safeTitle = [params.music.artist, params.music.title]
        .filter(Boolean)
        .join(" - ")
        .replace(/[^\w\s.-]+/g, "")
        .trim();
      params.downloaded.push({
        filePath: trimmedMp3Path,
        kind: "audio",
        fileName: safeTitle ? `${safeTitle}.mp3` : `${params.shortcode}_audio.mp3`,
      });
    } else {
      params.downloaded.push({
        filePath: rawAudioPath,
        kind: "audio",
        fileName: `${params.shortcode}_audio.m4a`,
      });
      return;
    }
  } catch (err) {
    if (err instanceof JobCancelledError) throw err;
    params.logger?.debug(
      { err: String(err), shortcode: params.shortcode },
      "Gagal mengunduh/menggabungkan musik latar postingan foto IG",
    );
  } finally {
    // Hapus file m4a mentah jika bukan yang dikirim langsung sebagai fallback
    if (
      fs.existsSync(rawAudioPath) &&
      !params.downloaded.some((d) => d.filePath === rawAudioPath)
    ) {
      fs.rmSync(rawAudioPath, { force: true });
    }
  }
}

export async function downloadInstagramMedia(params: {
  readonly health?: ProviderHealth;
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly rapidApiKey: string;
  readonly jerexdPool?: JereXdKeyPool;
  readonly cookiesDir: string;
  readonly logger?: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[]; album?: AlbumPlan; sources?: AlbumSource[] }> {
  const match = /instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(params.url);
  if (!match?.[1]) {
    return {
      files: [],
      errors: ["Format link Instagram tidak dikenali (gunakan link Post / Reel / TV)."],
    };
  }

  const shortcode = match[1];
  const cookiePath = path.resolve(params.cookiesDir, "ig_cookies.txt");
  let mediaId = shortcodeToInstagramMediaId(shortcode);
  const errors: string[] = [];
  let sawTooLarge = false;

  const downloadItemsBatch = async (
    items: readonly ExtractedIgMedia[],
  ): Promise<DownloadedMediaFile[]> => {
    const slots: Array<DownloadedMediaFile | null> = new Array(items.length).fill(null);
    const concurrency = Math.min(3, Math.max(1, items.length));
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx]!;
        const dest = path.join(params.jobDir, `ig_${shortcode}_${idx + 1}${item.ext}`);
        try {
          const ok = await downloadWithIgCdnFallback({
            mediaUrl: item.url,
            destPath: dest,
            maxBytes: params.maxBytes,
          });
          if (ok) {
            slots[idx] = { filePath: dest, kind: item.kind, sourceIndex: idx + 1 };
          }
        } catch (err) {
          if (err instanceof FileTooLargeError) {
            sawTooLarge = true;
            errors.push(`Media IG #${idx + 1} terlalu besar (${err.message}).`);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    return slots.filter((entry): entry is DownloadedMediaFile => entry !== null);
  };

  type ProviderResult = { items: ExtractedIgMedia[]; music: ExtractedIgMusicTrack | null; mediaId?: string };
  let files: DownloadedMediaFile[] = [];
  let albumSize = 0;
  let sources: AlbumSource[] | undefined;
  function completed() {
    if (!albumSize) return { files, errors };
    // Optional MP4/MP3 companions come after the original positions.
    let requested = albumSize;
    const outputs = files.map(file => file.sourceIndex ? file : { ...file, sourceIndex: ++requested });
    const incompleteExtra = foundMusic && files.every(file => file.kind === "image");
    return { files: outputs, errors, sources, album: { requested, skipped: 0, ...(incompleteExtra && { incompleteExtra }) } };
  }
  let foundMusic = false;
  let savedMusic: ExtractedIgMusicTrack | null = null;
  const triedAudio = new Set<string>();

  async function useProviderResult(result: ProviderResult): Promise<boolean> {
    mediaId = result.mediaId ?? mediaId;
    if (result.music) {
      foundMusic = true;
      savedMusic = result.music;
    }
    // Keep the first successful photo download. Later responses only need to supply audio.
    if (!files.length && result.items.length) {
      const start = errors.length;
      const job = workspace.getStore();
      if (job && result.items.length > 1) job.album = true;
      files = await downloadItemsBatch(result.items);
      if (files.length) {
        albumSize = result.items.length;
        sources = result.items.map(({ url, kind }, i) => ({ url, kind, sourceIndex: i + 1 }));
        if (start) errors.splice(0, start); // Previous providers delivered nothing.
      }
    }
    if (workspace.getStore()?.limited) return true;
    if (!files.length) return false;
    if (files.some((file) => file.kind === "video")) return true;

    supplementOnly();
    if (savedMusic && !triedAudio.has(savedMusic.audioUrl)) {
      triedAudio.add(savedMusic.audioUrl);
      await attachMusicToDownloadedImages({
        shortcode,
        jobDir: params.jobDir,
        maxBytes: params.maxBytes,
        downloaded: files,
        music: savedMusic,
        logger: params.logger,
      });
    }
    return files.some((file) => file.kind !== "image");
  }

  const AUDIO_ENRICH_TIMEOUT_MS = 5_000;

  if (params.jerexdPool?.hasKeys) {
    for (const endpoint of ranked(["instagram", "savefromins"] as const, name => "/api/downloader/" + name)) {
      try {
        // Jika foto sudah berhasil diunduh, gunakan timeout ketat 5 detik khusus cek musik latar
        const timeoutMs = files.length > 0 ? AUDIO_ENRICH_TIMEOUT_MS : 12_000;
        const result = await params.jerexdPool.fetchInstagramMedia(params.url, endpoint, timeoutMs);
        const music = result.audioUrl ? { audioUrl: result.audioUrl, startMs: 0, durationMs: 30_000 } : null;
        if (await useProviderResult({ items: result.items, music })) return completed();
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        params.logger?.debug({ err: String(err), shortcode, endpoint }, "Provider JereXD IG gagal");
      }
    }
  }

  // 3. Jalur RapidAPI Cascade (+ pengayaan music_metadata bila tersedia)
  if (params.rapidApiKey) {
    const encoded = encodeURIComponent(params.url);
    const providers: Array<{ readonly audioEnrich: boolean; readonly run: () => Promise<ProviderResult> }> = [
      {
        audioEnrich: true,
        run: async () => {
          const timeoutMs = files.length > 0 ? AUDIO_ENRICH_TIMEOUT_MS : 12_000;
          const json = await fetchRapidApiJson(
            params.health ?? new ProviderHealth(),
            `https://${RAPIDAPI_HOST_PRIMARY}/post?url=${encoded}`,
            RAPIDAPI_HOST_PRIMARY,
            params.rapidApiKey,
            timeoutMs,
          );
          const rawRec = asRecord(json);
          const mediaId =
            typeof rawRec?.id === "string"
              ? rawRec.id
              : typeof rawRec?.id === "number"
                ? String(rawRec.id)
                : undefined;
          return {
            items: parseInstagramPrimaryJson(json),
            music: extractIgMusicTrack(json),
            mediaId,
          };
        },
      },
      {
        audioEnrich: false,
        run: async () => {
          const json = await fetchRapidApiJson(
            params.health ?? new ProviderHealth(),
            `https://${RAPIDAPI_HOST_FALLBACK}/convert?url=${encoded}`,
            RAPIDAPI_HOST_FALLBACK,
            params.rapidApiKey,
            12_000,
          );
          const parsed = IgFallbackResponseSchema.safeParse(json);
          if (!parsed.success) return { items: [], music: extractIgMusicTrack(json) };
          const items = (parsed.data.media ?? [])
            .filter((m): m is { url: string; type?: string } => typeof m.url === "string" && !isIgAudioItem(m))
            .map((m) => ({
              url: m.url,
              ext: m.type === "video" ? (".mp4" as const) : (".jpg" as const),
              kind: m.type === "video" ? ("video" as const) : ("image" as const),
            }));
          return { items, music: extractIgMusicTrack(json) };
        },
      },
      {
        audioEnrich: false,
        run: async () => {
          const json = await fetchRapidApiJson(
            params.health ?? new ProviderHealth(),
            `https://${RAPIDAPI_HOST_TERTIARY}/instagram/?url=${encoded}`,
            RAPIDAPI_HOST_TERTIARY,
            params.rapidApiKey,
            12_000,
          );
          const parsed = IgTertiaryResponseSchema.safeParse(json);
          if (!parsed.success || !parsed.data.status) return { items: [], music: extractIgMusicTrack(json) };
          const items = (parsed.data.result ?? [])
            .filter((m): m is { url: string; type?: string } => typeof m.url === "string" && !isIgAudioItem(m))
            .map((m) => ({
              url: m.url,
              ext: (m.type ?? "").includes("video") ? (".mp4" as const) : (".jpg" as const),
              kind: (m.type ?? "").includes("video") ? ("video" as const) : ("image" as const),
            }));
          return { items, music: extractIgMusicTrack(json) };
        },
      },
    ];

    for (const provider of providers) {
      // Bila foto sudah diunduh, cukup cek Primary RapidAPI untuk musik latar; jangan buang 2x12s ke fallback!
      if (files.length > 0 && !provider.audioEnrich) continue;
      try {
        if (await useProviderResult(await provider.run())) return completed();
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        params.logger?.debug({ err: String(err), shortcode }, "Provider RapidAPI IG gagal");
      }
    }
  }

  async function downloadViaYtDlp(withCookies: boolean): Promise<DownloadedMediaFile[]> {
    if (sawTooLarge || !hasSystemBinary("yt-dlp")) return [];
    try {
      const outputDir = path.join(params.jobDir, withCookies ? "yt-cookies" : "yt-public");
      fs.mkdirSync(outputDir, { recursive: true });
      const outTpl = path.join(outputDir, `ig_${shortcode}_%(autonumber)s.%(ext)s`);
      const args = [
        "--ignore-config",
        "--no-playlist",
        "--max-filesize",
        String(params.maxBytes),
        "-S",
        "vcodec:h264,acodec:aac,ext:mp4:m4a",
        "--merge-output-format",
        "mp4",
        "-f",
        hasSystemBinary("ffmpeg") ? "bv*+ba/b" : "b",
        "-o",
        outTpl,
      ];
      if (withCookies) {
        args.push("--cookies", cookiePath);
      }
      args.push("--", params.url);

      const result = await measuredYtDlp(withCookies ? "cookies" : "yt-dlp", args, 90_000);
      const downloadedPaths = listDownloadedFiles(outputDir);
      if (downloadedPaths.length > 0) {
        if (result.timedOut || result.code !== 0) errors.push("yt-dlp belum menyelesaikan seluruh unduhan Instagram.");
        albumSize = downloadedPaths.length;
        return downloadedPaths.map((fp, i) => ({
          sourceIndex: i + 1,
          filePath: fp,
          kind: /\.(mp4|mkv|webm|mov)$/i.test(fp)
            ? "video"
            : /\.(mp3|m4a|ogg|opus)$/i.test(fp)
              ? "audio"
              : "image",
        }));
      }
    } catch (err) {
      params.logger?.warn({ err: String(err), shortcode }, "Fallback yt-dlp IG gagal");
    }
    return [];
  }

  if (!files.length) {
    files = await downloadViaYtDlp(false);
    if (files.length && await useProviderResult({ items: [], music: null })) return completed();
  }

  // Cookies are optional and are only used after the public providers.
  if (fs.existsSync(cookiePath)) {
    if (mediaId) {
      try {
        const timeoutMs = files.length > 0 ? AUDIO_ENRICH_TIMEOUT_MS : 12_000;
        const result = parseInstagramV1MediaInfo(
          await fetchInstagramV1MediaInfoWithCookies(mediaId, cookiePath, timeoutMs),
        );
        if (await useProviderResult(result)) return completed();
      } catch (err) {
        if (err instanceof JobCancelledError) throw err;
        params.logger?.debug({ err: String(err), shortcode }, "Lookup IG V1 via cookies dilewati");
      }
    }
    if (!files.length) files = await downloadViaYtDlp(true);
  }

  if (files.length > 0) {
    if (foundMusic && files.every((file) => file.kind === "image")) {
      errors.push("Musik latar Instagram terdeteksi, tetapi audionya tidak berhasil diunduh.");
    }
    return completed();
  }

  if (errors.length === 0) {
    errors.push(
      "Gagal mengunduh dari Instagram (konten private, dihapus, atau butuh RAPIDAPI_KEY / ig_cookies.txt).",
    );
  }
  return { files: [], errors };
}
