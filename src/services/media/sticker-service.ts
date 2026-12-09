import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import PQueue from "p-queue";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AuditService } from "../audit/audit-service.js";
import { hasSystemBinary } from "../downloader/ytdlp-runner.js";
import type { QueueSnapshot } from "../health/health-service.js";
import {
  compositeRgbaFrameOntoCanvas,
  disposeRgbaCanvasRect,
  extractAnimatedWebpFrames,
  extractFirstStaticWebpFrame,
  extractWhatsappExifJson,
  flattenRgbaCanvasToRgb24,
  injectWebpExif,
  isAnimatedWebp,
  type ExtractedWebpAnimation,
  type StickerExifMetadata,
} from "./webp-exif.js";

const MAX_STATIC_STICKER_BYTES = 95 * 1024; // Strictly < 100,000 decimal bytes WA validator limit
const MAX_ANIMATED_STICKER_BYTES = 460 * 1024; // 471,040 bytes — strictly < 500,000 decimal bytes WA validator limit!
const MAX_PIXEL_DIMENSION = 4_096;
const MAX_STICKER_DURATION_SEC = 8;
export const MAX_SOUND_DURATION_SEC = 10;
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
    const child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!child.killed) child.kill("SIGKILL");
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
      resolve({ code, stdout, stderr, timedOut });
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

export async function probeMediaFile(filePath: string): Promise<MediaProbeSummary> {
  const res = await runMediaProcess(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,codec_name,width,height,duration,avg_frame_rate:stream_tags=alpha_mode",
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
    if (s.codec_type === "video") {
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
): string {
  const stages: string[] = [];
  if (fps && fps > 0) {
    stages.push("setpts=PTS-STARTPTS", `fps=${fps}:start_time=0:round=zero`);
  }

  const clampedDetail = Math.max(128, Math.min(512, Math.floor(detailScale / 2) * 2));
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

function findAnimationContentBounds(animation: ExtractedWebpAnimation, rgbaPaths: readonly string[]) {
  const { canvasWidth, canvasHeight, frames } = animation;
  let left = canvasWidth;
  let top = canvasHeight;
  let right = 0;
  let bottom = 0;

  for (const [index, frame] of frames.entries()) {
    if (frame.x >= left && frame.y >= top
        && frame.x + frame.width <= right && frame.y + frame.height <= bottom) continue;
    const rgba = fs.readFileSync(rgbaPaths[index]!);
    for (let y = 0; y < frame.height; y++) {
      for (let x = 0; x < frame.width; x++) {
        // Ignore faint resampling artifacts on otherwise transparent edges.
        if ((rgba[(y * frame.width + x) * 4 + 3] ?? 0) <= 8) continue;
        left = Math.min(left, frame.x + x);
        top = Math.min(top, frame.y + y);
        right = Math.max(right, frame.x + x + 1);
        bottom = Math.max(bottom, frame.y + y + 1);
      }
    }

    if (left === 0 && top === 0 && right === canvasWidth && bottom === canvasHeight) return null;
  }

  if (right <= left || bottom <= top) return null;
  return { left, top, width: right - left, height: bottom - top };
}

export class StickerService {
  private readonly queue = new PQueue({ concurrency: 1 });
  private readonly tmpRoot: string;

  constructor(
    private readonly env: AppEnv,
    private readonly logger: Logger,
    private readonly audit?: AuditService,
  ) {
    this.tmpRoot = path.resolve(path.dirname(path.resolve(env.dbPath)), "tmp");
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  public getQueueStats(): QueueSnapshot {
    return {
      name: "Sticker",
      running: this.queue.pending,
      queued: this.queue.size,
    };
  }

  public get defaultPackMeta(): StickerExifMetadata {
    return {
      packName: this.env.stickerPackName,
      publisher: this.env.stickerAuthor,
    };
  }

  public async hasAudioStream(filePath: string): Promise<boolean> {
    try {
      const probe = await probeMediaFile(filePath);
      return probe.hasAudio;
    } catch {
      return false;
    }
  }

  private async renderStaticWebpWithExif(
    inputPath: string,
    outPath: string,
    meta: StickerExifMetadata,
    cropMode: StickerCropMode = "center",
  ): Promise<number> {
    const qualities = [80, 62, 45, 30];
    const rawWebpPath = `${outPath}.raw.webp`;
    const filter = buildStickerVideoFilter(cropMode);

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
          "4",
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
        if (withExif.length <= MAX_STATIC_STICKER_BYTES || q === qualities.at(-1)) {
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
  ): Promise<number> {
    // Kurangi detail sebelum FPS agar gerakan tetap halus tanpa memotong durasi audio.
    const profiles = soundVideo
      ? [
          { fps: 24, q: 42, dur: maxSeconds, detail: 448 },
          { fps: 24, q: 28, dur: maxSeconds, detail: 320 },
          { fps: 24, q: 16, dur: maxSeconds, detail: 224 },
          { fps: 20, q: 10, dur: maxSeconds, detail: 160 },
          { fps: 15, q: 8, dur: maxSeconds, detail: 128 },
          { fps: 12, q: 5, dur: maxSeconds, detail: 128 },
          { fps: 8, q: 4, dur: maxSeconds, detail: 128 },
        ]
      : maxSeconds > 7
        ? [
            { fps: 15, q: 38, dur: maxSeconds, detail: 448 },
            { fps: 12, q: 32, dur: maxSeconds, detail: 384 },
            { fps: 12, q: 24, dur: maxSeconds, detail: 320 },
            { fps: 10, q: 18, dur: maxSeconds, detail: 272 },
            { fps: 8, q: 14, dur: maxSeconds, detail: 224 },
            { fps: 6, q: 10, dur: maxSeconds, detail: 176 },
            { fps: 5, q: 6, dur: maxSeconds, detail: 144 },
          ]
        : [
            { fps: 15, q: 48, dur: maxSeconds, detail: 512 },
            { fps: 15, q: 36, dur: maxSeconds, detail: 416 },
            { fps: 12, q: 28, dur: maxSeconds, detail: 352 },
            { fps: 10, q: 20, dur: maxSeconds, detail: 288 },
            { fps: 8, q: 14, dur: maxSeconds, detail: 224 },
            { fps: 6, q: 8, dur: maxSeconds, detail: 160 },
          ];
    const rawWebpPath = `${outPath}.anim.webp`;

    try {
      for (let i = 0; i < profiles.length; i++) {
        const p = profiles[i]!;
        const sourceFps = soundVideo?.videoFps || p.fps;
        const filter = buildStickerVideoFilter(cropMode, Math.min(p.fps, sourceFps), p.detail);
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
          60_000,
        );

        if (res.code !== 0 || !fs.existsSync(rawWebpPath)) {
          throw new Error(res.stderr.trim() || "ffmpeg gagal membuat WebP animasi.");
        }

        const withExif = injectWebpExif(fs.readFileSync(rawWebpPath), meta);
        fs.writeFileSync(outPath, withExif);
        if (withExif.length <= MAX_ANIMATED_STICKER_BYTES || i === profiles.length - 1) {
          return withExif.length;
        }

        // Lompati hanya 1-2 tingkat bila ukuran masih sangat jauh (> 2.3x batas, mis. video noise ekstrem),
        // sehingga video normal tetap mendapatkan 12-15 FPS yang mulus.
        if (withExif.length > MAX_ANIMATED_STICKER_BYTES * 2.3 && i + 2 < profiles.length) {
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
    maxSeconds: number = MAX_SOUND_DURATION_SEC,
    audioLeadMs: number = 0,
  ): Promise<{
    readonly audioSeconds: number;
    readonly audioDurationMs: number;
    readonly soundSha256: string;
  }> {
    const maxAudioBytes = 950_000;
    const bitrates = ["32k", "24k", "16k"] as const;
    const safeCapSec = Number(
      Math.min(MAX_SOUND_DURATION_SEC, Math.max(0.5, maxSeconds)).toFixed(3),
    );
    // Aktifkan pre-lead hanya bila klip >= 1.2 detik agar klip super pendek tidak terpotong
    const effectiveLeadSec =
      audioLeadMs > 0 && safeCapSec >= 1.2
        ? Number(Math.min(0.18, audioLeadMs / 1000).toFixed(3))
        : 0;

    const audioFilterChain = [
      "aresample=48000:async=1:first_pts=0",
      ...(effectiveLeadSec > 0
        ? [`atrim=start=${effectiveLeadSec}:duration=${safeCapSec}`, "asetpts=PTS-STARTPTS"]
        : [`atrim=start=0:duration=${safeCapSec}`, "asetpts=PTS-STARTPTS"]),
      "afade=t=in:st=0:d=0.003",
      `apad=whole_dur=${safeCapSec}`,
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
          probe && probe.durationSec > 0 ? Math.min(MAX_SOUND_DURATION_SEC, probe.durationSec) : safeCapSec;
        const audioDurationMs = Math.max(
          500,
          Math.min(MAX_SOUND_DURATION_SEC * 1000, Math.round(measuredSec * 1000)),
        );
        // Batas maksimal durasi Sound Sticker: 1..10 detik (<= 10.000 ms)
        const audioSeconds = Math.max(
          1,
          Math.min(MAX_SOUND_DURATION_SEC, Math.round(measuredSec)),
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
    readonly packMeta?: StickerExifMetadata;
    readonly cropMode?: StickerCropMode;
  }): Promise<GeneratedStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "full";
    const token = crypto.randomBytes(6).toString("hex");
    const outPath = path.join(this.tmpRoot, `stk_${token}.webp`);
    const startedAt = Date.now();

    try {
      const result = await this.queue.add(async (): Promise<GeneratedStickerResult> => {
        const probe = await probeMediaFile(params.inputPath);
        if (!probe.hasVideo) {
          throw new Error("File tidak memiliki frame gambar atau video.");
        }

        const isAnimated = Boolean(params.forceAnimated) || probe.durationSec > 0.15;
        const clipSec = isAnimated
          ? Number(Math.min(MAX_STICKER_DURATION_SEC, Math.max(0.5, probe.durationSec || 5)).toFixed(2))
          : MAX_STICKER_DURATION_SEC;
        const sizeBytes = isAnimated
          ? await this.renderAnimatedWebpWithExif(params.inputPath, outPath, meta, clipSec, cropMode)
          : await this.renderStaticWebpWithExif(params.inputPath, outPath, meta, cropMode);

        return {
          filePath: outPath,
          isAnimated,
          sizeBytes,
          cleanup: () => fs.rmSync(outPath, { force: true }),
        };
      });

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
    const frameWebpPath = path.join(this.tmpRoot, `toimg_frame_${token}.webp`);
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
      path.join(this.tmpRoot, `toimg_still_${token}.png`),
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
    const extracted = extractAnimatedWebpFrames(rawWebpBytes, 240);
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

    const workDir = path.join(this.tmpRoot, `anim_${token}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      const frameCount = extracted.frames.length;
      const webpPaths: string[] = [];
      const rawRgbaPaths: string[] = [];

      for (let i = 0; i < frameCount; i++) {
        const wPath = path.join(workDir, `f_${i}.webp`);
        const rPath = path.join(workDir, `f_${i}.raw`);
        fs.writeFileSync(wPath, extracted.frames[i]!.webpBytes);
        webpPaths.push(wPath);
        rawRgbaPaths.push(rPath);
      }

      // Decode frame WebP ke raw RGBA secara batch (24 frame per proses ffmpeg agar sangat cepat)
      const batchSize = 24;
      for (let start = 0; start < frameCount; start += batchSize) {
        const end = Math.min(start + batchSize, frameCount);
        const batchArgs: string[] = ["-nostdin", "-loglevel", "error", "-threads", "2", "-y"];
        for (let i = start; i < end; i++) {
          batchArgs.push("-i", webpPaths[i]!);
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
            rawRgbaPaths[i]!,
          );
        }
        const decRes = await runMediaProcess("ffmpeg", batchArgs, 30_000);
        if (decRes.code !== 0) {
          throw new Error(decRes.stderr.trim() || "Gagal mendekode frame stiker animasi WebP.");
        }
      }

      // GIF playback uses H.264. Trim transparent outer margins shared by every frame
      // before the alpha channel is replaced with the matte color.
      const bounds = trimBorder ? findAnimationContentBounds(extracted, rawRgbaPaths) : null;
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
        targetTotalMs = Math.max(animLoopMs, Math.min(15_000, audioMs + 150));
      }

      // Use the shortest frame delay so merged or held frames do not lower the export rate.
      const shortestFrameMs = Math.min(...extracted.frames.map((frame) => frame.durationMs));
      const fps = Math.min(24, Math.max(15, Math.round(1_000 / shortestFrameMs)));
      const tickMs = 1_000 / fps;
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

        const timer = setTimeout(() => {
          child.kill("SIGTERM");
          reject(new Error("Waktu konversi video dari stiker animasi habis."));
        }, 45_000);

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
          if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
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
            for (let i = 0; i < frameCount; i++) {
              if (stdinBroken || !child.stdin.writable) break outer;
              const metaFrame = extracted.frames[i]!;
              const rawFrame = fs.readFileSync(rawRgbaPaths[i]!);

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
          if (!child.stdin.destroyed) child.stdin.destroy();
          reject(err);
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
    const outPngPath = path.join(this.tmpRoot, `toimg_${token}.png`);

    const result = await this.queue.add(async () => {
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
  }): Promise<ConvertedStickerOutput> {
    const mode = params.mode ?? "auto";
    const token = crypto.randomBytes(6).toString("hex");
    const startedAt = Date.now();

    const result = await this.queue.add(async (): Promise<ConvertedStickerOutput> => {
      if (mode === "mp3") {
        if (!params.audioPath) {
          throw new Error("Stiker ini tidak memiliki suara untuk diekstrak ke MP3.");
        }
        const outMp3Path = path.join(this.tmpRoot, `tomp3_${token}.mp3`);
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
        const outPngPath = path.join(this.tmpRoot, `toimg_${token}.png`);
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
        const outPath = path.join(this.tmpRoot, `tovid_${token}.${keepAlpha ? "webm" : "mp4"}`);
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
        const outGifMp4Path = path.join(this.tmpRoot, `togif_${token}.mp4`);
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

      const outPngPath = path.join(this.tmpRoot, `toimg_${token}.png`);
      const png = await this.renderStaticWebpToPngInternal(rawBytes, outPngPath, token);
      return {
        kind: "png",
        filePath: png.filePath,
        wasAnimated: png.wasAnimated,
        cleanup: png.cleanup,
      };
    });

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
    readonly packMeta?: StickerExifMetadata;
    readonly cropMode?: StickerCropMode;
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "center";
    const token = crypto.randomBytes(6).toString("hex");
    const stickerPath = path.join(this.tmpRoot, `ss_vid_${token}.webp`);
    const audioPath = path.join(this.tmpRoot, `ss_aud_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.queue.add(async (): Promise<GeneratedSoundStickerResult> => {
        const probe = await probeMediaFile(params.videoPath);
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
        const clipSec = Number(Math.min(MAX_SOUND_DURATION_SEC, Math.max(0.8, rawDur)).toFixed(3));
        const [, opus] = await Promise.all([
          this.renderAnimatedWebpWithExif(params.videoPath, stickerPath, meta, clipSec, cropMode, probe),
          this.transcodeAudioToOpus(
            params.videoPath,
            audioPath,
            clipSec,
            SOUND_STICKER_VIDEO_AUDIO_LEAD_MS,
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
      });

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
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const cropMode = params.cropMode ?? "center";
    const token = crypto.randomBytes(6).toString("hex");
    const stickerPath = path.join(this.tmpRoot, `ss_pair_${token}.webp`);
    const audioPath = path.join(this.tmpRoot, `ss_pair_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.queue.add(async (): Promise<GeneratedSoundStickerResult> => {
        const renderVisualTask = async (): Promise<void> => {
          if (params.visualKind === "sticker") {
            const rawWebp = fs.readFileSync(params.visualPath);
            fs.writeFileSync(stickerPath, rawWebp);
          } else if (params.visualKind === "video") {
            const probe = await probeMediaFile(params.visualPath);
            await this.renderAnimatedWebpWithExif(
              params.visualPath,
              stickerPath,
              meta,
              MAX_SOUND_DURATION_SEC,
              cropMode,
              probe,
            );
          } else {
            await this.renderStaticWebpWithExif(params.visualPath, stickerPath, meta, cropMode);
          }
        };

        const [, opus] = await Promise.all([
          renderVisualTask(),
          this.transcodeAudioToOpus(params.audioInputPath, audioPath),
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
      });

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
}
