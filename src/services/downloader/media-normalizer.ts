import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { DownloadedMediaFile } from "./types.js";
import { hasSystemBinary } from "./ytdlp-runner.js";

const INLINE_VIDEO_TRANSCODE_MAX_BYTES = 100 * 1024 * 1024; // >100 MB dikirim sebagai Dokumen WA
const MIN_VALID_MEDIA_BYTES = 128;
export const LOCAL_MEDIA_INPUT_ARGS = [
  "-protocol_whitelist", "file,pipe",
  "-format_whitelist",
  "mov,matroska,webm,mpegts,mpeg,avi,flv,asf,mp3,aac,ogg,flac,wav,aiff,gif,apng,image2,jpeg_pipe,png_pipe,webp_pipe,bmp_pipe,tiff_pipe",
] as const;

interface FfprobeStreamInfo {
  readonly index?: number;
  readonly codec_type?: string;
  readonly codec_name?: string;
  readonly codec_tag_string?: string;
  readonly pix_fmt?: string;
  readonly profile?: string;
  readonly width?: number;
  readonly height?: number;
  readonly disposition?: {
    readonly attached_pic?: number;
  };
}

interface FfprobeFormatInfo {
  readonly format_name?: string;
  readonly duration?: string;
  readonly size?: string;
}

interface FfprobeOutput {
  readonly streams?: readonly FfprobeStreamInfo[];
  readonly format?: FfprobeFormatInfo;
}

const STILL_IMAGE_CODECS = new Set(["mjpeg", "png", "webp", "bmp", "tiff"]);

export function isObviouslyTextOrCorruptMedia(filePath: string): {
  readonly corrupt: boolean;
  readonly reason?: string;
} {
  if (!fs.existsSync(filePath)) {
    return { corrupt: true, reason: "File unduhan tidak ditemukan di disk." };
  }
  const st = fs.statSync(filePath);
  if (!st.isFile() || st.size < MIN_VALID_MEDIA_BYTES) {
    return { corrupt: true, reason: `Ukuran file terlalu kecil/rusak (${st.size} B).` };
  }

  const fd = fs.openSync(filePath, "r");
  const headBuf = Buffer.alloc(Math.min(256, st.size));
  try {
    fs.readSync(fd, headBuf, 0, headBuf.length, 0);
  } finally {
    fs.closeSync(fd);
  }

  // Deteksi cepat halaman HTML / JSON error yang menyamar sebagai .mp4 / .jpg / .mp3
  const asciiTrimmed = headBuf.toString("utf8").trimStart().toLowerCase();
  if (
    asciiTrimmed.startsWith("<!doctype html") ||
    asciiTrimmed.startsWith("<html") ||
    asciiTrimmed.startsWith("<head") ||
    asciiTrimmed.startsWith("<?xml") ||
    asciiTrimmed.startsWith('{"status":false') ||
    asciiTrimmed.startsWith('{"error"') ||
    asciiTrimmed.startsWith("access denied")
  ) {
    return {
      corrupt: true,
      reason: "Server sumber mengembalikan halaman error HTML/JSON, bukan berkas media.",
    };
  }

  return { corrupt: false };
}

function runProcessCapture(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: String(err) });
      return;
    }

    let stdout = "";
    let stderr = "";
    let forceKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 2_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 512 * 1024) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 128 * 1024) stderr += chunk;
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve({ code: -1, stdout, stderr: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve({ code, stdout, stderr });
    });
  });
}

export async function probeMediaFile(filePath: string): Promise<FfprobeOutput | null> {
  if (!hasSystemBinary("ffprobe")) return null;
  const res = await runProcessCapture(
    "ffprobe",
    ["-v", "error", ...LOCAL_MEDIA_INPUT_ARGS, "-show_streams", "-show_format", "-of", "json", filePath],
    15_000,
  );
  if (res.code !== 0 || !res.stdout.trim().startsWith("{")) {
    return null;
  }
  try {
    return JSON.parse(res.stdout) as FfprobeOutput;
  } catch {
    return null;
  }
}

function replaceExtension(filePath: string, newExt: string): string {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath, path.extname(filePath));
  const candidate = path.join(dir, `${base}${newExt}`);
  if (candidate !== filePath) {
    fs.renameSync(filePath, candidate);
  }
  return candidate;
}

/**
 * Memvalidasi keutuhan berkas media hasil unduhan dan menormalisasi codec agar 100% kompatibel
 * dengan player WhatsApp Android, iOS, Web, dan Desktop:
 * - Menolak file HTML/JSON/korup yang menyamar sebagai media.
 * - Mengoreksi otomatis `kind` & ekstensi (mis. token URL tanpa ekstensi).
 * - Mengonversi foto `.webp` statis dari CDN IG/Reddit/TikTok menjadi `.jpg` agar tampil di WA.
 * - Menranskode video `VP9` (`vp09`), `AV1` (`av01`), `HEVC/ByteVC1` (`hvc1`/`hev1`), atau 10-bit
 *   menjadi `H.264 (avc1, yuv420p) + AAC + faststart` sehingga tidak pernah memunculkan
 *   "Video ini tidak tersedia karena file video bermasalah" di WhatsApp.
 */
function isFastValidJpegOrPngImage(filePath: string): ".jpg" | ".png" | null {
  try {
    const fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, header, 0, header.length, 0);
    fs.closeSync(fd);
    if (bytesRead < 8) return null;

    // JPEG magic: FF D8 FF
    if (header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
      return ".jpg";
    }
    // PNG magic: 89 50 4E 47 0D 0A 1A 0A
    if (
      header[0] === 0x89 &&
      header[1] === 0x50 &&
      header[2] === 0x4e &&
      header[3] === 0x47 &&
      header[4] === 0x0d &&
      header[5] === 0x0a &&
      header[6] === 0x1a &&
      header[7] === 0x0a
    ) {
      return ".png";
    }
    return null;
  } catch {
    return null;
  }
}

export async function normalizeDownloadedFilesForWhatsApp(params: {
  readonly files: readonly DownloadedMediaFile[];
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly logger?: Logger;
}): Promise<{ readonly files: DownloadedMediaFile[]; readonly droppedReasons: string[] }> {
  const normalized: DownloadedMediaFile[] = [];
  const droppedReasons: string[] = [];
  const canProbe = hasSystemBinary("ffprobe");
  const canFfmpeg = hasSystemBinary("ffmpeg");

  for (const [idx, item] of params.files.entries()) {
    const quickCheck = isObviouslyTextOrCorruptMedia(item.filePath);
    if (quickCheck.corrupt) {
      fs.rmSync(item.filePath, { force: true });
      if (quickCheck.reason) droppedReasons.push(quickCheck.reason);
      continue;
    }
    const fileSize = fs.statSync(item.filePath).size;
    if (fileSize > params.maxBytes) {
      fs.rmSync(item.filePath, { force: true });
      droppedReasons.push("Berkas media unduhan melewati batas ukuran.");
      continue;
    }

    // Fast-path: foto JPEG/PNG asli yang valid header-nya tidak perlu spawn ffprobe eksternal
    const detectedImgExt = item.kind === "image" ? isFastValidJpegOrPngImage(item.filePath) : null;
    if (detectedImgExt) {
      let finalImgPath = item.filePath;
      if (detectedImgExt === ".png" && !finalImgPath.toLowerCase().endsWith(".png")) {
        finalImgPath = replaceExtension(finalImgPath, ".png");
      } else if (detectedImgExt === ".jpg" && !/\.(jpe?g)$/i.test(finalImgPath)) {
        finalImgPath = replaceExtension(finalImgPath, ".jpg");
      }
      normalized.push({
        ...item,
        filePath: finalImgPath,
        kind: "image",
        sizeBytes: fileSize,
      });
      continue;
    }

    if (!canProbe) {
      normalized.push({
        ...item,
        sizeBytes: fileSize,
      });
      continue;
    }

    const probe = await probeMediaFile(item.filePath);
    const streams = probe?.streams ?? [];
    if (!probe || streams.length === 0) {
      params.logger?.warn(
        { filePath: item.filePath },
        "ffprobe menolak berkas unduhan karena kontainer korup/tidak memiliki stream valid",
      );
      fs.rmSync(item.filePath, { force: true });
      droppedReasons.push("Berkas media dari sumber rusak atau tidak lengkap.");
      continue;
    }

    const formatName = (probe.format?.format_name ?? "").toLowerCase();
    const audioStreams = streams.filter((s) => s.codec_type === "audio");
    const realVideoStreams = streams.filter((s) => {
      if (s.codec_type !== "video") return false;
      if (s.disposition?.attached_pic === 1) return false;
      const codec = (s.codec_name ?? "").toLowerCase();
      if (STILL_IMAGE_CODECS.has(codec)) return false;
      return true;
    });
    const imageStreams = streams.filter((s) => {
      if (s.codec_type !== "video") return false;
      const codec = (s.codec_name ?? "").toLowerCase();
      return s.disposition?.attached_pic === 1 || STILL_IMAGE_CODECS.has(codec);
    });

    // 1. Berkas Gambar Statis (JPEG / PNG / WebP)
    if (realVideoStreams.length === 0 && audioStreams.length === 0 && imageStreams.length > 0) {
      const imgCodec = (imageStreams[0]?.codec_name ?? "").toLowerCase();
      let finalImgPath = item.filePath;

      if (imgCodec === "webp" && canFfmpeg) {
        const outJpg = path.join(params.jobDir, `norm_img_${idx + 1}.jpg`);
        const conv = await runProcessCapture(
          "ffmpeg",
          ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...LOCAL_MEDIA_INPUT_ARGS, "-i", finalImgPath, "-frames:v", "1", "-q:v", "2", outJpg],
          20_000,
        );
        if (conv.code === 0 && fs.existsSync(outJpg) && fs.statSync(outJpg).size > 0) {
          fs.rmSync(finalImgPath, { force: true });
          finalImgPath = outJpg;
        }
      } else if (imgCodec === "png" && !finalImgPath.toLowerCase().endsWith(".png")) {
        finalImgPath = replaceExtension(finalImgPath, ".png");
      } else if (imgCodec === "mjpeg" && !/\.(jpe?g)$/i.test(finalImgPath)) {
        finalImgPath = replaceExtension(finalImgPath, ".jpg");
      }

      normalized.push({
        ...item,
        filePath: finalImgPath,
        kind: "image",
        sizeBytes: fs.statSync(finalImgPath).size,
      });
      continue;
    }

    // 2. Berkas Audio Murni (MP3 / M4A / OGG / Opus — termasuk MP3 yang memiliki cover art PNG/JPEG)
    if (realVideoStreams.length === 0 && audioStreams.length > 0) {
      const aCodec = (audioStreams[0]?.codec_name ?? "").toLowerCase();
      let finalAudioPath = item.filePath;

      if (aCodec === "mp3") {
        if (!finalAudioPath.toLowerCase().endsWith(".mp3")) {
          finalAudioPath = replaceExtension(finalAudioPath, ".mp3");
        }
      } else if (aCodec === "aac" && (formatName.includes("mp4") || formatName.includes("m4a"))) {
        if (!finalAudioPath.toLowerCase().endsWith(".m4a")) {
          finalAudioPath = replaceExtension(finalAudioPath, ".m4a");
        }
      } else if (canFfmpeg && !["mp3", "aac", "opus", "vorbis"].includes(aCodec)) {
        const outMp3 = path.join(params.jobDir, `norm_aud_${idx + 1}.mp3`);
        const conv = await runProcessCapture(
          "ffmpeg",
          ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...LOCAL_MEDIA_INPUT_ARGS, "-i", finalAudioPath, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", outMp3],
          45_000,
        );
        if (conv.code === 0 && fs.existsSync(outMp3) && fs.statSync(outMp3).size > 0) {
          fs.rmSync(finalAudioPath, { force: true });
          finalAudioPath = outMp3;
        }
      }

      normalized.push({
        ...item,
        filePath: finalAudioPath,
        kind: "audio",
        sizeBytes: fs.statSync(finalAudioPath).size,
      });
      continue;
    }

    // 3. Berkas Video (Pastikan H.264 avc1 + yuv420p + AAC + MP4 faststart agar 100% bisa diputar di WA!)
    if (realVideoStreams.length > 0) {
      const vStream = realVideoStreams[0]!;
      const aStream = audioStreams[0];
      const vCodec = (vStream.codec_name ?? "").toLowerCase();
      const pixFmt = (vStream.pix_fmt ?? "").toLowerCase();
      const aCodec = (aStream?.codec_name ?? "").toLowerCase();
      const aProfile = (aStream?.profile ?? "").toLowerCase();

      const currentSize = fs.statSync(item.filePath).size;
      const isH264 = vCodec === "h264";
      const isSafePixFmt = !pixFmt || pixFmt === "yuv420p" || pixFmt === "yuvj420p";
      const isMp4Container = formatName.includes("mp4") || formatName.includes("mov");
      const isSafeAudio =
        !aStream ||
        ((aCodec === "aac" || aCodec === "mp3") && !aProfile.includes("he-aacv2"));

      let finalVideoPath = item.filePath;

      if (isH264 && isSafePixFmt && isMp4Container && isSafeAudio) {
        if (!finalVideoPath.toLowerCase().endsWith(".mp4")) {
          finalVideoPath = replaceExtension(finalVideoPath, ".mp4");
        }
        normalized.push({
          ...item,
          filePath: finalVideoPath,
          kind: "video",
          sizeBytes: fs.statSync(finalVideoPath).size,
        });
        continue;
      }

      // Jika file <= 100 MB (dikirim ke inline player WhatsApp) & ffmpeg tersedia, remux/transkode ke H.264+AAC
      if (canFfmpeg && currentSize <= INLINE_VIDEO_TRANSCODE_MAX_BYTES) {
        const outMp4 = path.join(params.jobDir, `norm_vid_${idx + 1}.mp4`);
        const canCopyVideo = isH264 && isSafePixFmt;
        const canCopyAudio = !aStream || (aCodec === "aac" && !aProfile.includes("he-aacv2"));

        const ffArgs: string[] = [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          ...LOCAL_MEDIA_INPUT_ARGS,
          "-i",
          finalVideoPath,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
        ];

        if (canCopyVideo) {
          ffArgs.push("-c:v", "copy");
        } else {
          ffArgs.push(
            "-vf",
            "scale=trunc(iw/2)*2:trunc(ih/2)*2",
            "-c:v",
            "libx264",
            "-preset",
            "superfast",
            "-crf",
            "23",
            "-pix_fmt",
            "yuv420p",
            "-profile:v",
            "high",
            "-level",
            "4.1",
          );
        }

        if (!aStream) {
          ffArgs.push("-an");
        } else if (canCopyAudio) {
          ffArgs.push("-c:a", "copy");
        } else {
          ffArgs.push("-c:a", "aac", "-b:a", "128k", "-ac", "2");
        }

        ffArgs.push("-movflags", "+faststart", outMp4);

        params.logger?.info(
          {
            fromVideoCodec: vCodec,
            fromPixFmt: pixFmt,
            fromAudioCodec: aCodec || "none",
            remuxOnly: canCopyVideo && canCopyAudio,
          },
          "Menormalisasi codec video unduhan ke H.264 + AAC MP4 kompatibel WhatsApp",
        );

        const trans = await runProcessCapture("ffmpeg", ffArgs, 120_000);
        if (trans.code === 0 && fs.existsSync(outMp4)) {
          const newSize = fs.statSync(outMp4).size;
          if (newSize > 0 && newSize <= params.maxBytes) {
            fs.rmSync(finalVideoPath, { force: true });
            finalVideoPath = outMp4;
          } else {
            fs.rmSync(outMp4, { force: true });
          }
        }
      }

      normalized.push({
        ...item,
        filePath: finalVideoPath,
        kind: "video",
        sizeBytes: fs.statSync(finalVideoPath).size,
      });
      continue;
    }

    normalized.push({
      ...item,
      sizeBytes: fs.statSync(item.filePath).size,
    });
  }

  return { files: normalized, droppedReasons };
}
