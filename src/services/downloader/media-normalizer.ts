import { workspace } from "./temp-budget.js";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { maxVideoPixels } from "../media/resources.js";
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
    let expired = false;
    let forceKill: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      expired = true;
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
      resolve({ code: expired ? -1 : code, stdout, stderr });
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
  let candidate = path.join(dir, `${base}${newExt}`);
  if (candidate !== filePath) {
    if (fs.existsSync(candidate)) candidate = path.join(dir, randomUUID() + newExt);
    fs.renameSync(filePath, candidate);
  }
  return candidate;
}

// A valid signature alone does not guarantee a complete image. Force a decode
// with a small output, reject warnings and bound the input before conversion.
async function imageFile(input: string, codec: string, converted: string, maxBytes: number) {
  const image = sharp(input, { limitInputPixels: 24_000_000, failOn: "warning" });
  const meta = await image.metadata();
  if ((meta.pages ?? 1) !== 1) throw new Error("animated");
  if (codec === "mjpeg" || codec === "png") {
    if (meta.format !== (codec === "png" ? "png" : "jpeg")) throw new Error("format");
    await image.resize(256, 256, { fit: "inside", withoutEnlargement: true }).raw().toBuffer();
    return replaceExtension(input, codec === "png" ? ".png" : ".jpg");
  }
  if (!["webp", "tiff", "bmp"].includes(meta.format)) throw new Error("format");
  const limit = workspace.getStore()?.outputLimit(converted, maxBytes) ?? maxBytes;
  if (!limit) throw new Error("size");
  const result = await image.rotate().jpeg({ quality: 90 }).toFile(converted);
  if (!result.size || result.size > limit) throw new Error("size");
  workspace.getStore()?.claim(converted, result.size);
  fs.rmSync(input, { force: true });
  return converted;
}

function validConversion(result: FfprobeOutput | null, audio: boolean, seconds: number) {
  const track = result?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  const duration = Number(result?.format?.duration);
  return result?.format?.format_name?.includes("mp4") && track?.codec_name === "h264" &&
    track.pix_fmt === "yuv420p" && !!track.width && !!track.height &&
    (!audio || result.streams?.some(s => s.codec_type === "audio" && s.codec_name === "aac")) &&
    duration > 0 && (!(seconds > 0) || Math.abs(duration - seconds) <= 0.5);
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

  for (const item of params.files) {
    workspace.getStore()?.reconcile("normalize");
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

    if (!canProbe) {
      droppedReasons.push("FFprobe tidak tersedia. Media tidak dapat diverifikasi.");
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
      const converted = path.join(params.jobDir, `norm_img_${randomUUID()}.jpg`);
      try {
        const filePath = await imageFile(item.filePath, imgCodec, converted, params.maxBytes);
        normalized.push({ ...item, filePath, kind: "image", sizeBytes: fs.statSync(filePath).size });
      } catch {
        fs.rmSync(converted, { force: true });
        fs.rmSync(item.filePath, { force: true });
        droppedReasons.push("Gambar rusak, tidak didukung atau melebihi batas ukuran.");
      }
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
        const outMp3 = path.join(params.jobDir, `norm_aud_${randomUUID()}.mp3`);
        const limit = workspace.getStore()?.outputLimit(outMp3, params.maxBytes + 16384) ?? params.maxBytes + 16384;
        if (limit <= 16384) {
          droppedReasons.push("Ruang sementara untuk konversi audio tidak cukup.");
          continue;
        }
        const conv = await runProcessCapture(
          "ffmpeg",
          ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...LOCAL_MEDIA_INPUT_ARGS, "-i", finalAudioPath, "-vn", "-c:a", "libmp3lame", "-b:a", "192k", "-fs", String(limit), outMp3],
          45_000,
        );
        const size = fs.statSync(outMp3, { throwIfNoEntry: false })?.size ?? 0;
        if (size <= limit) workspace.getStore()?.claim(outMp3, size);
        const converted = conv.code === 0 && size > 0 && size <= limit - 16384 ? await probeMediaFile(outMp3) : null;
        if (!converted?.streams?.some(s => s.codec_type === "audio" && s.codec_name === "mp3")) {
          fs.rmSync(outMp3, { force: true });
          droppedReasons.push("Audio gagal dikonversi atau melebihi batas ukuran.");
          continue;
        }
        fs.rmSync(finalAudioPath, { force: true });
        finalAudioPath = outMp3;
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
      const isSafePixFmt = pixFmt === "yuv420p";
      const isMp4Container = formatName.includes("mp4") || formatName.includes("mov");
      const isSafeAudio =
        !aStream ||
        (aCodec === "aac" && !aProfile.includes("he-aac"));

      let finalVideoPath = item.filePath;

      if (!vStream.width || !vStream.height || !vCodec || vCodec === "unknown") {
        droppedReasons.push("Trek video tidak valid.");
        continue;
      }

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
      if (canFfmpeg && currentSize <= INLINE_VIDEO_TRANSCODE_MAX_BYTES && vStream.width * vStream.height <= maxVideoPixels) {
        const outMp4 = path.join(params.jobDir, `norm_vid_${randomUUID()}.mp4`);
        const canCopyVideo = isH264 && isSafePixFmt;
        const canCopyAudio = !aStream || (aCodec === "aac" && !aProfile.includes("he-aac"));

        const ffArgs: string[] = [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-filter_threads", "1", "-threads", "2", "-max_pixels", String(maxVideoPixels), "-xerror",
          ...LOCAL_MEDIA_INPUT_ARGS,
          "-i",
          finalVideoPath,
          "-map",
          "0:V:0",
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
            "superfast", "-threads", "2", "-x264-params", "rc-lookahead=4:ref=1",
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

        const limit = workspace.getStore()?.outputLimit(outMp4, params.maxBytes + 65536) ?? params.maxBytes + 65536;
        ffArgs.push("-fs", String(limit), "-movflags", "+faststart", outMp4);

        params.logger?.info(
          {
            fromVideoCodec: vCodec,
            fromPixFmt: pixFmt,
            fromAudioCodec: aCodec || "none",
            remuxOnly: canCopyVideo && canCopyAudio,
          },
          "Menormalisasi codec video unduhan ke H.264 + AAC MP4 kompatibel WhatsApp",
        );

        const trans = limit > 65536 ? await runProcessCapture("ffmpeg", ffArgs, 120_000) : undefined;
        if (trans?.code === 0 && fs.existsSync(outMp4)) {
          const newSize = fs.statSync(outMp4).size;
          if (newSize <= limit) workspace.getStore()?.claim(outMp4, newSize);
          if (newSize > 0 && newSize <= limit - 65536 &&
              validConversion(await probeMediaFile(outMp4), !!aStream, Number(probe.format?.duration))) {
            fs.rmSync(finalVideoPath, { force: true });
            normalized.push({ ...item, filePath: outMp4, kind: "video", sizeBytes: newSize });
            continue;
          }
        }
        fs.rmSync(outMp4, { force: true });
      }

      // Never relabel the unconverted source as a playable inline MP4.
      const documentMime = isMp4Container ? "video/mp4" : formatName.includes("webm") ? "video/webm" : "application/octet-stream";
      if (Number(probe.format?.duration) > 0) {
        normalized.push({ ...item, documentMime, kind: "video", sizeBytes: currentSize });
      } else droppedReasons.push("Video tidak dapat diverifikasi setelah konversi gagal.");
      continue;
    }

    droppedReasons.push("Trek media tidak didukung.");
  }

  return { files: normalized, droppedReasons };
}
