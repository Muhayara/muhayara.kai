import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import type { OutboundMediaPayload } from "../../core/types.js";
import { formatBytesCompact } from "../health/health-service.js";
import { mediaFormats, readMediaInfo } from "./media-info.js";
import { LocalMediaError, readPhoto } from "./local-media.js";

const exec = promisify(execFile);

async function compressVideo(input: string, file: string, capFps: boolean, bytes: number) {
  const { streams, format } = await readMediaInfo(input);
  const video = streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!video || video.width < 2 || video.height < 2) throw new LocalMediaError("Trek video tidak ditemukan.");
  const seconds = format.duration || video.duration;
  if (seconds <= 0 || seconds > 600 || video.width * video.height > 4096 * 2160) {
    throw new LocalMediaError("Gunakan video maksimal 10 menit dan resolusi hingga 4K.");
  }
  const fps = [video.avg_frame_rate, video.r_frame_rate].map(rate => {
    const [n, d] = (rate ?? "").split("/").map(Number);
    return n && d ? n / d : 0;
  }).find(value => value > 0 && Number.isFinite(value));
  const reduce = capFps && fps && fps > 24;
  const filters = ["scale=trunc(iw/2)*2:trunc(ih/2)*2", ...(reduce ? ["fps=24"] : [])];
  await exec("ffmpeg", [
    "-nostdin", "-v", "error", "-xerror", "-n", "-protocol_whitelist", "file",
    "-format_whitelist", mediaFormats, "-max_pixels", String(4096 * 2160),
    "-filter_threads", "2", "-threads", "2", "-i", input,
    "-map", "0:V:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
    "-vf", filters.join(","), "-fps_mode", "passthrough", "-t", "600",
    "-c:v", "libx264", "-threads", "2", "-crf", "28", "-preset", "medium",
    "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart",
    // Stop if the result cannot be smaller. Never forward such a partial file.
    "-fs", String(bytes + 65536), file,
  ], { timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024 });
  if ((await stat(file)).size >= bytes) return;
  const result = await readMediaInfo(file);
  const track = result.streams.find(s => s.codec_type === "video");
  const hasAudio = streams.some(s => s.codec_type === "audio");
  if (track?.codec_name !== "h264" || (hasAudio && !result.streams.some(s => s.codec_name === "aac")) ||
      Math.abs(result.format.duration - seconds) > 0.5) {
    throw new LocalMediaError("Hasil kompresi tidak lengkap. Berkas tidak dikirim.");
  }
}

export async function compressMedia(
  input: string, output: (ext: string) => string, video: boolean, capFps: boolean, document: boolean,
): Promise<OutboundMediaPayload | string> {
  const original = (await stat(input)).size;
  let ext: string, filePath: string;
  if (video) {
    ext = "mp4";
    filePath = output(ext);
    await compressVideo(input, filePath, capFps, original);
  } else {
    const { photo, info } = await readPhoto(input);
    ext = info.hasAlpha ? "png" : "jpg";
    filePath = output(ext);
    if (info.hasAlpha) await photo.png({ compressionLevel: 9, palette: true, quality: 90 }).toFile(filePath);
    else await photo.jpeg({ quality: 78, mozjpeg: true }).toFile(filePath);
  }
  const size = (await stat(filePath)).size;
  if (!size) throw new LocalMediaError("Hasil kompresi kosong.");
  if (size >= original) return "Hasil tidak lebih kecil. Gunakan file asli.";
  const saved = ((original - size) / original * 100).toFixed(1);
  const caption = `Kompresi • ${formatBytesCompact(original)} → ${formatBytesCompact(size)} (hemat ${saved}%)`;
  const mimetype = video ? "video/mp4" : ext === "png" ? "image/png" : "image/jpeg";
  // WhatsApp may flatten transparent photos. Deliver those as files to keep the alpha channel.
  if (document || ext === "png") return { kind: "document", filePath, mimetype, fileName: "kompres." + ext, caption };
  return { kind: video ? "video" : "image", filePath, mimetype, caption };
}
