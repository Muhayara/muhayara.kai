import { stat } from "node:fs/promises";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type OutboundMediaPayload } from "../../core/types.js";
import { formatBytesCompact } from "../health/health-service.js";
import { cloudConvert, type Conversion } from "./cloudconvert.js";
import { LocalMediaError, readPhoto } from "./local-media.js";
import { readMediaInfo } from "./media-info.js";

type Info = Awaited<ReturnType<typeof readMediaInfo>>;
function videoTrack(info: Info) {
  const video = info.streams.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
  if (!video || video.width < 2 || video.height < 2) throw new LocalMediaError("Trek video tidak ditemukan.");
  const fps = [video.avg_frame_rate, video.r_frame_rate].map(rate => {
    const [n, d] = (rate ?? "").split("/").map(Number);
    return n && d ? n / d : 0;
  }).find(value => value > 0 && Number.isFinite(value));
  const rotation = video.side_data_list?.find(s => s.rotation != null)?.rotation ?? video.tags?.rotate ?? 0;
  const swap = Math.abs(rotation) % 180 === 90;
  return { codec: video.codec_name, fps, seconds: info.format.duration || video.duration,
    width: swap ? video.height : video.width, height: swap ? video.width : video.height,
    audio: info.streams.find(s => s.codec_type === "audio") };
}

const invalid = "Hasil kompresi tidak lengkap atau format berubah. Berkas tidak dikirim.";

async function compressVideo(key: string, input: string, file: string, capFps: boolean, bytes: number) {
  const source = await readMediaInfo(input);
  const v = videoTrack(source);
  if (v.seconds <= 0 || v.seconds > 600 || v.width * v.height > 4096 * 2160)
    throw new LocalMediaError("Gunakan video maksimal 10 menit dan resolusi hingga 4K.");
  const formats: Record<string, string> = {
    mov: "mp4", matroska: "mkv", avi: "avi", mpeg: "mpg", mpegts: "ts", flv: "flv", asf: "wmv", ogg: "ogv",
  };
  const format = formats[source.format.format_name?.split(",")[0] ?? ""];
  if (!format) throw new LocalMediaError("Format video tidak didukung. Gunakan MP4, MKV atau WebM.");
  const reduce = capFps && v.fps && v.fps > 24;
  const options: Conversion = {
    input_format: format, output_format: "mp4", engine: "ffmpeg", video_codec: "x264",
    crf: 28, preset: "medium", audio_codec: "aac", audio_bitrate: 128, ...(reduce ? { fps: 24 } : {}),
  };
  if (!await cloudConvert(key, input, file, options, bytes)) return false;
  const result = await readMediaInfo(file);
  const out = videoTrack(result);
  const expectedFps = reduce ? 24 : v.fps;
  const audioChanged = v.audio && (out.audio?.codec_name !== "aac" ||
    (v.audio.duration > 0 && out.audio.duration > 0 && Math.abs(v.audio.duration - out.audio.duration) > 0.5));
  if (out.codec !== "h264" || !result.format.format_name?.includes("mp4") ||
      audioChanged || out.seconds <= 0 || Math.abs(out.seconds - v.seconds) > 0.5 ||
      Math.abs(out.width - v.width) > 1 || Math.abs(out.height - v.height) > 1 ||
      (expectedFps && (!out.fps || Math.abs(out.fps - expectedFps) > 0.5)))
    throw new LocalMediaError(invalid);
  return true;
}

export async function compressMedia(
  key: string, input: string, output: (ext: string) => string, video: boolean, capFps: boolean, document: boolean,
): Promise<OutboundMediaPayload | string> {
  const original = (await stat(input)).size;
  if (original < 2 || original > DEFAULT_MAX_INBOUND_MEDIA_BYTES) throw new LocalMediaError("File kosong atau melebihi 35 MB.");
  const unchanged = "Hasil tidak lebih kecil. Gunakan file asli.";
  let ext: string, filePath: string;
  if (video) {
    ext = "mp4";
    filePath = output(ext);
    if (!await compressVideo(key, input, filePath, capFps, original)) return unchanged;
  } else {
    const { info } = await readPhoto(input);
    const format = info.hasAlpha ? "png" : "jpg";
    ext = format;
    filePath = output(ext);
    if (!await cloudConvert(key, input, filePath, {
      engine: "imagemagick", input_format: info.format === "jpeg" ? "jpg" : info.format,
      output_format: format, quality: info.hasAlpha ? 90 : 78, strip: true,
    }, original)) return unchanged;
    const { info: out } = await readPhoto(filePath);
    const rotated = (info.orientation ?? 1) >= 5;
    if (out.format !== (info.hasAlpha ? "png" : "jpeg") || (info.hasAlpha && !out.hasAlpha) ||
        out.width !== (rotated ? info.height : info.width) || out.height !== (rotated ? info.width : info.height))
      throw new LocalMediaError(invalid);
  }
  const size = (await stat(filePath)).size;
  if (!size) throw new LocalMediaError("Hasil kompresi kosong.");
  if (size >= original) return unchanged;
  const saved = ((original - size) / original * 100).toFixed(1);
  const caption = `CloudConvert • ${formatBytesCompact(original)} → ${formatBytesCompact(size)} (hemat ${saved}%)`;
  const mimetype = video ? "video/mp4" : ext === "png" ? "image/png" : "image/jpeg";
  if (document || ext === "png") return { kind: "document", filePath, mimetype, fileName: "kompres." + ext, caption };
  return { kind: video ? "video" : "image", filePath, mimetype, caption };
}
