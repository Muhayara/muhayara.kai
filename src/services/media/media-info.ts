import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { z } from "zod";
import { formatBytesCompact } from "../health/health-service.js";

const probe = promisify(execFile);
const numeric = z.coerce.number().finite().catch(0);
const stream = z.object({
  codec_type: z.string(),
  codec_name: z.string().regex(/^[a-z0-9_]+$/i).max(32).catch(""),
  width: numeric, height: numeric, duration: numeric, bit_rate: numeric,
  avg_frame_rate: z.string().optional(), r_frame_rate: z.string().optional(),
  display_aspect_ratio: z.string().optional(),
  channels: numeric, sample_rate: numeric,
  disposition: z.object({ attached_pic: numeric, default: numeric }).optional(),
  side_data_list: z.array(z.object({ rotation: numeric.optional() })).optional(),
  tags: z.object({ rotate: numeric }).optional(),
});
const metadata = z.object({
  format: z.object({ format_name: z.string().optional(), duration: numeric, size: numeric, bit_rate: numeric }),
  streams: z.array(stream),
});

function fraction(raw: string | undefined, separator: string) {
  const [n, d] = (raw ?? "").split(separator).map(Number);
  return n && d && n > 0 && d > 0 && Number.isFinite(n / d) ? [n, d] as const : null;
}

function ratio(width: number, height: number): string {
  if (!width || !height) return "—";
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

function duration(seconds: number) {
  if (seconds <= 0) return "—";
  const ms = Math.round(seconds * 1000);
  const clock = [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
  return ms % 1000 ? clock + "." + String(ms % 1000).padStart(3, "0") : clock;
}

function bitrate(bps: number) {
  if (bps <= 0) return "—";
  return bps >= 1e6 ? (bps / 1e6).toFixed(2) + " Mbps" : Math.round(bps / 1000) + " kbps";
}

export function formatMediaInfo(raw: unknown): string {
  return describeMedia(metadata.parse(raw));
}

function describeMedia({ streams, format }: z.infer<typeof metadata>): string {
  const primary = (type: string) => {
    const tracks = streams.filter(s => s.codec_type === type && !s.disposition?.attached_pic);
    return tracks.find(s => s.disposition?.default) ?? tracks[0];
  };
  const video = primary("video");
  const audio = primary("audio");
  if (!video && !audio) throw new Error("Media tidak memiliki trek video atau audio.");

  const seconds = format.duration || Math.max(video?.duration ?? 0, audio?.duration ?? 0);
  const total = format.bit_rate || (seconds > 0 ? format.size * 8 / seconds : 0);
  const lines = [video ? "*Info video*" : "*Info audio*",
    `Durasi: ${duration(seconds)}`, `Ukuran: ${formatBytesCompact(format.size)}`,
    `Bitrate total: ${bitrate(total)}`];
  if (video) {
    const rotation = video.side_data_list?.find(s => s.rotation != null)?.rotation ?? video.tags?.rotate ?? 0;
    const swap = Math.abs(rotation) % 180 === 90;
    const { width, height } = video;
    const [w, h] = fraction(video.display_aspect_ratio, ":") ?? [width, height];
    const fps = fraction(video.avg_frame_rate, "/") ?? fraction(video.r_frame_rate, "/");
    lines.push(
      `Resolusi tampilan: ${swap ? height : width} × ${swap ? width : height}`,
      `Rasio: ${swap ? ratio(h, w) : ratio(w, h)}`,
      `FPS: ${fps ? Number((fps[0] / fps[1]).toFixed(3)) : "—"}`,
      `Codec video: ${video.codec_name.toUpperCase() || "—"}`,
      `Bitrate video: ${bitrate(video.bit_rate)}`,
    );
    if (rotation) lines.push(`File: ${width} × ${height}, rotasi ${rotation}°`);
  }
  if (audio) {
    const details = [audio.codec_name.toUpperCase() || "—"];
    if (audio.channels) details.push(audio.channels === 1 ? "mono" : audio.channels === 2 ? "stereo" : audio.channels + " kanal");
    if (audio.sample_rate) details.push(audio.sample_rate / 1000 + " kHz");
    lines.push("Audio: " + details.join(" · "), "Bitrate audio: " + bitrate(audio.bit_rate));
  } else {
    lines.push("Audio: tidak ada trek audio");
  }
  return lines.join("\n");
}

export const mediaFormats = "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpeg,mpegts,flv,asf,ogg,mp3,aac,flac,wav,amr";

export async function readMediaInfo(filePath: string) {
  // Restrict demuxers to local media containers. Never follow a playlist or request arbitrary tags.
  const { stdout } = await probe("ffprobe", [
    "-v", "error", "-protocol_whitelist", "file",
    "-format_whitelist", mediaFormats,
    "-show_entries", [
      "format=format_name,duration,size,bit_rate",
      "stream=codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,display_aspect_ratio,bit_rate,duration,channels,sample_rate",
      "stream_disposition=attached_pic,default", "stream_side_data=rotation", "stream_tags=rotate",
    ].join(":"), "-of", "json", "-i", filePath,
  ], { timeout: 15000, killSignal: "SIGKILL", maxBuffer: 256 * 1024 });
  return metadata.parse(JSON.parse(stdout));
}

export async function inspectMediaFile(filePath: string): Promise<string> {
  return describeMedia(await readMediaInfo(filePath));
}
