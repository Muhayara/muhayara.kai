import { computeQueue, checkVideoSize, smallHost } from "./resources.js";
import { inspectMediaFile } from "./media-info.js";
import { JobCancelledError } from "../command-jobs.js";
import { tempPath, waitForMediaPair } from "../active-temp.js";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import sharp, { type WebpOptions } from "sharp";
import type { AppEnv } from "../../config/env.js";
import type { AuditService } from "../audit/audit-service.js";
import { streamHttpDownload } from "../downloader/url-guard.js";
import { LOCAL_MEDIA_INPUT_ARGS } from "../downloader/media-normalizer.js";
import { hasSystemBinary } from "../downloader/ytdlp-runner.js";
import type { QueueSnapshot } from "../health/health-service.js";
import { MediaJobQueue, type QueueWaitListener } from "../media-job-queue.js";
import {
  compositeRgbaFrameOntoCanvas,
  disposeRgbaCanvasRect,
  extractAnimatedWebpFrames,
  extractFirstStaticWebpFrame,
  extractWhatsappExifJson,
  flattenRgbaCanvasToRgb24,
  injectWebpExif,
  isAnimatedWebp,
  type StickerExifMetadata,
} from "./webp-exif.js";

const MAX_STATIC_STICKER_BYTES = 95 * 1024; // Strictly < 100,000 decimal bytes WA validator limit
const MAX_ANIMATED_STICKER_BYTES = 950 * 1024; // 972,800 bytes — strictly < 1,000,000 decimal bytes (1 MB) WA limit
const MAX_PIXEL_DIMENSION = 4_096;
const MAX_RGBA_DECODE_BATCH_BYTES = 64 * 1024 * 1024;
export const MAX_STICKER_DURATION_SEC = 180;
export const MAX_SOUND_DURATION_SEC = 30;
export const HARD_MAX_EXPLICIT_STICKER_SEC = 180;
export const HARD_MAX_EXPLICIT_FPS = 120;
/**
 * Kompensasi pre-lead audio (85 ms) khusus saat mengekstrak Sound Sticker dari video bersuara.
 * Di WhatsApp, kanvas WebP mulai bergerak instan di UI thread (0 ms) sedangkan OpusPlayer + Android
 * AudioTrack/AudioFlinger memiliki cold-start buffer ~90-140 ms sebelum gelombang suara keluar speaker.
 */
export const SOUND_STICKER_VIDEO_AUDIO_LEAD_MS = 85;

interface ExecProcessResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

function runMediaProcess(
  bin: "ffmpeg" | "ffprobe",
  args: readonly string[],
  timeoutMs: number = 45_000,
): Promise<ExecProcessResult> {
  if (!hasSystemBinary(bin)) {
    return Promise.reject(
      new Error(`Binary \`${bin}\` belum terpasang. Install dengan: \`sudo pacman -S ffmpeg\``),
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...(bin === "ffmpeg" && smallHost ? ["-filter_threads", "1", "-filter_complex_threads", "1"] : []), ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }, 2_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (c: string) => {
      if (stdout.length < 512 * 1024) stdout += c;
    });
    child.stderr.on("data", (c: string) => {
      if (stderr.length < 64 * 1024) stderr += c;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: timedOut ? -1 : code, stdout, stderr, timedOut });
    });
  });
}

export interface MediaProbeSummary {
  readonly hasVideo: boolean;
  readonly hasAudio: boolean;
  readonly hasVp9Alpha: boolean;
  readonly width: number;
  readonly height: number;
  readonly durationSec: number;
  readonly videoDurationSec: number;
  readonly videoFps: number;
  readonly audioDurationSec: number;
}

export async function probeMediaFile(filePath: string, localVideo = false): Promise<MediaProbeSummary> {
  const res = await runMediaProcess(
    "ffprobe",
    [
      "-v",
      "error",
      ...(localVideo ? LOCAL_MEDIA_INPUT_ARGS : []),
      "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_tags=alpha_mode:stream_disposition=attached_pic",
      "-of",
      "json",
      filePath,
    ],
    15_000,
  );

  if (res.code !== 0) {
    throw new Error("File media rusak atau format tidak dikenali oleh ffprobe.");
  }

  const parsed = JSON.parse(res.stdout || "{}") as {
    streams?: Array<{
      disposition?: { attached_pic?: number };
      codec_type?: string;
      codec_name?: string;
      avg_frame_rate?: string;
      tags?: { alpha_mode?: string; ALPHA_MODE?: string };
      width?: number;
      height?: number;
      duration?: string | number;
    }>;
    format?: { duration?: string | number };
  };

  let hasVideo = false;
  let hasAudio = false;
  let hasVp9Alpha = false;
  let width = 0;
  let height = 0;
  let videoDurationSec = 0;
  let videoFps = 0;
  let audioDurationSec = 0;

  for (const s of parsed.streams ?? []) {
    const sDur = Number(s.duration ?? 0);
    if (s.codec_type === "video" && !s.disposition?.attached_pic) {
      if (!hasVideo) {
        const [numerator, denominator] = (s.avg_frame_rate ?? "").split("/").map(Number);
        const fps = (numerator ?? 0) / (denominator ?? 1);
        videoFps = Number.isFinite(fps) && fps > 0 ? fps : 0;
      }
      hasVideo = true;
      hasVp9Alpha ||= s.codec_name === "vp9" && (s.tags?.alpha_mode ?? s.tags?.ALPHA_MODE) === "1";
      width = Math.max(width, Number(s.width ?? 0));
      height = Math.max(height, Number(s.height ?? 0));
      if (Number.isFinite(sDur) && sDur > 0) {
        videoDurationSec = Math.max(videoDurationSec, sDur);
      }
    } else if (s.codec_type === "audio") {
      hasAudio = true;
      if (Number.isFinite(sDur) && sDur > 0) {
        audioDurationSec = Math.max(audioDurationSec, sDur);
      }
    }
  }

  const rawDur = Number(parsed.format?.duration ?? 0);
  const durationSec =
    Number.isFinite(rawDur) && rawDur > 0
      ? rawDur
      : Math.max(videoDurationSec, audioDurationSec, 0);

  if (width > MAX_PIXEL_DIMENSION || height > MAX_PIXEL_DIMENSION) {
    throw new Error(
      `Resolusi media terlalu ekstrem (${width}x${height}). Maksimal ${MAX_PIXEL_DIMENSION}x${MAX_PIXEL_DIMENSION}px.`,
    );
  }

  return {
    hasVideo,
    hasAudio,
    hasVp9Alpha,
    width,
    height,
    durationSec,
    videoDurationSec,
    videoFps,
    audioDurationSec,
  };
}

export type StickerCropMode = "center" | "top" | "bottom" | "full";

const CROP_MODE_KEYWORDS: Readonly<Record<string, StickerCropMode>> = {
  center: "center",
  tengah: "center",
  crop: "center",
  top: "top",
  atas: "top",
  bottom: "bottom",
  bawah: "bottom",
  full: "full",
  pad: "full",
  utuh: "full",
  nobg: "full",
};

export interface StickerMediaOverrides {
  readonly maxDurationSec?: number;
  readonly maxBytes?: number;
  readonly maxFps?: number;
  readonly resolution?: number;
  readonly cleanedRawArgs: string;
}

const RESOLUTION_PRESETS: Readonly<Record<string, number>> = {
  burik: 64,
  pixel: 64,
  low: 144,
  rendah: 144,
  hd: 512,
  tajam: 512,
};

export function extractStickerMediaOverrides(
  rawArgs: string,
  limits: {
    readonly maxAllowedBytes: number;
    readonly maxAllowedFps: number;
    readonly hardMaxSec?: number;
  },
): StickerMediaOverrides {
  const hardMaxSec = limits.hardMaxSec ?? HARD_MAX_EXPLICIT_STICKER_SEC;
  // Hanya ekstrak override sebelum tanda '|' agar nama pack/author setelah '|' tidak tersentuh
  const pipeIdx = rawArgs.indexOf("|");
  const headSection = pipeIdx >= 0 ? rawArgs.slice(0, pipeIdx) : rawArgs;
  const tailSection = pipeIdx >= 0 ? rawArgs.slice(pipeIdx) : "";
  const tokens = headSection.trim().split(/\s+/).filter(Boolean);
  let maxDurationSec: number | undefined;
  let maxBytes: number | undefined;
  let maxFps: number | undefined;
  let resolution: number | undefined;
  const kept: string[] = [];

  for (const token of tokens) {
    const secMatch = /^(\d{1,3})s$/i.exec(token);
    if (secMatch && maxDurationSec === undefined) {
      const sec = Number(secMatch[1]);
      if (Number.isFinite(sec) && sec >= 1) {
        maxDurationSec = Math.min(hardMaxSec, sec);
        continue;
      }
    }

    const kbMatch = /^(\d{3,4})kb$/i.exec(token);
    if (kbMatch && maxBytes === undefined) {
      const kb = Number(kbMatch[1]);
      if (Number.isFinite(kb) && kb >= 100) {
        maxBytes = Math.min(limits.maxAllowedBytes, kb * 1024);
        continue;
      }
    }

    const mbMatch = /^(\d+(?:\.\d+)?)mb$/i.exec(token);
    if (mbMatch && maxBytes === undefined) {
      const mb = Number(mbMatch[1]);
      if (Number.isFinite(mb) && mb >= 0.1) {
        maxBytes = Math.min(limits.maxAllowedBytes, Math.round(mb * 1024 * 1024));
        continue;
      }
    }

    const fpsMatch = /^(\d{1,3})fps$/i.exec(token);
    if (fpsMatch && maxFps === undefined) {
      const fps = Number(fpsMatch[1]);
      if (Number.isFinite(fps) && fps >= 1) {
        maxFps = Math.min(limits.maxAllowedFps, fps);
        continue;
      }
    }

    const resPMatch = /^(\d{2,4})(?:p|px)$/i.exec(token);
    if (resPMatch && resolution === undefined) {
      const res = Number(resPMatch[1]);
      if (Number.isFinite(res) && res >= 16) {
        resolution = Math.min(1024, Math.max(16, res));
        continue;
      }
    }

    const resWxHMatch = /^(\d{2,4})x(\d{2,4})$/i.exec(token);
    if (resWxHMatch && resolution === undefined) {
      const w = Number(resWxHMatch[1]);
      const h = Number(resWxHMatch[2]);
      const maxDim = Math.max(w, h);
      if (Number.isFinite(maxDim) && maxDim >= 16) {
        resolution = Math.min(1024, Math.max(16, maxDim));
        continue;
      }
    }

    const presetRes = RESOLUTION_PRESETS[token.toLowerCase()];
    if (
      presetRes !== undefined &&
      resolution === undefined &&
      (kept.length === 0 || (kept.length === 1 && kept[0]!.toLowerCase() in CROP_MODE_KEYWORDS))
    ) {
      resolution = presetRes;
      continue;
    }

    kept.push(token);
  }

  const cleanedHead = kept.join(" ");
  const cleanedRawArgs = tailSection
    ? (cleanedHead ? `${cleanedHead} ${tailSection.trimStart()}` : tailSection.trimStart())
    : cleanedHead;

  return {
    ...(maxDurationSec !== undefined ? { maxDurationSec } : {}),
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(maxFps !== undefined ? { maxFps } : {}),
    ...(resolution !== undefined ? { resolution } : {}),
    cleanedRawArgs,
  };
}

export function parseStickerCommandOptions(
  rawArgs: string,
  fallbackMeta: StickerExifMetadata,
  defaultCropMode: StickerCropMode = "full",
): {
  readonly cropMode: StickerCropMode;
  readonly packMeta: StickerExifMetadata;
} {
  let remaining = rawArgs.trim();
  let cropMode: StickerCropMode = defaultCropMode;

  const CONTROL_KEYWORDS = ["batal", "cancel", "reset", "draft", "simpan", "visual"];

  if (remaining && !CONTROL_KEYWORDS.includes(remaining.toLowerCase())) {
    const firstToken = remaining.split(/\s+/)[0] ?? "";
    if (CONTROL_KEYWORDS.includes(firstToken.toLowerCase())) {
      remaining = remaining.slice(firstToken.length).trim();
    }
  }

  if (remaining && !CONTROL_KEYWORDS.includes(remaining.toLowerCase())) {
    const firstToken = remaining.split(/\s+/)[0] ?? "";
    const matchedMode = CROP_MODE_KEYWORDS[firstToken.toLowerCase()];
    const restAfterFirst = remaining.slice(firstToken.length).trim();
    if (matchedMode && !restAfterFirst.startsWith("|")) {
      cropMode = matchedMode;
      remaining = restAfterFirst;
    }
  }

  if (!remaining || CONTROL_KEYWORDS.includes(remaining.toLowerCase())) {
    return { cropMode, packMeta: fallbackMeta };
  }

  const parts = remaining.split("|").map((p) => p.trim());
  return {
    cropMode,
    packMeta: {
      packName: (parts[0] || fallbackMeta.packName).slice(0, 48),
      publisher: (parts[1] ?? fallbackMeta.publisher).slice(0, 48),
    },
  };
}

export function buildStickerVideoFilter(
  cropMode: StickerCropMode = "center",
  fps?: number,
  detailScale: number = 512,
  minDetailScale: number = 128,
): string {
  const stages: string[] = [];
  if (fps && fps > 0) {
    stages.push("setpts=PTS-STARTPTS", `fps=${fps}:start_time=0:round=zero`);
  }

  const clampedDetail = Math.max(minDetailScale, Math.min(512, Math.floor(detailScale / 2) * 2));
  const usePreSmooth = clampedDetail < 512;

  if (cropMode === "full") {
    if (usePreSmooth) {
      stages.push(
        `scale=${clampedDetail}:${clampedDetail}:flags=bilinear:force_original_aspect_ratio=decrease`,
        "format=rgba",
        `pad=${clampedDetail}:${clampedDetail}:(ow-iw)/2:(oh-ih)/2:color=#00000000`,
        "scale=512:512:flags=bilinear",
        "setsar=1",
      );
      return stages.join(",");
    }

    stages.push(
      "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease",
      "format=rgba",
      "pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000",
      "setsar=1",
    );
    return stages.join(",");
  }

  if (cropMode === "top") {
    stages.push("crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':0");
  } else if (cropMode === "bottom") {
    stages.push("crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'ih-min(iw,ih)'");
  } else {
    stages.push("crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(iw,ih))/2'");
  }

  if (usePreSmooth) {
    stages.push(
      `scale=${clampedDetail}:${clampedDetail}:flags=bilinear`,
      "scale=512:512:flags=bilinear",
      "format=rgba",
      "setsar=1",
    );
    return stages.join(",");
  }

  stages.push("scale=512:512:flags=lanczos", "format=rgba", "setsar=1");
  return stages.join(",");
}

export interface GeneratedStickerResult {
  readonly filePath: string;
  readonly isAnimated: boolean;
  readonly sizeBytes: number;
  cleanup(): void;
}

export interface RewrittenStickerResult extends GeneratedStickerResult {
  readonly hasSoundSha256: boolean;
}

export interface ConvertedAudioResult {
  readonly filePath: string;
  readonly sizeBytes: number;
  cleanup(): void;
}

export interface GeneratedSoundStickerResult {
  readonly stickerFilePath: string;
  readonly audioFilePath: string;
  readonly audioSeconds: number;
  readonly isAnimated: boolean;
  cleanup(): void;
}

export type StickerReverseMode = "auto" | "png" | "gif" | "video" | "mp3" | "webm";

export type ConvertedStickerOutput =
  | {
      readonly kind: "png";
      readonly filePath: string;
      readonly wasAnimated: boolean;
      cleanup(): void;
    }
  | {
      readonly kind: "gif";
      readonly filePath: string;
      cleanup(): void;
    }
  | {
      readonly kind: "video" | "webm";
      readonly filePath: string;
      cleanup(): void;
    }
  | {
      readonly kind: "mp3";
      readonly filePath: string;
      cleanup(): void;
    };

// WhatsApp's inline H.264 video/GIF cannot carry alpha. The WebM document keeps it.
const ALPHA_WEBM_VIDEO_ARGS = [
  "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p", "-crf", "27", "-b:v", "0",
  "-deadline", "realtime", "-cpu-used", "5", "-threads", "2",
] as const;
const ALPHA_WEBM_AUDIO_ARGS = ["-c:a", "libopus", "-b:a", "64k", "-shortest"] as const;

const SYSTEM_BOLD_FONTS = [
  "/usr/share/fonts/noto/NotoSans-Bold.ttf",
  "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
  "/usr/share/fonts/truetype/liberation2/LiberationSans-Bold.ttf",
  "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
  "/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf",
  "/usr/share/fonts/truetype/freefont/FreeSansBold.ttf",
] as const;

const SYSTEM_REGULAR_FONTS = [
  "/usr/share/fonts/liberation/LiberationSans-Regular.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
  "/usr/share/fonts/truetype/liberation2/LiberationSans-Regular.ttf",
  "/usr/share/fonts/noto/NotoSans-Regular.ttf",
  "/usr/share/fonts/TTF/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  "/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf",
  "/usr/share/fonts/truetype/freefont/FreeSans.ttf",
] as const;

function resolveSystemFontFile(style: "bold" | "regular"): string | null {
  const candidates = style === "bold" ? SYSTEM_BOLD_FONTS : SYSTEM_REGULAR_FONTS;
  for (const fontPath of candidates) {
    if (fs.existsSync(fontPath)) {
      return fontPath;
    }
  }
  return null;
}

function escapeDrawtextPath(filePath: string): string {
  return filePath.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

function wrapStickerText(rawText: string, maxCharsPerLine: number, maxLines: number): string[] {
  const paragraphs = rawText
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((p) => p.trim())
    .filter(Boolean);

  const lines: string[] = [];
  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    let current = "";

    for (const word of words) {
      if (word.length > maxCharsPerLine) {
        if (current) {
          lines.push(current);
          current = "";
        }
        for (let i = 0; i < word.length; i += maxCharsPerLine) {
          lines.push(word.slice(i, i + maxCharsPerLine));
        }
        continue;
      }

      const candidate = current ? `${current} ${word}` : word;
      if (candidate.length <= maxCharsPerLine) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        current = word;
      }
    }
    if (current) lines.push(current);
  }

  return lines.slice(0, maxLines);
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function pickWhatsAppNameColor(seed: string, lightMode: boolean): string {
  const darkPalette = [
    "#53BDEB",
    "#FF9E80",
    "#A5D6A7",
    "#CE93D8",
    "#FFD54F",
    "#4DD0E1",
    "#F48FB1",
    "#80CBC4",
  ] as const;
  const lightPalette = [
    "#027EB5",
    "#D84315",
    "#2E7D32",
    "#7B1FA2",
    "#C77700",
    "#00838F",
    "#C2185B",
    "#00695C",
  ] as const;
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const palette = lightMode ? lightPalette : darkPalette;
  return palette[hash % palette.length]!;
}

function extractAvatarInitials(name: string): string {
  const parts = name
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
}

function estimateSvgTextWidth(text: string, fontSize: number, bold: boolean = false): number {
  let units = 0;
  for (const ch of text) {
    if ("ilI1.,:;!'| ".includes(ch)) {
      units += 0.34;
    } else if ("fjrt()[]".includes(ch)) {
      units += 0.42;
    } else if ("mwMW@#%&".includes(ch)) {
      units += 0.86;
    } else if (ch >= "A" && ch <= "Z") {
      units += 0.66;
    } else if (ch.charCodeAt(0) > 0x2000) {
      // Emoji / wide CJK glyphs
      units += 1.05;
    } else {
      units += 0.56;
    }
  }
  return Math.ceil(units * fontSize * (bold ? 1.06 : 1.0));
}

function buildWhatsAppBubblePath(params: {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly tailWidth: number;
  readonly tailHeight: number;
}): string {
  const { x, y, width, height, radius, tailWidth, tailHeight } = params;
  const r = Math.min(radius, height / 2, width / 2);
  const right = x + width;
  const bottom = y + height;
  const th = Math.min(tailHeight, height - r);

  // Authentic WhatsApp incoming bubble: flat top extending left into a sharp-curved tail,
  // square top-left join, and smooth rounded corners on top-right, bottom-right, bottom-left.
  return [
    `M ${x - tailWidth + 2} ${y}`,
    `L ${right - r} ${y}`,
    `A ${r} ${r} 0 0 1 ${right} ${y + r}`,
    `L ${right} ${bottom - r}`,
    `A ${r} ${r} 0 0 1 ${right - r} ${bottom}`,
    `L ${x + r} ${bottom}`,
    `A ${r} ${r} 0 0 1 ${x} ${bottom - r}`,
    `L ${x} ${y + th}`,
    `L ${x - tailWidth} ${y + 4}`,
    `Q ${x - tailWidth - 2} ${y} ${x - tailWidth + 2} ${y}`,
    "Z",
  ].join(" ");
}

export class StickerService {
  private readonly lightQueue = new MediaJobQueue(1, 5, "media");
  private readonly speechQueue = new MediaJobQueue(1, 5, "provider");
  private readonly compressionQueue = new MediaJobQueue(1, 5, "provider");
  private readonly analysisQueue = new MediaJobQueue(1, 5, "provider");
  private readonly heavyQueue = computeQueue;
  private readonly tmpRoot: string;

  constructor(
    private readonly env: AppEnv,
    private readonly logger: Logger,
    private readonly audit?: AuditService,
  ) {
    this.tmpRoot = path.resolve(path.dirname(path.resolve(env.dbPath)), "tmp");
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  public get isLightQueueFull(): boolean {
    return this.lightQueue.isFull;
  }

  public queueLocalMedia<T>(
    lane: "light" | "heavy" | "analysis" | "cloudconvert" | "speech",
    task: (tmpRoot: string) => Promise<T>,
    onQueued?: QueueWaitListener,
  ): Promise<T> {
    const queue = {
      light: this.lightQueue, heavy: this.heavyQueue,
      analysis: this.analysisQueue, cloudconvert: this.compressionQueue, speech: this.speechQueue,
    }[lane];
    return queue.add(() => task(this.tmpRoot), onQueued);
  }

  public inspectMedia(filePath: string, onQueued?: QueueWaitListener): Promise<string> {
    return this.lightQueue.add(() => inspectMediaFile(filePath), onQueued);
  }

  public get isQueueFull(): boolean {
    return this.heavyQueue.isFull;
  }

  public getQueueStats(): readonly QueueSnapshot[] {
    return [
      { name: "Groq Whisper", running: this.speechQueue.pending, queued: this.speechQueue.size, oldestMs: this.speechQueue.oldestMs },
      { name: "CloudConvert", running: this.compressionQueue.pending, queued: this.compressionQueue.size, oldestMs: this.compressionQueue.oldestMs },
      { name: "Analisis AI", running: this.analysisQueue.pending, queued: this.analysisQueue.size, oldestMs: this.analysisQueue.oldestMs },
      { name: "Sticker (ringan)", running: this.lightQueue.pending, queued: this.lightQueue.size, oldestMs: this.lightQueue.oldestMs },
      { name: "Komputasi bersama", running: this.heavyQueue.pending, queued: this.heavyQueue.size, oldestMs: this.heavyQueue.oldestMs },
    ];
  }

  public get defaultPackMeta(): StickerExifMetadata {
    return {
      packName: this.env.stickerPackName,
      publisher: this.env.stickerAuthor,
    };
  }

  public get maxSoundDurationSec(): number {
    const configured = this.env.soundStickerMaxSec;
    if (typeof configured === "number" && Number.isFinite(configured) && configured >= 1) {
      return Math.min(MAX_SOUND_DURATION_SEC, Math.floor(configured));
    }
    return MAX_SOUND_DURATION_SEC;
  }

  public get maxSoundStickerBytes(): number {
    const configuredKb = this.env.soundStickerMaxKb;
    if (typeof configuredKb === "number" && Number.isFinite(configuredKb) && configuredKb >= 100) {
      return Math.min(1000, Math.floor(configuredKb)) * 1024;
    }
    return MAX_ANIMATED_STICKER_BYTES;
  }

  public get maxSoundFps(): number {
    const configuredFps = this.env.soundStickerMaxFps;
    if (typeof configuredFps === "number" && Number.isFinite(configuredFps) && configuredFps >= 1) {
      return Math.min(HARD_MAX_EXPLICIT_FPS, Math.floor(configuredFps));
    }
    return 24;
  }

  public probeSoundVideo(filePath: string, onQueued?: QueueWaitListener): Promise<MediaProbeSummary> {
    return this.lightQueue.add(async () => {
      const probe = await probeMediaFile(filePath, true);
      if (!probe.hasVideo || !probe.width || !probe.height) {
        throw new Error("File tidak memiliki trek video yang dapat dibaca.");
      }
      checkVideoSize(probe.width, probe.height);
      return probe;
    }, onQueued);
  }

  private async renderStaticWebpViaSharp(
    inputPath: string,
    outPath: string,
    meta: StickerExifMetadata,
    cropMode: StickerCropMode,
    effectiveDetail: number,
    targetMaxBytes: number,
    isExplicitHd: boolean,
  ): Promise<number> {
    const position =
      cropMode === "top" ? "top" : cropMode === "bottom" ? "bottom" : "centre";
    const fit = cropMode === "full" ? "contain" : "cover";
    const transparentBg = { r: 0, g: 0, b: 0, alpha: 0 };

    let pipeline = sharp(inputPath, { failOn: "none", limitInputPixels: 24_000_000 }).rotate().ensureAlpha();

    if (effectiveDetail < 512) {
      const lowBuf = await pipeline
        .resize(effectiveDetail, effectiveDetail, {
          fit,
          position,
          background: transparentBg,
          kernel: sharp.kernel.lanczos3,
        })
        .png({ compressionLevel: 0 })
        .toBuffer();

      pipeline = sharp(lowBuf).resize(512, 512, {
        fit: "fill",
        kernel: effectiveDetail <= 48 ? sharp.kernel.nearest : sharp.kernel.cubic,
      });
    } else {
      pipeline = pipeline.resize(512, 512, {
        fit,
        position,
        background: transparentBg,
        kernel: sharp.kernel.lanczos3,
      });
      // Unsharp mask halus agar teks kecil & tepi gambar tetap tajam setelah downscale ke 512x512
      pipeline = pipeline.sharpen({
        sigma: isExplicitHd ? 0.85 : 0.65,
        m1: 0.8,
        m2: 2.0,
      });
    }

    const { data: rawRgba, info } = await pipeline
      .raw()
      .toBuffer({ resolveWithObject: true });

    const encodeFromRgba = async (
      webpOpts: WebpOptions,
    ): Promise<Buffer> => {
      const webpBuf = await sharp(rawRgba, {
        raw: { width: info.width, height: info.height, channels: info.channels },
      })
        .webp(webpOpts)
        .toBuffer();
      return injectWebpExif(webpBuf, meta);
    };

    // Untuk mode tajam (>= 512), coba lossless & nearLossless lebih dulu:
    // gambar teks/screenshot/meme sering langsung muat < 95 KB (atau < 950 KB untuk gambar bersuara)
    // dengan ketajaman 100% pixel-perfect tanpa blur YUV 4:2:0!
    if (effectiveDetail >= 512) {
      const losslessOut = await encodeFromRgba({ lossless: true, effort: 4 });
      if (losslessOut.length <= targetMaxBytes) {
        fs.writeFileSync(outPath, losslessOut);
        return losslessOut.length;
      }

      const nearLosslessOut = await encodeFromRgba({
        nearLossless: true,
        quality: 60,
        effort: 4,
      });
      if (nearLosslessOut.length <= targetMaxBytes) {
        fs.writeFileSync(outPath, nearLosslessOut);
        return nearLosslessOut.length;
      }

      // Foto kompleks/penuh noise: binary search cepat di RAM dengan Sharp YUV (`smartSubsample: true`)
      // untuk mencari kualitas tertinggi yang tepat <= targetMaxBytes.
      const maxQ = 95;
      const minQ = 30;
      const highTry = await encodeFromRgba({
        quality: maxQ,
        effort: 5,
        smartSubsample: true,
      });
      if (highTry.length <= targetMaxBytes) {
        fs.writeFileSync(outPath, highTry);
        return highTry.length;
      }

      let lo = minQ;
      let hi = maxQ - 1;
      let best: Buffer | null = null;
      for (let iter = 0; iter < 5 && lo <= hi; iter++) {
        const mid = Math.floor((lo + hi) / 2);
        const cand = await encodeFromRgba({
          quality: mid,
          effort: 5,
          smartSubsample: true,
        });
        if (cand.length <= targetMaxBytes) {
          best = cand;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }

      const finalOut =
        best ??
        (await encodeFromRgba({
          quality: minQ,
          effort: 5,
          smartSubsample: true,
        }));
      fs.writeFileSync(outPath, finalOut);
      return finalOut.length;
    }

    // Mode low-res / burik (< 512)
    for (const q of [84, 68, 50, 32]) {
      const cand = await encodeFromRgba({
        quality: q,
        effort: 4,
        smartSubsample: true,
      });
      if (cand.length <= targetMaxBytes || q === 32) {
        fs.writeFileSync(outPath, cand);
        return cand.length;
      }
    }

    return fs.statSync(outPath).size;
  }

  private async renderStaticWebpWithExif(
    inputPath: string,
    outPath: string,
    meta: StickerExifMetadata,
    cropMode: StickerCropMode = "center",
    options?: {
      readonly resolution?: number;
      readonly maxBytes?: number;
    },
  ): Promise<number> {
    const targetMaxBytes = Math.max(
      32 * 1024,
      options?.maxBytes ?? MAX_STATIC_STICKER_BYTES,
    );
    const requestedRes = options?.resolution;
    const effectiveDetail =
      requestedRes !== undefined ? Math.max(16, Math.min(512, requestedRes)) : 512;
    const isExplicitHd = requestedRes !== undefined && requestedRes >= 512;

    // Jalur cepat & tajam in-process memakai sharp (libvips) tanpa spawn ffmpeg
    try {
      return await this.renderStaticWebpViaSharp(
        inputPath,
        outPath,
        meta,
        cropMode,
        effectiveDetail,
        targetMaxBytes,
        isExplicitHd,
      );
    } catch (err) {
      this.logger.debug(
        { err: String(err) },
        "Fallback renderStaticWebpWithExif ke ffmpeg (format tidak didukung sharp)",
      );
    }

    const isHighQualityBudget = targetMaxBytes >= 200 * 1024 || isExplicitHd;
    const qualities = isHighQualityBudget
      ? [95, 90, 82, 72, 60, 45, 30]
      : [85, 72, 58, 45, 30];
    const compressionLevel = isHighQualityBudget ? "5" : "4";
    const rawWebpPath = tempPath(path.dirname(outPath), `${path.basename(outPath)}.raw.webp`);
    const filter = buildStickerVideoFilter(cropMode, undefined, effectiveDetail, 16);

    try {
      for (const q of qualities) {
        const res = await runMediaProcess("ffmpeg", [
          "-nostdin",
          "-loglevel",
          "error",
          "-threads",
          "2",
          "-y",
          "-i",
          inputPath,
          "-frames:v",
          "1",
          "-vf",
          filter,
          "-c:v",
          "libwebp",
          "-lossless",
          "0",
          "-compression_level",
          compressionLevel,
          "-q:v",
          String(q),
          "-an",
          rawWebpPath,
        ]);

        if (res.code !== 0 || !fs.existsSync(rawWebpPath)) {
          throw new Error(res.stderr.trim() || "ffmpeg gagal membuat WebP statis.");
        }

        const withExif = injectWebpExif(fs.readFileSync(rawWebpPath), meta);
        fs.writeFileSync(outPath, withExif);
        if (withExif.length <= targetMaxBytes || q === qualities.at(-1)) {
          return withExif.length;
        }
      }
      return fs.statSync(outPath).size;
    } finally {
      fs.rmSync(rawWebpPath, { force: true });
    }
  }

  private async renderAnimatedWebpWithExif(
    inputPath: string,
    outPath: string,
    meta: StickerExifMetadata,
    maxSeconds: number = MAX_STICKER_DURATION_SEC,
    cropMode: StickerCropMode = "center",
    soundVideo?: MediaProbeSummary,
    maxBytesOverride?: number,
    maxFpsOverride?: number,
    resolution?: number,
  ): Promise<number> {
    if (soundVideo) checkVideoSize(soundVideo.width, soundVideo.height);
    const effectiveMaxBytes = Math.max(
      100 * 1024,
      maxBytesOverride ?? this.maxSoundStickerBytes,
    );
    const hasExplicitFps = maxFpsOverride !== undefined;
    const rawTargetFps = Math.min(
      HARD_MAX_EXPLICIT_FPS,
      Math.max(1, maxFpsOverride ?? this.maxSoundFps),
    );
    // Untuk video sangat panjang tanpa FPS eksplisit, mulai dari FPS yang realistis agar tidak buang CPU di server 2 vCPU
    const effectiveMaxFps = hasExplicitFps
      ? rawTargetFps
      : maxSeconds > 90
        ? Math.min(rawTargetFps, 6)
        : maxSeconds > 45
          ? Math.min(rawTargetFps, 12)
          : rawTargetFps;

    // Kurangi detail & FPS secara bertahap agar ukuran selalu < batas (950 KB) TANPA memotong durasi video/audio.
    const baseLadder: ReadonlyArray<{ readonly fps: number; readonly q: number; readonly detail: number }> = [
      { fps: 60, q: 44, detail: 448 },
      { fps: 60, q: 28, detail: 320 },
      { fps: 30, q: 46, detail: 448 },
      { fps: 30, q: 30, detail: 320 },
      { fps: 30, q: 18, detail: 224 },
      { fps: 24, q: 42, detail: 448 },
      { fps: 24, q: 28, detail: 320 },
      { fps: 24, q: 16, detail: 224 },
      { fps: 20, q: 14, detail: 192 },
      { fps: 15, q: 12, detail: 160 },
      { fps: 12, q: 10, detail: 144 },
      { fps: 10, q: 10, detail: 144 },
      { fps: 8, q: 6, detail: 128 },
      { fps: 6, q: 4, detail: 128 },
      { fps: 4, q: 4, detail: 112 },
      { fps: 3, q: 4, detail: 96 },
      { fps: 2, q: 4, detail: 96 },
      { fps: 1, q: 4, detail: 96 },
    ];

    const profiles: Array<{ readonly fps: number; readonly q: number; readonly dur: number; readonly detail: number }> = [];
    const seen = new Set<string>();
    const pushProfile = (fps: number, q: number, detail: number): void => {
      const clampedFps = Math.max(1, Math.min(effectiveMaxFps, fps));
      // Keep the WA canvas at 512. Only reduce the requested detail on size fallback.
      if (resolution !== undefined) {
        const target = Math.max(16, Math.min(512, Math.floor(resolution / 2) * 2));
        detail = profiles.length ? Math.min(detail, target) : target;
      }
      const key = resolution === undefined ? `${clampedFps}:${detail}` : `${clampedFps}:${detail}:${q}`;
      if (seen.has(key)) return;
      seen.add(key);
      profiles.push({ fps: clampedFps, q, dur: maxSeconds, detail });
    };

    // Jika user meminta FPS spesifik (mis. 90fps, 60fps, atau 10fps), mulai langsung dari FPS tersebut dulu
    if (hasExplicitFps && effectiveMaxFps > 60) {
      pushProfile(effectiveMaxFps, 40, 384);
      pushProfile(effectiveMaxFps, 24, 256);
    } else if (effectiveMaxFps < 24) {
      pushProfile(effectiveMaxFps, 40, 384);
      pushProfile(effectiveMaxFps, 26, 256);
      pushProfile(effectiveMaxFps, 14, 160);
    }
    for (const r of baseLadder) {
      pushProfile(r.fps, r.q, r.detail);
    }

    const encodeTimeoutMs = maxSeconds > 20 ? 120_000 : 60_000;
    const rawWebpPath = tempPath(path.dirname(outPath), `${path.basename(outPath)}.anim.webp`);

    try {
      for (let i = 0; i < profiles.length; i++) {
        const p = profiles[i]!;
        const sourceFps = soundVideo?.videoFps || p.fps;
        const filter = buildStickerVideoFilter(cropMode, Math.min(p.fps, sourceFps), p.detail, resolution === undefined ? 128 : 16);
        const res = await runMediaProcess(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-threads",
            "4",
            "-y",
            // The native VP9 decoder drops the WebM alpha plane.
            ...(soundVideo?.hasVp9Alpha ? ["-c:v", "libvpx-vp9"] : []),
            "-i",
            inputPath,
            "-t",
            String(p.dur),
            "-vf",
            filter,
            "-c:v",
            "libwebp",
            "-lossless",
            "0",
            "-compression_level",
            "3",
            "-q:v",
            String(p.q),
            "-loop",
            "0",
            "-preset",
            "default",
            "-an",
            rawWebpPath,
          ],
          encodeTimeoutMs,
        );

        if (res.code !== 0 || !fs.existsSync(rawWebpPath)) {
          throw new Error(res.stderr.trim() || "ffmpeg gagal membuat WebP animasi.");
        }

        const withExif = injectWebpExif(fs.readFileSync(rawWebpPath), meta);
        fs.writeFileSync(outPath, withExif);
        if (withExif.length <= effectiveMaxBytes || i === profiles.length - 1) {
          this.logger.info(
            {
              webpKB: Number((withExif.length / 1024).toFixed(1)),
              maxKB: Number((effectiveMaxBytes / 1024).toFixed(1)),
              fps: Math.min(p.fps, sourceFps),
              detail: p.detail,
              q: p.q,
              durSec: p.dur,
            },
            "Animated WebP sticker encoded",
          );
          return withExif.length;
        }

        // Lompati hanya 1-2 tingkat bila ukuran masih sangat jauh (> 2.3x batas, mis. video noise ekstrem),
        // sehingga video normal tetap mendapatkan FPS yang mulus.
        if (withExif.length > effectiveMaxBytes * 2.3 && i + 2 < profiles.length) {
          i += 1;
        }
      }
      return fs.statSync(outPath).size;
    } finally {
      fs.rmSync(rawWebpPath, { force: true });
    }
  }

  private async transcodeAudioToOpus(
    inputPath: string,
    outPath: string,
    maxSeconds: number = this.maxSoundDurationSec,
    videoTiming?: { leadMs: number },
  ): Promise<{
    readonly audioSeconds: number;
    readonly audioDurationMs: number;
    readonly soundSha256: string;
  }> {
    const maxAudioBytes = 950_000;
    const bitrates = ["32k", "24k", "16k"] as const;
    const upperLimitSec = Math.max(HARD_MAX_EXPLICIT_STICKER_SEC, this.maxSoundDurationSec);
    const safeCapSec = Number(
      Math.min(upperLimitSec, Math.max(0.5, maxSeconds)).toFixed(3),
    );
    // Aktifkan pre-lead hanya bila klip >= 1.2 detik agar klip super pendek tidak terpotong
    const effectiveLeadSec =
      videoTiming && videoTiming.leadMs > 0 && safeCapSec >= 1.2
        ? Number(Math.min(0.18, videoTiming.leadMs / 1000).toFixed(3))
        : 0;

    const audioFilterChain = [
      "aresample=48000:async=1:first_pts=0",
      ...(effectiveLeadSec > 0
        ? [`atrim=start=${effectiveLeadSec}:duration=${safeCapSec}`, "asetpts=PTS-STARTPTS"]
        : [`atrim=start=0:duration=${safeCapSec}`, "asetpts=PTS-STARTPTS"]),
      "afade=t=in:st=0:d=0.003",
      // Only direct video has a known timeline. For pairs the cap is not a target length.
      ...(videoTiming ? [`apad=whole_dur=${safeCapSec}`] : []),
    ].join(",");

    let lastStderr = "";

    for (const bitrate of bitrates) {
      const res = await runMediaProcess("ffmpeg", [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-threads",
        "2",
        "-y",
        "-i",
        inputPath,
        "-vn",
        "-map",
        "0:a:0",
        "-af",
        audioFilterChain,
        "-t",
        String(safeCapSec),
        "-c:a",
        "libopus",
        "-application",
        "lowdelay",
        "-frame_duration",
        "20",
        "-b:a",
        bitrate,
        "-vbr",
        "on",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-f",
        "ogg",
        outPath,
      ]);

      if (res.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
        lastStderr = res.stderr.trim();
        break;
      }

      const oggBuffer = fs.readFileSync(outPath);
      if (oggBuffer.length <= maxAudioBytes || bitrate === bitrates.at(-1)) {
        if (oggBuffer.length > maxAudioBytes) {
          throw new Error("Ukuran audio Ogg Opus melebihi batas 950 KB Sound Sticker WhatsApp.");
        }
        const soundSha256 = crypto.createHash("sha256").update(oggBuffer).digest("base64");
        const probe = await probeMediaFile(outPath).catch(() => null);
        const measuredSec =
          probe && probe.durationSec > 0 ? Math.min(upperLimitSec, probe.durationSec) : safeCapSec;
        const audioDurationMs = Math.max(
          500,
          Math.min(upperLimitSec * 1000, Math.round(measuredSec * 1000)),
        );
        const audioSeconds = Math.max(
          1,
          Math.min(upperLimitSec, Math.round(measuredSec)),
        );
        return { audioSeconds, audioDurationMs, soundSha256 };
      }
    }

    throw new Error(
      lastStderr || "Gagal mengekstrak audio Ogg Opus (pastikan video/audio memiliki suara).",
    );
  }

  public async createSticker(params: {
    readonly actorId: string;
    readonly inputPath: string;
    readonly forceAnimated?: boolean;
    readonly onQueued?: QueueWaitListener;
    readonly packMeta?: StickerExifMetadata;
    readonly cropMode?: StickerCropMode;
    readonly maxDurationSec?: number;
    readonly maxBytes?: number;
    readonly maxFps?: number;
    readonly resolution?: number;
  }): Promise<GeneratedStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "full";
    const effectiveMaxSec = Math.min(
      MAX_STICKER_DURATION_SEC,
      Math.max(1, params.maxDurationSec ?? MAX_STICKER_DURATION_SEC),
    );
    const effectiveMaxBytes = Math.min(
      this.maxSoundStickerBytes,
      Math.max(100 * 1024, params.maxBytes ?? this.maxSoundStickerBytes),
    );
    const effectiveMaxFps =
      params.maxFps !== undefined
        ? Math.min(HARD_MAX_EXPLICIT_FPS, Math.max(1, params.maxFps))
        : undefined;
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `stk_${token}.webp`);
    const startedAt = Date.now();

    try {
      // Jalur cepat: untuk gambar statis standar (JPG/PNG/WebP 1-frame), skip spawn ffprobe!
      let isFastStaticImage = false;
      let pixels = 0;
      if (!params.forceAnimated) {
        try {
          const imgMeta = await sharp(params.inputPath, { failOn: "none" }).metadata();
          if (
            (imgMeta.width ?? 0) > 0 &&
            (imgMeta.height ?? 0) > 0 &&
            (imgMeta.pages ?? 1) <= 1
          ) {
            pixels = imgMeta.width * imgMeta.height;
            isFastStaticImage = true;
          }
        } catch {
          // Lanjut ke probeMediaFile untuk video / format non-sharp
        }
      }

      if (pixels > 24_000_000) throw new Error("Foto melebihi 24 megapiksel.");
      const queue = isFastStaticImage && pixels <= 2_000_000 ? this.lightQueue : this.heavyQueue;
      const result = await queue.add(async (): Promise<GeneratedStickerResult> => {
        if (isFastStaticImage) {
          const sizeBytes = await this.renderStaticWebpWithExif(
            params.inputPath,
            outPath,
            meta,
            cropMode,
            {
              ...(params.resolution !== undefined ? { resolution: params.resolution } : {}),
            },
          );
          return {
            filePath: outPath,
            isAnimated: false,
            sizeBytes,
            cleanup: () => fs.rmSync(outPath, { force: true }),
          };
        }

        const probe = await probeMediaFile(params.inputPath);
        if (!probe.hasVideo) {
          throw new Error("File tidak memiliki frame gambar atau video.");
        }

        checkVideoSize(probe.width, probe.height);
        const isAnimated = Boolean(params.forceAnimated) || probe.durationSec > 0.15;
        const clipSec = isAnimated
          ? Number(Math.min(effectiveMaxSec, Math.max(0.5, probe.durationSec || 5)).toFixed(2))
          : effectiveMaxSec;
        const sizeBytes = isAnimated
          ? await this.renderAnimatedWebpWithExif(
              params.inputPath,
              outPath,
              meta,
              clipSec,
              cropMode,
              probe,
              effectiveMaxBytes,
              effectiveMaxFps,
            )
          : await this.renderStaticWebpWithExif(params.inputPath, outPath, meta, cropMode, {
              ...(params.resolution !== undefined ? { resolution: params.resolution } : {}),
            });

        return {
          filePath: outPath,
          isAnimated,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      }, params.onQueued);

      if (!result) {
        throw new Error("Antrean stiker dibatalkan.");
      }

      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: result.isAnimated ? "animated_webp" : "static_webp",
        status: "ok",
        severity: "info",
        detail: {
          sizeBytes: result.sizeBytes,
          durationMs: Date.now() - startedAt,
        },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "create_sticker",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      this.logger.warn({ err: msg }, "Gagal membuat stiker WebP");
      throw err;
    }
  }

  private async renderStaticWebpToPngInternal(
    rawWebpBytes: Buffer,
    outPngPath: string,
    token: string,
  ): Promise<{ readonly filePath: string; readonly wasAnimated: boolean; cleanup(): void }> {
    const frameWebpPath = tempPath(this.tmpRoot, `toimg_frame_${token}.webp`);
    try {
      const animated = isAnimatedWebp(rawWebpBytes);
      const decodeSourceBytes = animated ? extractFirstStaticWebpFrame(rawWebpBytes) : rawWebpBytes;
      fs.writeFileSync(frameWebpPath, decodeSourceBytes);

      const res = await runMediaProcess("ffmpeg", [
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        "-i",
        frameWebpPath,
        "-frames:v",
        "1",
        outPngPath,
      ]);

      if (res.code !== 0 || !fs.existsSync(outPngPath)) {
        throw new Error(res.stderr.trim() || "Gagal mengonversi stiker WebP menjadi gambar PNG.");
      }

      return {
        filePath: outPngPath,
        wasAnimated: animated,
        cleanup: () => fs.rmSync(outPngPath, { force: true }),
      };
    } finally {
      fs.rmSync(frameWebpPath, { force: true });
    }
  }

  private async renderStaticStickerWithAudio(
    rawWebpBytes: Buffer,
    audioPath: string,
    outPath: string,
    token: string,
    keepAlpha: boolean,
  ): Promise<void> {
    const png = await this.renderStaticWebpToPngInternal(
      rawWebpBytes,
      tempPath(this.tmpRoot, `toimg_still_${token}.png`),
      `${token}_s`,
    );
    try {
      const res = await runMediaProcess(
        "ffmpeg",
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-threads",
          "2",
          "-y",
          "-loop",
          "1",
          "-framerate",
          "10",
          "-i",
          png.filePath,
          "-i",
          audioPath,
          ...(keepAlpha ? [...ALPHA_WEBM_VIDEO_ARGS, ...ALPHA_WEBM_AUDIO_ARGS] : [
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=bicubic,format=yuv420p",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-tune",
            "stillimage",
            "-crf",
            "26",
            "-c:a",
            "aac",
            "-b:a",
            "96k",
            "-ac",
            "1",
            "-ar",
            "44100",
            "-shortest",
            "-movflags",
            "+faststart",
          ]),
          outPath,
        ],
        45_000,
      );

      if (res.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
        throw new Error(res.stderr.trim() || "Gagal membuat video ringan dari stiker bersuara.");
      }
    } finally {
      png.cleanup();
    }
  }

  private async renderAnimatedWebpVideo(
    rawWebpBytes: Buffer,
    outPath: string,
    token: string,
    audioPath: string | null,
    { keepAlpha = false, trimBorder = false } = {},
  ): Promise<void> {
    // Dukung stiker panjang hingga 180s (mis. 4.320 frame @ 24fps) sambil tetap aman dari input korup ekstrem
    const extracted = extractAnimatedWebpFrames(rawWebpBytes, 5_000);
    if (extracted.frames.length === 0) {
      if (audioPath) {
        await this.renderStaticStickerWithAudio(rawWebpBytes, audioPath, outPath, token, keepAlpha);
        return;
      }
      throw new Error("Stiker animasi tidak memiliki frame ANMF yang valid.");
    }

    if (Math.max(extracted.canvasWidth, extracted.canvasHeight) > MAX_PIXEL_DIMENSION) {
      throw new Error("Kanvas stiker terlalu besar untuk dikonversi.");
    }

    const workDir = tempPath(this.tmpRoot, `anim_${token}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      const frameCount = extracted.frames.length;
      const maxFrameBytes = extracted.canvasWidth * extracted.canvasHeight * 4;
      const batchSize = Math.min(24, Math.max(1, Math.floor(MAX_RGBA_DECODE_BATCH_BYTES / maxFrameBytes)));

      const decodeBatchToRgba = async (
        start: number,
        end: number,
      ): Promise<{ readFrame(index: number): Buffer; cleanup(): void }> => {
        const batchWebp: string[] = [];
        const batchRaw: string[] = [];
        const batchArgs: string[] = ["-nostdin", "-loglevel", "error", "-threads", "2", "-y"];

        for (let i = start; i < end; i++) {
          const wPath = path.join(workDir, `f_${i}.webp`);
          const rPath = path.join(workDir, `f_${i}.raw`);
          fs.writeFileSync(wPath, extracted.frames[i]!.webpBytes);
          batchWebp.push(wPath);
          batchRaw.push(rPath);
          batchArgs.push("-i", wPath);
        }

        for (let i = start; i < end; i++) {
          const localIdx = i - start;
          batchArgs.push(
            "-map",
            `${localIdx}:v:0`,
            "-frames:v",
            "1",
            "-f",
            "rawvideo",
            "-pix_fmt",
            "rgba",
            batchRaw[localIdx]!,
          );
        }

        const cleanup = () => {
          for (const p of batchWebp) fs.rmSync(p, { force: true });
          for (const p of batchRaw) fs.rmSync(p, { force: true });
        };

        const decRes = await runMediaProcess("ffmpeg", batchArgs, 30_000);
        if (decRes.code !== 0) {
          cleanup();
          throw new Error(decRes.stderr.trim() || "Gagal mendekode frame stiker animasi WebP.");
        }

        // Retain the decoded batch on disk and load just the frame being processed.
        return { readFrame: (index) => fs.readFileSync(batchRaw[index - start]!), cleanup };
      };

      // GIF playback uses H.264. Trim transparent outer margins shared by every frame
      // before the alpha channel is replaced with the matte color, scanning per batch.
      let bounds: { left: number; top: number; width: number; height: number } | null = null;
      if (trimBorder) {
        const { canvasWidth, canvasHeight, frames } = extracted;
        let left = canvasWidth;
        let top = canvasHeight;
        let right = 0;
        let bottom = 0;
        let reachedFullCanvas = false;

        for (let start = 0; start < frameCount && !reachedFullCanvas; start += batchSize) {
          const end = Math.min(start + batchSize, frameCount);
          const batch = await decodeBatchToRgba(start, end);
          try {
            for (let i = start; i < end; i++) {
              const frame = frames[i]!;
              if (
                frame.x >= left &&
                frame.y >= top &&
                frame.x + frame.width <= right &&
                frame.y + frame.height <= bottom
              ) {
                continue;
              }
              const rgba = batch.readFrame(i);
              for (let y = 0; y < frame.height; y++) {
                for (let x = 0; x < frame.width; x++) {
                  if ((rgba[(y * frame.width + x) * 4 + 3] ?? 0) <= 8) continue;
                  left = Math.min(left, frame.x + x);
                  top = Math.min(top, frame.y + y);
                  right = Math.max(right, frame.x + x + 1);
                  bottom = Math.max(bottom, frame.y + y + 1);
                }
              }
              if (left === 0 && top === 0 && right === canvasWidth && bottom === canvasHeight) {
                reachedFullCanvas = true;
                break;
              }
            }
          } finally {
            batch.cleanup();
          }
        }

        if (!reachedFullCanvas && right > left && bottom > top) {
          bounds = { left, top, width: right - left, height: bottom - top };
        }
      }

      const cropFilter = bounds
        ? `crop=${bounds.width}:${bounds.height}:${bounds.left}:${bounds.top}:exact=1,scale=ceil(iw/2)*2:ceil(ih/2)*2,setsar=1`
        : null;

      const outW = extracted.canvasWidth + (keepAlpha ? 0 : extracted.canvasWidth % 2);
      const outH = extracted.canvasHeight + (keepAlpha ? 0 : extracted.canvasHeight % 2);
      const animLoopMs = extracted.frames.reduce((acc, f) => acc + f.durationMs, 0);

      let targetTotalMs = Math.max(400, animLoopMs);
      if (audioPath) {
        const audProbe = await probeMediaFile(audioPath).catch(() => null);
        const audioMs = Math.max(1_000, Math.round((audProbe?.durationSec || 3) * 1_000));
        targetTotalMs = Math.max(animLoopMs, Math.min(MAX_SOUND_DURATION_SEC * 1_000 + 500, audioMs + 150));
      }

      // Use the shortest frame delay so merged or held frames do not lower the export rate.
      const shortestFrameMs = Math.min(...extracted.frames.map((frame) => frame.durationMs));
      const fps = Math.min(24, Math.max(15, Math.round(1_000 / shortestFrameMs)));
      const tickMs = 1_000 / fps;
      const exportTimeoutMs = targetTotalMs > 20_000 ? 120_000 : 60_000;
      const ffArgs = [
        "-loglevel",
        "error",
        "-threads",
        "2",
        "-y",
        "-f",
        "rawvideo",
        "-pix_fmt",
        keepAlpha ? "rgba" : "rgb24",
        "-video_size",
        `${outW}x${outH}`,
        "-framerate",
        String(fps),
        "-i",
        "pipe:0",
        ...(audioPath ? ["-i", audioPath] : []),
        ...(cropFilter ? ["-vf", cropFilter] : []),
        ...(keepAlpha
          ? [...ALPHA_WEBM_VIDEO_ARGS, ...ALPHA_WEBM_AUDIO_ARGS]
          : [
              "-c:v", "libx264", "-preset", "veryfast", "-crf", "26", "-pix_fmt", "yuv420p",
              ...(audioPath
                ? ["-c:a", "aac", "-b:a", "96k", "-ac", "1", "-ar", "44100", "-shortest"]
                : ["-an"]),
              "-movflags", "+faststart",
            ]),
        outPath,
      ];

      await new Promise<void>((resolve, reject) => {
        const child = spawn("ffmpeg", ffArgs, { stdio: ["pipe", "ignore", "pipe"] });
        let stderr = "";
        let stdinBroken = false;

        // Wait for close before releasing the shared slot and deleting files.
        let failure: Error | undefined;
        const timer = setTimeout(() => {
          stdinBroken = true;
          failure = new Error("Waktu konversi video dari stiker animasi habis.");
          child.kill("SIGKILL");
        }, exportTimeoutMs);

        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (c: string) => {
          if (stderr.length < 32 * 1024) stderr += c;
        });

        child.stdin.on("error", () => {
          stdinBroken = true;
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          if (failure) reject(failure);
          else if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
            resolve();
          } else {
            reject(new Error(stderr.trim() || "ffmpeg gagal merender video dari stiker animasi."));
          }
        });

        void (async () => {
          const canvas = Buffer.alloc(extracted.canvasWidth * extracted.canvasHeight * 4, 0);
          const frameBytes = keepAlpha ? canvas : Buffer.alloc(outW * outH * 3);
          let accMs = 0;
          let emittedMs = 0;
          let emittedFrames = 0;

          outer: while (emittedMs < targetTotalMs && !stdinBroken) {
            canvas.fill(0);
            for (let start = 0; start < frameCount; start += batchSize) {
              if (stdinBroken || !child.stdin.writable) break outer;
              const end = Math.min(start + batchSize, frameCount);
              const batch = await decodeBatchToRgba(start, end);
              try {
                for (let i = start; i < end; i++) {
                  if (stdinBroken || !child.stdin.writable) break outer;
                  const metaFrame = extracted.frames[i]!;
                  const rawFrame = batch.readFrame(i);

                  compositeRgbaFrameOntoCanvas({
                    canvas,
                    canvasWidth: extracted.canvasWidth,
                    canvasHeight: extracted.canvasHeight,
                    frameRgba: rawFrame,
                    x: metaFrame.x,
                    y: metaFrame.y,
                    width: metaFrame.width,
                    height: metaFrame.height,
                    blend: metaFrame.blend,
                  });

                  if (!keepAlpha) {
                    flattenRgbaCanvasToRgb24({
                      canvas,
                      canvasWidth: extracted.canvasWidth,
                      canvasHeight: extracted.canvasHeight,
                      outRgb: frameBytes,
                      outWidth: outW,
                      outHeight: outH,
                    });
                  }

                  accMs += metaFrame.durationMs;
                  while (accMs + 1 >= tickMs && !stdinBroken && child.stdin.writable) {
                    const ok = child.stdin.write(Buffer.from(frameBytes));
                    emittedFrames += 1;
                    emittedMs += tickMs;
                    accMs -= tickMs;
                    if (!ok && !stdinBroken && child.stdin.writable) {
                      await once(child.stdin, "drain");
                    }
                    if (emittedMs >= targetTotalMs && emittedFrames >= 2) {
                      break outer;
                    }
                  }

                  if (metaFrame.disposeToBg) {
                    disposeRgbaCanvasRect(
                      canvas,
                      extracted.canvasWidth,
                      extracted.canvasHeight,
                      metaFrame.x,
                      metaFrame.y,
                      metaFrame.width,
                      metaFrame.height,
                    );
                  }
                }
              } finally {
                batch.cleanup();
              }
            }

            // Pastikan minimal 2 frame keluar bila animasi sangat pendek
            if (emittedFrames < 2 && !stdinBroken && child.stdin.writable) {
              while (emittedFrames < 2) {
                child.stdin.write(Buffer.from(frameBytes));
                emittedFrames += 1;
              }
              break;
            }
          }

          if (!child.stdin.destroyed) {
            child.stdin.end();
          }
        })().catch((err) => {
          // With -shortest FFmpeg can close stdin during drain after finishing a valid file.
          // The child close handler checks its exit code and the output.
          if (stdinBroken) return;
          failure = err;
          if (!child.stdin.destroyed) child.stdin.destroy();
          child.kill("SIGKILL");
        });
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  public async convertStickerToPng(params: {
    readonly actorId: string;
    readonly stickerPath: string;
  }): Promise<{ readonly filePath: string; readonly wasAnimated: boolean; cleanup(): void }> {
    const token = crypto.randomBytes(6).toString("hex");
    const outPngPath = tempPath(this.tmpRoot, `toimg_${token}.png`);

    const result = await this.heavyQueue.add(async () => {
      const rawBytes = fs.readFileSync(params.stickerPath);
      return await this.renderStaticWebpToPngInternal(rawBytes, outPngPath, token);
    });

    if (!result) {
      throw new Error("Antrean konversi stiker dibatalkan.");
    }

    return result;
  }

  public async convertStickerMedia(params: {
    readonly actorId: string;
    readonly stickerPath: string;
    readonly audioPath?: string | null;
    readonly mode?: StickerReverseMode;
    readonly onQueued?: QueueWaitListener;
  }): Promise<ConvertedStickerOutput> {
    const mode = params.mode ?? "auto";
    const token = crypto.randomBytes(6).toString("hex");
    const startedAt = Date.now();

    const result = await this.heavyQueue.add(async (): Promise<ConvertedStickerOutput> => {
      if (mode === "mp3") {
        if (!params.audioPath) {
          throw new Error("Stiker ini tidak memiliki suara untuk diekstrak ke MP3.");
        }
        const outMp3Path = tempPath(this.tmpRoot, `tomp3_${token}.mp3`);
        const res = await runMediaProcess("ffmpeg", [
          "-nostdin",
          "-loglevel",
          "error",
          "-y",
          "-i",
          params.audioPath,
          "-vn",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "128k",
          "-ar",
          "44100",
          outMp3Path,
        ]);
        if (res.code !== 0 || !fs.existsSync(outMp3Path) || fs.statSync(outMp3Path).size === 0) {
          fs.rmSync(outMp3Path, { force: true });
          throw new Error(res.stderr.trim() || "Gagal mengekstrak audio stiker ke format MP3.");
        }
        return {
          kind: "mp3",
          filePath: outMp3Path,
          cleanup: () => fs.rmSync(outMp3Path, { force: true }),
        };
      }

      const rawBytes = fs.readFileSync(params.stickerPath);
      const animated = isAnimatedWebp(rawBytes);
      const hasAudio = Boolean(params.audioPath);

      if (
        !hasAudio &&
        (mode === "auto" || mode === "video" || mode === "webm") &&
        extractWhatsappExifJson(rawBytes)?.["sound-sha256"]
      ) {
        throw new Error("Audio stiker tidak tersedia di kutipan WhatsApp. Kirim ulang stiker aslinya lalu reply, atau gabungkan visual dan audio asli lewat dua langkah .sac.");
      }

      if (mode === "webm" && !hasAudio) {
        throw new Error("Mode WebM memerlukan stiker bersuara.");
      }

      if (mode === "png" || (mode === "auto" && !animated && !hasAudio)) {
        const outPngPath = tempPath(this.tmpRoot, `toimg_${token}.png`);
        const png = await this.renderStaticWebpToPngInternal(rawBytes, outPngPath, token);
        return {
          kind: "png",
          filePath: png.filePath,
          wasAnimated: png.wasAnimated,
          cleanup: png.cleanup,
        };
      }

      if (hasAudio && params.audioPath) {
        const keepAlpha = mode === "webm";
        const outPath = tempPath(this.tmpRoot, `tovid_${token}.${keepAlpha ? "webm" : "mp4"}`);
        try {
          if (animated) {
            await this.renderAnimatedWebpVideo(rawBytes, outPath, token, params.audioPath, { keepAlpha });
          } else {
            await this.renderStaticStickerWithAudio(rawBytes, params.audioPath, outPath, token, keepAlpha);
          }
          return {
            kind: keepAlpha ? "webm" : "video",
            filePath: outPath,
            cleanup: () => fs.rmSync(outPath, { force: true }),
          };
        } catch (err) {
          fs.rmSync(outPath, { force: true });
          throw err;
        }
      }

      // Stiker animasi tanpa audio -> render sebagai GIF WhatsApp (MP4 H.264 silent + gifPlayback: true)
      if (animated) {
        const outGifMp4Path = tempPath(this.tmpRoot, `togif_${token}.mp4`);
        try {
          await this.renderAnimatedWebpVideo(rawBytes, outGifMp4Path, token, null, {
            trimBorder: mode !== "video",
          });
          return {
            kind: mode === "video" ? "video" : "gif",
            filePath: outGifMp4Path,
            cleanup: () => fs.rmSync(outGifMp4Path, { force: true }),
          };
        } catch (err) {
          fs.rmSync(outGifMp4Path, { force: true });
          throw err;
        }
      }

      const outPngPath = tempPath(this.tmpRoot, `toimg_${token}.png`);
      const png = await this.renderStaticWebpToPngInternal(rawBytes, outPngPath, token);
      return {
        kind: "png",
        filePath: png.filePath,
        wasAnimated: png.wasAnimated,
        cleanup: png.cleanup,
      };
    }, params.onQueued);

    if (!result) {
      throw new Error("Antrean konversi stiker dibatalkan.");
    }

    this.audit?.record({
      actorId: params.actorId,
      action: "STICKER",
      target: `reverse_${result.kind}`,
      status: "ok",
      severity: "info",
      detail: {
        outputKind: result.kind,
        durationMs: Date.now() - startedAt,
      },
    });

    return result;
  }

  public async createSoundStickerFromVideo(params: {
    readonly actorId: string;
    readonly videoPath: string;
    readonly videoProbe?: MediaProbeSummary;
    readonly resolution?: number;
    readonly packMeta?: StickerExifMetadata;
    readonly cropMode?: StickerCropMode;
    readonly maxDurationSec?: number;
    readonly maxBytes?: number;
    readonly maxFps?: number;
    readonly onQueued?: QueueWaitListener;
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "center";
    const effectiveMaxSec = Math.min(
      this.maxSoundDurationSec,
      Math.max(1, params.maxDurationSec ?? this.maxSoundDurationSec),
    );
    const effectiveMaxBytes = Math.min(
      this.maxSoundStickerBytes,
      Math.max(100 * 1024, params.maxBytes ?? this.maxSoundStickerBytes),
    );
    const effectiveMaxFps =
      params.maxFps !== undefined
        ? Math.min(HARD_MAX_EXPLICIT_FPS, Math.max(1, params.maxFps))
        : undefined;
    const token = crypto.randomBytes(6).toString("hex");
    const stickerPath = tempPath(this.tmpRoot, `ss_vid_${token}.webp`);
    const audioPath = tempPath(this.tmpRoot, `ss_aud_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.heavyQueue.add(async (): Promise<GeneratedSoundStickerResult> => {
        const probe = params.videoProbe ?? await probeMediaFile(params.videoPath, true);
        checkVideoSize(probe.width, probe.height);
        if (!probe.hasVideo) {
          throw new Error("File tidak memiliki stream visual untuk dijadikan stiker.");
        }
        if (!probe.hasAudio) {
          throw new Error(
            "Video ini tidak memiliki suara (mute). Gunakan video bersuara atau gabungkan stiker + audio/VN.",
          );
        }

        const overlapDur =
          probe.videoDurationSec > 0 && probe.audioDurationSec > 0
            ? Math.min(probe.videoDurationSec, probe.audioDurationSec)
            : probe.durationSec;
        const rawDur = overlapDur > 0 ? overlapDur : 5;
        const clipSec = Number(Math.min(effectiveMaxSec, Math.max(0.8, rawDur)).toFixed(3));
        const [, opus] = await waitForMediaPair([
          this.renderAnimatedWebpWithExif(
            params.videoPath,
            stickerPath,
            meta,
            clipSec,
            cropMode,
            probe,
            effectiveMaxBytes,
            effectiveMaxFps,
            params.resolution,
          ),
          this.transcodeAudioToOpus(
            params.videoPath,
            audioPath,
            clipSec,
            { leadMs: SOUND_STICKER_VIDEO_AUDIO_LEAD_MS },
          ),
        ]);

        const soundMeta: StickerExifMetadata = {
          ...meta,
          emojis: meta.emojis && meta.emojis.length > 0 ? meta.emojis : ["🔊"],
          soundSha256: opus.soundSha256,
        };
        const linkedWebp = injectWebpExif(fs.readFileSync(stickerPath), soundMeta, {
          forceAnimatedDurationMs: opus.audioDurationMs,
          syncAnimatedLoopDurationMs: opus.audioDurationMs,
        });
        fs.writeFileSync(stickerPath, linkedWebp);

        return {
          stickerFilePath: stickerPath,
          audioFilePath: audioPath,
          audioSeconds: opus.audioSeconds,
          isAnimated: true,
          cleanup: () => {
            fs.rmSync(stickerPath, { force: true });
            fs.rmSync(audioPath, { force: true });
          },
        };
      }, params.onQueued);

      if (!result) {
        throw new Error("Antrean Sound Sticker dibatalkan.");
      }

      this.audit?.record({
        actorId: params.actorId,
        action: "SOUND_STICKER",
        target: "from_video",
        status: "ok",
        severity: "info",
        detail: {
          audioSeconds: result.audioSeconds,
          durationMs: Date.now() - startedAt,
        },
      });

      return result;
    } catch (err) {
      fs.rmSync(stickerPath, { force: true });
      fs.rmSync(audioPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "SOUND_STICKER",
        target: "from_video",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }

  public async createSoundStickerFromPair(params: {
    readonly actorId: string;
    readonly visualPath: string;
    readonly visualKind: "sticker" | "image" | "video";
    readonly audioInputPath: string;
    readonly packMeta?: StickerExifMetadata;
    readonly cropMode?: StickerCropMode;
    readonly maxDurationSec?: number;
    readonly maxBytes?: number;
    readonly maxFps?: number;
    readonly resolution?: number;
    readonly onQueued?: QueueWaitListener;
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "center";
    const effectiveMaxSec = Math.min(
      this.maxSoundDurationSec,
      Math.max(1, params.maxDurationSec ?? this.maxSoundDurationSec),
    );
    const effectiveMaxBytes = Math.min(
      this.maxSoundStickerBytes,
      Math.max(100 * 1024, params.maxBytes ?? this.maxSoundStickerBytes),
    );
    const effectiveMaxFps =
      params.maxFps !== undefined
        ? Math.min(HARD_MAX_EXPLICIT_FPS, Math.max(1, params.maxFps))
        : undefined;
    const token = crypto.randomBytes(6).toString("hex");
    const stickerPath = tempPath(this.tmpRoot, `ss_pair_${token}.webp`);
    const audioPath = tempPath(this.tmpRoot, `ss_pair_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.heavyQueue.add(async (): Promise<GeneratedSoundStickerResult> => {
        const renderVisualTask = async (): Promise<void> => {
          if (params.visualKind === "sticker") {
            const rawWebp = fs.readFileSync(params.visualPath);
            if (params.resolution !== undefined && !isAnimatedWebp(rawWebp)) {
              await this.renderStaticWebpWithExif(params.visualPath, stickerPath, meta, cropMode, {
                resolution: params.resolution,
                maxBytes: effectiveMaxBytes,
              });
            } else {
              fs.writeFileSync(stickerPath, rawWebp);
            }
          } else if (params.visualKind === "video") {
            const probe = await probeMediaFile(params.visualPath, true);
            await this.renderAnimatedWebpWithExif(
              params.visualPath,
              stickerPath,
              meta,
              effectiveMaxSec,
              cropMode,
              probe,
              effectiveMaxBytes,
              effectiveMaxFps,
              params.resolution,
            );
          } else {
            await this.renderStaticWebpWithExif(params.visualPath, stickerPath, meta, cropMode, {
              ...(params.resolution !== undefined ? { resolution: params.resolution } : {}),
              maxBytes: effectiveMaxBytes,
            });
          }
        };

        const [, opus] = await waitForMediaPair([
          renderVisualTask(),
          this.transcodeAudioToOpus(params.audioInputPath, audioPath, effectiveMaxSec),
        ]);

        const soundMeta: StickerExifMetadata = {
          ...meta,
          emojis: meta.emojis && meta.emojis.length > 0 ? meta.emojis : ["🔊"],
          soundSha256: opus.soundSha256,
        };
        const linkedWebp = injectWebpExif(fs.readFileSync(stickerPath), soundMeta, {
          forceAnimatedDurationMs: opus.audioDurationMs,
        });
        fs.writeFileSync(stickerPath, linkedWebp);

        return {
          stickerFilePath: stickerPath,
          audioFilePath: audioPath,
          audioSeconds: opus.audioSeconds,
          isAnimated: true,
          cleanup: () => {
            fs.rmSync(stickerPath, { force: true });
            fs.rmSync(audioPath, { force: true });
          },
        };
      }, params.onQueued);

      if (!result) {
        throw new Error("Antrean Sound Sticker dibatalkan.");
      }

      this.audit?.record({
        actorId: params.actorId,
        action: "SOUND_STICKER",
        target: "from_pair",
        status: "ok",
        severity: "info",
        detail: {
          visualKind: params.visualKind,
          audioSeconds: result.audioSeconds,
          durationMs: Date.now() - startedAt,
        },
      });

      return result;
    } catch (err) {
      fs.rmSync(stickerPath, { force: true });
      fs.rmSync(audioPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "SOUND_STICKER",
        target: "from_pair",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }

  /**
   * Mengganti metadata EXIF (Pack Name & Author) pada stiker WebP (statis, animasi, maupun Sound Sticker)
   * TANPA melakukan re-encoding visual maupun audio (0% penurunan kualitas).
   */
  public async rewriteStickerMetadata(params: {
    readonly actorId: string;
    readonly stickerPath: string;
    readonly packMeta: StickerExifMetadata;
  }): Promise<RewrittenStickerResult> {
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `wm_${token}.webp`);
    const startedAt = Date.now();

    try {
      const rawWebp = fs.readFileSync(params.stickerPath);
      const existingExif = extractWhatsappExifJson(rawWebp);
      const existingSoundSha =
        typeof existingExif?.["sound-sha256"] === "string" &&
        existingExif["sound-sha256"].trim().length > 0
          ? existingExif["sound-sha256"].trim()
          : null;
      const existingEmojis = Array.isArray(existingExif?.["emojis"])
        ? existingExif["emojis"].filter((e): e is string => typeof e === "string" && e.length > 0)
        : undefined;

      const mergedMeta: StickerExifMetadata = {
        packName: params.packMeta.packName,
        publisher: params.packMeta.publisher,
        ...(existingEmojis && existingEmojis.length > 0 ? { emojis: existingEmojis } : {}),
        ...(existingSoundSha ? { soundSha256: existingSoundSha } : {}),
      };

      const updatedWebp = injectWebpExif(rawWebp, mergedMeta);
      fs.writeFileSync(outPath, updatedWebp);
      const isAnimated = isAnimatedWebp(updatedWebp);

      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: existingSoundSha ? "wm_sound_sticker" : isAnimated ? "wm_animated" : "wm_static",
        status: "ok",
        severity: "info",
        detail: {
          sizeBytes: updatedWebp.length,
          hasSoundSha256: Boolean(existingSoundSha),
          durationMs: Date.now() - startedAt,
        },
      });

      return {
        filePath: outPath,
        isAnimated,
        sizeBytes: updatedWebp.length,
        hasSoundSha256: Boolean(existingSoundSha),
        cleanup: () => fs.rmSync(outPath, { force: true }),
      };
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "wm_failed",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }

  /**
   * Menempelkan teks meme putih ber-outline hitam (atas dan/atau bawah) ke stiker/foto 512x512.
   */
  public async createMemeSticker(params: {
    readonly actorId: string;
    readonly inputPath: string;
    readonly topText?: string;
    readonly bottomText?: string;
    readonly packMeta?: StickerExifMetadata;
  }): Promise<GeneratedStickerResult> {
    const topRaw = (params.topText ?? "").trim();
    const bottomRaw = (params.bottomText ?? "").trim();
    if (!topRaw && !bottomRaw) {
      throw new Error("Masukkan minimal satu teks untuk meme (mis. `.smeme teks atas | teks bawah`).");
    }

    const meta = params.packMeta ?? this.defaultPackMeta;
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `smeme_${token}.webp`);
    const renderedPngPath = tempPath(this.tmpRoot, `smeme_${token}.png`);
    const staticSourcePath = tempPath(this.tmpRoot, `smeme_src_${token}.webp`);
    const topFile = tempPath(this.tmpRoot, `smeme_top_${token}.txt`);
    const bottomFile = tempPath(this.tmpRoot, `smeme_bot_${token}.txt`);
    const startedAt = Date.now();

    try {
      const result = await this.heavyQueue.add(async (): Promise<GeneratedStickerResult> => {
        let effectiveInput = params.inputPath;
        const headerBytes = fs.readFileSync(params.inputPath);
        if (
          headerBytes.length >= 12 &&
          headerBytes.toString("ascii", 0, 4) === "RIFF" &&
          headerBytes.toString("ascii", 8, 12) === "WEBP" &&
          isAnimatedWebp(headerBytes)
        ) {
          fs.writeFileSync(staticSourcePath, extractFirstStaticWebpFrame(headerBytes));
          effectiveInput = staticSourcePath;
        }

        const fontFile = resolveSystemFontFile("bold");
        const fontOpt = fontFile ? `fontfile='${escapeDrawtextPath(fontFile)}':` : "";
        const filters: string[] = [
          "scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos",
          "pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000",
          "format=rgba",
        ];

        const addMemeBand = (raw: string, textFilePath: string, position: "top" | "bottom"): void => {
          const upper = raw.toUpperCase();
          const maxChars = upper.length <= 14 ? 14 : upper.length <= 32 ? 18 : 22;
          const wrapped = wrapStickerText(upper, maxChars, 3);
          const longestLine = Math.max(...wrapped.map((l) => l.length), 1);
          const fontSize =
            longestLine <= 10 && wrapped.length === 1
              ? 56
              : longestLine <= 15 && wrapped.length <= 2
                ? 44
                : 34;

          fs.writeFileSync(textFilePath, wrapped.join("\n"), "utf8");
          const yExpr = position === "top" ? "18" : "h-text_h-18";
          filters.push(
            `drawtext=${fontOpt}expansion=none:textfile='${escapeDrawtextPath(textFilePath)}':fontcolor=white:fontsize=${fontSize}:borderw=4:bordercolor=black:line_spacing=6:text_align=center:x=(w-text_w)/2:y=${yExpr}`,
          );
        };

        if (topRaw) addMemeBand(topRaw, topFile, "top");
        if (bottomRaw) addMemeBand(bottomRaw, bottomFile, "bottom");

        const res = await runMediaProcess("ffmpeg", [
          "-nostdin",
          "-loglevel",
          "error",
          "-threads",
          "2",
          "-y",
          "-i",
          effectiveInput,
          "-frames:v",
          "1",
          "-vf",
          filters.join(","),
          renderedPngPath,
        ]);

        if (res.code !== 0 || !fs.existsSync(renderedPngPath)) {
          throw new Error(res.stderr.trim() || "Gagal merender teks meme ke stiker.");
        }

        const sizeBytes = await this.renderStaticWebpWithExif(renderedPngPath, outPath, meta, "full");
        return {
          filePath: outPath,
          isAnimated: false,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

      if (!result) throw new Error("Antrean stiker meme dibatalkan.");

      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "smeme",
        status: "ok",
        severity: "info",
        detail: { sizeBytes: result.sizeBytes, durationMs: Date.now() - startedAt },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "smeme",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    } finally {
      fs.rmSync(renderedPngPath, { force: true });
      fs.rmSync(staticSourcePath, { force: true });
      fs.rmSync(topFile, { force: true });
      fs.rmSync(bottomFile, { force: true });
    }
  }

  /**
   * Membuat stiker teks transparan (.ttp) 512x512 (putih tebal ber-outline hitam di tengah).
   */
  public async createTextSticker(params: {
    readonly actorId: string;
    readonly text: string;
    readonly packMeta?: StickerExifMetadata;
  }): Promise<GeneratedStickerResult> {
    const cleanText = params.text.trim().slice(0, 180);
    if (!cleanText) {
      throw new Error("Masukkan teks untuk dijadikan stiker (mis. `.ttp halo dunia`).");
    }

    const meta = params.packMeta ?? this.defaultPackMeta;
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `ttp_${token}.webp`);
    const renderedPngPath = tempPath(this.tmpRoot, `ttp_${token}.png`);
    const textFilePath = tempPath(this.tmpRoot, `ttp_${token}.txt`);
    const startedAt = Date.now();

    try {
      const result = await this.lightQueue.add(async (): Promise<GeneratedStickerResult> => {
        const maxChars = cleanText.length <= 16 ? 10 : cleanText.length <= 48 ? 14 : 18;
        const wrapped = wrapStickerText(cleanText, maxChars, 7);
        const longestLine = Math.max(...wrapped.map((l) => l.length), 1);
        const lineCount = Math.max(wrapped.length, 1);

        const widthBoundSize = Math.floor(430 / Math.max(longestLine * 0.62, 1));
        const heightBoundSize = Math.floor(420 / Math.max(lineCount * 1.25, 1));
        const fontSize = Math.max(28, Math.min(96, widthBoundSize, heightBoundSize));

        fs.writeFileSync(textFilePath, wrapped.join("\n"), "utf8");
        const fontFile = resolveSystemFontFile("bold");
        const fontOpt = fontFile ? `fontfile='${escapeDrawtextPath(fontFile)}':` : "";
        const filter = [
          "format=rgba",
          `drawtext=${fontOpt}expansion=none:textfile='${escapeDrawtextPath(textFilePath)}':fontcolor=white:fontsize=${fontSize}:borderw=5:bordercolor=black:line_spacing=10:text_align=center:x=(w-text_w)/2:y=(h-text_h)/2`,
        ].join(",");

        const res = await runMediaProcess("ffmpeg", [
          "-nostdin",
          "-loglevel",
          "error",
          "-threads",
          "2",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black@0.0:s=512x512:d=1",
          "-frames:v",
          "1",
          "-vf",
          filter,
          renderedPngPath,
        ]);

        if (res.code !== 0 || !fs.existsSync(renderedPngPath)) {
          throw new Error(res.stderr.trim() || "Gagal merender stiker teks (.ttp).");
        }

        const sizeBytes = await this.renderStaticWebpWithExif(renderedPngPath, outPath, meta, "full");
        return {
          filePath: outPath,
          isAnimated: false,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

      if (!result) throw new Error("Antrean stiker teks dibatalkan.");

      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "ttp",
        status: "ok",
        severity: "info",
        detail: { sizeBytes: result.sizeBytes, durationMs: Date.now() - startedAt },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "ttp",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    } finally {
      fs.rmSync(renderedPngPath, { force: true });
      fs.rmSync(textFilePath, { force: true });
    }
  }

  /**
   * Membuat stiker Quote Chat (.qc) bergaya bubble chat WhatsApp lengkap dengan avatar bulat,
   * nama pengirim berwarna, ekor bubble, teks pesan, dan jam WIB.
   */
  public async createQuoteChatSticker(params: {
    readonly actorId: string;
    readonly senderName: string;
    readonly text: string;
    readonly avatarUrl?: string | null;
    readonly theme?: "dark" | "light";
    readonly timeLabel?: string;
    readonly packMeta?: StickerExifMetadata;
  }): Promise<GeneratedStickerResult> {
    const cleanText = params.text.trim().slice(0, 280);
    if (!cleanText) {
      throw new Error("Masukkan atau reply pesan teks untuk dijadikan stiker Quote Chat (`.qc`).");
    }

    const cleanName = (params.senderName.trim() || "User").slice(0, 32);
    const isLight = params.theme === "light";
    const meta = params.packMeta ?? this.defaultPackMeta;
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `qc_${token}.webp`);
    const startedAt = Date.now();

    const timeLabel =
      params.timeLabel ??
      new Intl.DateTimeFormat("id-ID", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: "Asia/Jakarta",
      }).format(new Date());

    try {
      const result = await this.lightQueue.add(async (): Promise<GeneratedStickerResult> => {
        let avatarDataUri: string | null = null;
        if (params.avatarUrl) {
          const avatar = tempPath(this.tmpRoot, `qc_avatar_${token}.jpg`);
          try {
            if (await streamHttpDownload({
              url: params.avatarUrl, destPath: avatar, maxBytes: 5 * 1024 * 1024, timeoutMs: 5_000,
            })) {
              const thumb = await sharp(avatar, { limitInputPixels: 12_000_000 })
                .resize(144, 144, { fit: "cover" })
                .jpeg({ quality: 82 })
                .toBuffer();
              avatarDataUri = `data:image/jpeg;base64,${thumb.toString("base64")}`;
            }
          } catch {
            // Foto profil opsional. Gunakan inisial bila foto tidak aman atau tidak tersedia.
          } finally {
            await fs.promises.rm(avatar, { force: true });
          }
        }

        const fontSize = cleanText.length <= 45 ? 34 : cleanText.length <= 130 ? 28 : 23;
        const nameFontSize = 27;
        const timeFontSize = 20;
        const lineHeight = Math.round(fontSize * 1.28);

        const avatarSize = 90;
        const tailWidth = 18;
        const avatarToTailGap = 8;
        const padLeft = 22;
        const padRight = 20;
        const padTop = 18;
        const padBottom = 18;
        const nameBlockHeight = 36;
        const maxBubbleWidth = 374;
        const maxContentWidth = maxBubbleWidth - padLeft - padRight;

        const maxChars = Math.max(12, Math.floor(maxContentWidth / (fontSize * 0.56)));
        const wrappedLines = wrapStickerText(cleanText, maxChars, 9);
        const lines = wrappedLines.length > 0 ? wrappedLines : [cleanText];

        const timeWidth = estimateSvgTextWidth(timeLabel, timeFontSize, false);
        const timeGap = 16;
        const nameWidth = estimateSvgTextWidth(cleanName, nameFontSize, true);

        const lineWidths = lines.map((l) => estimateSvgTextWidth(l, fontSize, false));
        const maxLineWidth = Math.max(...lineWidths, 1);
        const lastLineWidth = lineWidths[lineWidths.length - 1] ?? 0;

        // Seperti WhatsApp asli: taruh jam sebaris di kanan teks terakhir bila masih muat!
        const inlineTimeFits = lastLineWidth + timeGap + timeWidth <= maxContentWidth;
        const requiredContentWidth = Math.max(
          nameWidth + 6,
          maxLineWidth,
          inlineTimeFits ? lastLineWidth + timeGap + timeWidth : timeWidth,
          120,
        );

        const bubbleWidth = Math.min(
          maxBubbleWidth,
          Math.max(168, requiredContentWidth + padLeft + padRight),
        );
        const extraTimeRow = inlineTimeFits ? 0 : 26;
        const bubbleHeight = Math.min(
          476,
          Math.max(106, padTop + nameBlockHeight + lines.length * lineHeight + extraTimeRow + padBottom),
        );

        const totalGroupWidth = avatarSize + avatarToTailGap + tailWidth + bubbleWidth;
        const groupStartX = Math.max(8, Math.round((512 - totalGroupWidth) / 2));
        const avatarX = groupStartX;
        const bubbleX = avatarX + avatarSize + avatarToTailGap + tailWidth;
        const bubbleY = Math.round((512 - bubbleHeight) / 2);
        const avatarY = bubbleY + 2;
        const avatarCx = avatarX + avatarSize / 2;
        const avatarCy = avatarY + avatarSize / 2;

        const bubbleFill = isLight ? "#FFFFFF" : "#202C33";
        const textColor = isLight ? "#111B21" : "#E9EDEF";
        const timeColor = isLight ? "#667781" : "#8696A0";
        const nameColor = pickWhatsAppNameColor(cleanName, isLight);
        const avatarBgColor = pickWhatsAppNameColor(`${cleanName}:bg`, false);
        const initials = extractAvatarInitials(cleanName);

        const textStartX = bubbleX + padLeft;
        const nameY = bubbleY + padTop + 22;
        const firstLineY = bubbleY + padTop + nameBlockHeight + Math.round(fontSize * 0.82);
        const timeX = bubbleX + bubbleWidth - padRight + 4;
        const timeY = inlineTimeFits
          ? firstLineY + (lines.length - 1) * lineHeight + 5
          : bubbleY + bubbleHeight - padBottom + 2;

        const tspans = lines
          .map(
            (line, idx) =>
              `<tspan x="${textStartX}" dy="${idx === 0 ? 0 : lineHeight}">${escapeXml(line)}</tspan>`,
          )
          .join("");

        const bubblePath = buildWhatsAppBubblePath({
          x: bubbleX,
          y: bubbleY,
          width: bubbleWidth,
          height: bubbleHeight,
          radius: 22,
          tailWidth,
          tailHeight: 26,
        });

        const avatarMarkup = avatarDataUri
          ? `<image href="${avatarDataUri}" x="${avatarX}" y="${avatarY}" width="${avatarSize}" height="${avatarSize}" clip-path="url(#avatarClip)" preserveAspectRatio="xMidYMid slice"/>`
          : `<circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarSize / 2}" fill="${avatarBgColor}"/>
             <text x="${avatarCx}" y="${avatarCy + 11}" text-anchor="middle" font-family="Noto Sans, Liberation Sans, DejaVu Sans, Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, sans-serif" font-size="34" font-weight="700" fill="#FFFFFF">${escapeXml(initials)}</text>`;

        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
  <defs>
    <clipPath id="avatarClip">
      <circle cx="${avatarCx}" cy="${avatarCy}" r="${avatarSize / 2}"/>
    </clipPath>
    <filter id="bubbleShadow" x="-15%" y="-15%" width="130%" height="130%">
      <feDropShadow dx="0" dy="2" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.28"/>
    </filter>
  </defs>
  ${avatarMarkup}
  <path d="${bubblePath}" fill="${bubbleFill}" filter="url(#bubbleShadow)"/>
  <text x="${textStartX}" y="${nameY}" font-family="Noto Sans, Liberation Sans, DejaVu Sans, Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, sans-serif" font-size="${nameFontSize}" font-weight="700" fill="${nameColor}">${escapeXml(cleanName)}</text>
  <text x="${textStartX}" y="${firstLineY}" font-family="Noto Sans, Liberation Sans, DejaVu Sans, Noto Color Emoji, Apple Color Emoji, Segoe UI Emoji, sans-serif" font-size="${fontSize}" font-weight="400" fill="${textColor}">${tspans}</text>
  <text x="${timeX}" y="${timeY}" text-anchor="end" font-family="Noto Sans, Liberation Sans, DejaVu Sans, sans-serif" font-size="${timeFontSize}" font-weight="400" fill="${timeColor}">${escapeXml(timeLabel)}</text>
</svg>`;

        let webpBytes = await sharp(Buffer.from(svg, "utf8"))
          .webp({ quality: 88, effort: 4 })
          .toBuffer();

        if (webpBytes.length > MAX_STATIC_STICKER_BYTES) {
          webpBytes = await sharp(Buffer.from(svg, "utf8"))
            .webp({ quality: 68, effort: 4 })
            .toBuffer();
        }

        const withExif = injectWebpExif(webpBytes, meta);
        fs.writeFileSync(outPath, withExif);

        return {
          filePath: outPath,
          isAnimated: false,
          sizeBytes: withExif.length,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

      if (!result) throw new Error("Antrean stiker Quote Chat dibatalkan.");

      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "qc",
        status: "ok",
        severity: "info",
        detail: {
          theme: params.theme ?? "dark",
          sizeBytes: result.sizeBytes,
          durationMs: Date.now() - startedAt,
        },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "STICKER",
        target: "qc",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }

  /**
   * Mengekstrak / mengonversi video, audio, VN, atau audio Sound Sticker menjadi file MP3 (192 kbps).
   */
  public async convertMediaToMp3(params: {
    readonly actorId: string;
    readonly inputPath: string;
  }): Promise<ConvertedAudioResult> {
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `audio_${token}.mp3`);
    const startedAt = Date.now();

    try {
      const result = await this.heavyQueue.add(async (): Promise<ConvertedAudioResult> => {
        const probe = await probeMediaFile(params.inputPath);
        if (!probe.hasAudio) {
          throw new Error("Media ini tidak memiliki trek suara (bisu/mute).");
        }

        const res = await runMediaProcess(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-threads",
            "2",
            "-y",
            "-i",
            params.inputPath,
            "-vn",
            "-map",
            "0:a:0",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "192k",
            "-ar",
            "44100",
            outPath,
          ],
          90_000,
        );

        if (res.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
          throw new Error(res.stderr.trim() || "Gagal mengonversi media ke format MP3.");
        }

        const sizeBytes = fs.statSync(outPath).size;
        return {
          filePath: outPath,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

      if (!result) throw new Error("Antrean konversi MP3 dibatalkan.");

      this.audit?.record({
        actorId: params.actorId,
        action: "MEDIA",
        target: "tomp3",
        status: "ok",
        severity: "info",
        detail: { sizeBytes: result.sizeBytes, durationMs: Date.now() - startedAt },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "MEDIA",
        target: "tomp3",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }

  /**
   * Mengonversi audio, video, atau audio Sound Sticker menjadi Voice Note WhatsApp (Ogg Opus mono 48 kHz).
   */
  public async convertMediaToVoiceNote(params: {
    readonly actorId: string;
    readonly inputPath: string;
  }): Promise<ConvertedAudioResult> {
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = tempPath(this.tmpRoot, `vn_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.heavyQueue.add(async (): Promise<ConvertedAudioResult> => {
        const probe = await probeMediaFile(params.inputPath);
        if (!probe.hasAudio) {
          throw new Error("Media ini tidak memiliki trek suara (bisu/mute).");
        }

        const res = await runMediaProcess(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-threads",
            "2",
            "-y",
            "-i",
            params.inputPath,
            "-vn",
            "-map",
            "0:a:0",
            "-c:a",
            "libopus",
            "-b:a",
            "48k",
            "-vbr",
            "on",
            "-ac",
            "1",
            "-ar",
            "48000",
            "-f",
            "ogg",
            outPath,
          ],
          90_000,
        );

        if (res.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
          throw new Error(res.stderr.trim() || "Gagal mengonversi media ke Voice Note (Ogg Opus).");
        }

        const sizeBytes = fs.statSync(outPath).size;
        return {
          filePath: outPath,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

      if (!result) throw new Error("Antrean konversi Voice Note dibatalkan.");

      this.audit?.record({
        actorId: params.actorId,
        action: "MEDIA",
        target: "tovn",
        status: "ok",
        severity: "info",
        detail: { sizeBytes: result.sizeBytes, durationMs: Date.now() - startedAt },
      });

      return result;
    } catch (err) {
      fs.rmSync(outPath, { force: true });
      if (err instanceof JobCancelledError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.actorId,
        action: "MEDIA",
        target: "tovn",
        status: "failed",
        severity: "error",
        detail: { err: msg, durationMs: Date.now() - startedAt },
      });
      throw err;
    }
  }
}
