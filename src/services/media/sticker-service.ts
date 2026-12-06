import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import PQueue from "p-queue";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AuditService } from "../audit/audit-service.js";
import { hasSystemBinary } from "../downloader/ytdlp-runner.js";
import type { QueueSnapshot } from "../health/health-service.js";
import {
  extractFirstStaticWebpFrame,
  injectWebpExif,
  isAnimatedWebp,
  type StickerExifMetadata,
} from "./webp-exif.js";

const MAX_STATIC_STICKER_BYTES = 98 * 1024; // < 100 KB official WA limit
const MAX_ANIMATED_STICKER_BYTES = 490 * 1024; // < 500 KB official WA limit
const MAX_PIXEL_DIMENSION = 4_096;
const MAX_STICKER_DURATION_SEC = 8;
const MAX_SOUND_DURATION_SEC = 8;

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
  readonly width: number;
  readonly height: number;
  readonly durationSec: number;
}

export async function probeMediaFile(filePath: string): Promise<MediaProbeSummary> {
  const res = await runMediaProcess(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,width,height",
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
    streams?: Array<{ codec_type?: string; width?: number; height?: number }>;
    format?: { duration?: string | number };
  };

  let hasVideo = false;
  let hasAudio = false;
  let width = 0;
  let height = 0;

  for (const s of parsed.streams ?? []) {
    if (s.codec_type === "video") {
      hasVideo = true;
      width = Math.max(width, Number(s.width ?? 0));
      height = Math.max(height, Number(s.height ?? 0));
    } else if (s.codec_type === "audio") {
      hasAudio = true;
    }
  }

  const rawDur = Number(parsed.format?.duration ?? 0);
  const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 0;

  if (width > MAX_PIXEL_DIMENSION || height > MAX_PIXEL_DIMENSION) {
    throw new Error(
      `Resolusi media terlalu ekstrem (${width}x${height}). Maksimal ${MAX_PIXEL_DIMENSION}x${MAX_PIXEL_DIMENSION}px.`,
    );
  }

  return { hasVideo, hasAudio, width, height, durationSec };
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

  private async renderStaticWebpWithExif(
    inputPath: string,
    outPath: string,
    meta: StickerExifMetadata,
  ): Promise<number> {
    const qualities = [80, 62, 45, 30];
    const rawWebpPath = `${outPath}.raw.webp`;

    try {
      for (const q of qualities) {
        const filter =
          "scale=512:512:flags=lanczos:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000";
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
  ): Promise<number> {
    const profiles = [
      { fps: 15, q: 55, dim: 512, dur: maxSeconds },
      { fps: 12, q: 38, dim: 512, dur: Math.min(maxSeconds, 6) },
      { fps: 10, q: 25, dim: 448, dur: Math.min(maxSeconds, 5) },
    ];
    const rawWebpPath = `${outPath}.anim.webp`;

    try {
      for (const p of profiles) {
        const filter = `fps=${p.fps},scale=${p.dim}:${p.dim}:flags=lanczos:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=#00000000`;
        const res = await runMediaProcess(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            "-threads",
            "2",
            "-y",
            "-t",
            String(p.dur),
            "-i",
            inputPath,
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
        if (withExif.length <= MAX_ANIMATED_STICKER_BYTES || p === profiles.at(-1)) {
          return withExif.length;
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
  ): Promise<number> {
    const res = await runMediaProcess("ffmpeg", [
      "-nostdin",
      "-loglevel",
      "error",
      "-threads",
      "2",
      "-y",
      "-t",
      String(maxSeconds),
      "-i",
      inputPath,
      "-vn",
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
    ]);

    if (res.code !== 0 || !fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
      throw new Error(
        res.stderr.trim() || "Gagal mengekstrak audio Ogg Opus (pastikan video/audio memiliki suara).",
      );
    }

    const probe = await probeMediaFile(outPath).catch(() => null);
    return Math.max(1, Math.min(maxSeconds, Math.round(probe?.durationSec || 3)));
  }

  public async createSticker(params: {
    readonly actorId: string;
    readonly inputPath: string;
    readonly forceAnimated?: boolean;
    readonly packMeta?: StickerExifMetadata;
  }): Promise<GeneratedStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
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
        const sizeBytes = isAnimated
          ? await this.renderAnimatedWebpWithExif(params.inputPath, outPath, meta)
          : await this.renderStaticWebpWithExif(params.inputPath, outPath, meta);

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

  public async convertStickerToPng(params: {
    readonly actorId: string;
    readonly stickerPath: string;
  }): Promise<{ readonly filePath: string; readonly wasAnimated: boolean; cleanup(): void }> {
    const token = crypto.randomBytes(6).toString("hex");
    const frameWebpPath = path.join(this.tmpRoot, `toimg_frame_${token}.webp`);
    const outPngPath = path.join(this.tmpRoot, `toimg_${token}.png`);

    try {
      const result = await this.queue.add(async () => {
        const rawBytes = fs.readFileSync(params.stickerPath);
        const animated = isAnimatedWebp(rawBytes);
        const decodeSourceBytes = animated ? extractFirstStaticWebpFrame(rawBytes) : rawBytes;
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
      });

      if (!result) {
        throw new Error("Antrean konversi stiker dibatalkan.");
      }

      return result;
    } finally {
      fs.rmSync(frameWebpPath, { force: true });
    }
  }

  public async createSoundStickerFromVideo(params: {
    readonly actorId: string;
    readonly videoPath: string;
    readonly packMeta?: StickerExifMetadata;
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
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

        const clipSec = Math.min(MAX_SOUND_DURATION_SEC, Math.max(1, Math.ceil(probe.durationSec || 5)));
        await this.renderAnimatedWebpWithExif(params.videoPath, stickerPath, meta, clipSec);
        const audioSeconds = await this.transcodeAudioToOpus(params.videoPath, audioPath, clipSec);

        return {
          stickerFilePath: stickerPath,
          audioFilePath: audioPath,
          audioSeconds,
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
  }): Promise<GeneratedSoundStickerResult> {
    const meta = params.packMeta ?? this.defaultPackMeta;
    const token = crypto.randomBytes(6).toString("hex");
    const stickerPath = path.join(this.tmpRoot, `ss_pair_${token}.webp`);
    const audioPath = path.join(this.tmpRoot, `ss_pair_${token}.ogg`);
    const startedAt = Date.now();

    try {
      const result = await this.queue.add(async (): Promise<GeneratedSoundStickerResult> => {
        let isAnimated = false;

        if (params.visualKind === "sticker") {
          const rawWebp = fs.readFileSync(params.visualPath);
          isAnimated = isAnimatedWebp(rawWebp);
          const withExif = injectWebpExif(rawWebp, meta);
          fs.writeFileSync(stickerPath, withExif);
        } else if (params.visualKind === "video") {
          isAnimated = true;
          await this.renderAnimatedWebpWithExif(params.visualPath, stickerPath, meta);
        } else {
          await this.renderStaticWebpWithExif(params.visualPath, stickerPath, meta);
        }

        const audioSeconds = await this.transcodeAudioToOpus(params.audioInputPath, audioPath);

        return {
          stickerFilePath: stickerPath,
          audioFilePath: audioPath,
          audioSeconds,
          isAnimated,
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
