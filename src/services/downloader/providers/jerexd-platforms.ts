import { measuredYtDlp, providerSkipped } from "../provider-metrics.js";
import { ProviderHealth } from "../provider-health.js";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { JereXdGenericMediaItem, JereXdKeyPool } from "../jerexd-client.js";
import type { DownloadedMediaFile } from "../types.js";
import { DEFAULT_HTTP_HEADERS, FileTooLargeError, streamHttpDownload } from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles } from "../ytdlp-runner.js";

function sanitizeAudioFileName(rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return `${cleaned || "audio_track"}.mp3`;
}

async function downloadGenericCandidateBatch(params: {
  readonly prefix: string;
  readonly items: readonly JereXdGenericMediaItem[];
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly referer?: string;
}): Promise<DownloadedMediaFile[]> {
  const downloaded: DownloadedMediaFile[] = [];

  for (const [idx, item] of params.items.slice(0, 12).entries()) {
    const dest = path.join(params.jobDir, `${params.prefix}_${idx + 1}${item.ext}`);
    const ok = await streamHttpDownload({
      url: item.url,
      destPath: dest,
      maxBytes: params.maxBytes,
      headers: {
        ...DEFAULT_HTTP_HEADERS,
        ...(params.referer ? { Referer: params.referer } : {}),
      },
    }).catch((err: unknown) => {
      if (err instanceof FileTooLargeError) throw err;
      return false;
    });
    if (ok && fs.existsSync(dest)) {
      const sizeBytes = fs.statSync(dest).size;
      downloaded.push({
        filePath: dest,
        kind: item.kind,
        sizeBytes,
        ...(item.title ? { title: item.title } : {}),
        ...(item.kind === "audio" && item.title
          ? { fileName: sanitizeAudioFileName(item.title) }
          : {}),
      });
    }
  }

  return downloaded;
}

async function fallbackYtDlpGeneric(params: {
  readonly prefix: string;
  readonly target: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly audioOnly?: boolean;
  readonly startMs?: number;
}): Promise<DownloadedMediaFile[]> {
  if (!hasSystemBinary("yt-dlp")) return [];

  const maxMb = Math.max(5, Math.floor(params.maxBytes / (1024 * 1024)));
  const outTpl = path.join(params.jobDir, `${params.prefix}_ytdlp_%(autonumber)02d.%(ext)s`);
  const args: string[] = [
    "--ignore-config",
    "--no-playlist",
    "--max-filesize",
    `${maxMb}M`,
    "-o",
    outTpl,
  ];

  if (params.audioOnly) {
    args.push("-x", "--audio-format", "mp3", "--audio-quality", "0");
  } else if (hasSystemBinary("ffmpeg")) {
    args.push(
      "-S",
      "vcodec:h264,acodec:aac,ext:mp4:m4a",
      "-f",
      "bv*+ba/b",
      "--merge-output-format",
      "mp4",
    );
  } else {
    args.push("-S", "vcodec:h264,acodec:aac,ext:mp4", "-f", "b");
  }

  args.push("--", params.target);

  const route = params.prefix === "fb" || params.prefix === "capcut" ? params.prefix : "yt-dlp";
  const res = await measuredYtDlp(route, args, 95_000, params.startMs);
  if (res.timedOut) {
    throw new Error("Unduhan melebihi batas waktu (timeout).");
  }

  if (res.code !== 0 && /\b429\b|too many requests/i.test(res.stderr)) throw new Error("HTTP 429");
  const diskFiles = listDownloadedFiles(params.jobDir);
  const results: DownloadedMediaFile[] = [];

  for (const fp of diskFiles.slice(0, 12)) {
    const st = fs.statSync(fp);
    if (st.size > params.maxBytes) {
      fs.rmSync(fp, { force: true });
      throw new FileTooLargeError(`${(st.size / (1024 * 1024)).toFixed(1)} MB`);
    }
    const lower = fp.toLowerCase();
    const kind: "video" | "audio" | "image" =
      lower.endsWith(".mp3") || lower.endsWith(".m4a") || lower.endsWith(".ogg") || lower.endsWith(".opus")
        ? "audio"
        : lower.endsWith(".jpg") || lower.endsWith(".jpeg") || lower.endsWith(".png") || lower.endsWith(".webp")
          ? "image"
          : "video";

    results.push({
      filePath: fp,
      kind,
      sizeBytes: st.size,
    });
  }

  return results;
}

export async function downloadExtendedPlatformMedia(params: {
  readonly health?: ProviderHealth;
  readonly platform: "fb" | "threads" | "pin" | "capcut" | "spotify" | "soundcloud";
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly jerexdPool?: JereXdKeyPool;
  readonly logger?: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[] }> {
  const { platform, url, jobDir, maxBytes, jerexdPool, logger } = params;
  const ytDlpFirst = platform === "capcut" || platform === "fb";
  const downloadWithYtDlp = () => fallbackYtDlpGeneric({
    startMs: ytDlpFirst && jerexdPool?.hasKeys ? 8000 : undefined,
    prefix: platform,
    target: url,
    jobDir,
    maxBytes,
    audioOnly: platform === "soundcloud",
  });

  try {
    const paused = ytDlpFirst && jerexdPool?.hasKeys && params.health?.remaining(platform);
    if (paused) providerSkipped();
    if (ytDlpFirst && !paused) {
      const files = await downloadWithYtDlp().catch((err: unknown) => {
        if (err instanceof FileTooLargeError) throw err;
        if (err instanceof Error && /429|timeout/.test(err.message)) {
          params.health?.pause(platform, err.message.includes("429") ? 60_000 : 30_000);
        }
        logger?.debug({ platform }, "yt-dlp gagal, mencoba JereXD");
        return [];
      });
      if (files.length > 0) return { files, errors: [] };
    }

    if (jerexdPool?.hasKeys) {
      if (platform === "fb") {
        const res = await jerexdPool.fetchFacebookMedia(url).catch(() => ({ items: [] }));
        if (res.items.length > 0) {
          const files = await downloadGenericCandidateBatch({
            prefix: "fb",
            items: res.items,
            jobDir,
            maxBytes,
            referer: "https://www.facebook.com/",
          });
          if (files.length > 0) return { files, errors: [] };
        }
      } else if (platform === "pin") {
        const res = await jerexdPool.fetchPinterestMedia(url).catch(() => ({ items: [] }));
        if (res.items.length > 0) {
          const files = await downloadGenericCandidateBatch({
            prefix: "pin",
            items: res.items,
            jobDir,
            maxBytes,
            referer: "https://www.pinterest.com/",
          });
          if (files.length > 0) return { files, errors: [] };
        }
      } else if (platform === "threads") {
        const res = await jerexdPool.fetchThreadsMedia(url).catch(() => ({ items: [] }));
        if (res.items.length > 0) {
          const files = await downloadGenericCandidateBatch({
            prefix: "threads",
            items: res.items,
            jobDir,
            maxBytes,
            referer: "https://www.threads.net/",
          });
          if (files.length > 0) return { files, errors: [] };
        }
      } else if (platform === "capcut") {
        const res = await jerexdPool.fetchCapcutMedia(url).catch(() => ({ items: [] }));
        if (res.items.length > 0) {
          const files = await downloadGenericCandidateBatch({
            prefix: "capcut",
            items: res.items,
            jobDir,
            maxBytes,
          });
          if (files.length > 0) return { files, errors: [] };
        }
      } else if (platform === "spotify") {
        const res = await jerexdPool.fetchSpotifyTrack(url).catch(() => ({ track: null }));
        if (res.track) {
          const fullTitle = res.track.artist
            ? `${res.track.artist} - ${res.track.title}`
            : res.track.title;
          const dest = path.join(jobDir, "spotify_track.mp3");
          const ok = await streamHttpDownload({
            url: res.track.downloadUrl,
            destPath: dest,
            maxBytes,
          });
          if (ok && fs.existsSync(dest)) {
            return {
              files: [
                {
                  filePath: dest,
                  kind: "audio",
                  sizeBytes: fs.statSync(dest).size,
                  title: fullTitle,
                  fileName: sanitizeAudioFileName(fullTitle),
                },
              ],
              errors: [],
            };
          }
        }
      }
    }

    if (platform !== "spotify" && !ytDlpFirst) {
      const ytdlpFiles = await downloadWithYtDlp();
      if (ytdlpFiles.length > 0) {
        return { files: ytdlpFiles, errors: [] };
      }
    }
  } catch (err) {
    if (err instanceof FileTooLargeError) {
      const limitMb = Math.floor(maxBytes / (1024 * 1024));
      return {
        files: [],
        errors: [`Ukuran media (${err.message}) melebihi batas ${limitMb} MB.`],
      };
    }
    logger?.debug({ platform, err: String(err) }, "Unduhan platform tambahan gagal");
    return {
      files: [],
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }

  return {
    files: [],
    errors: [`Gagal mengunduh media dari ${platform.toUpperCase()} (pastikan tautan publik & valid).`],
  };
}

export async function searchAndDownloadSong(params: {
  readonly query: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly jerexdPool?: JereXdKeyPool;
  readonly logger?: Logger;
}): Promise<{
  readonly files: DownloadedMediaFile[];
  readonly trackMeta: { readonly title: string; readonly artist: string; readonly duration: string } | null;
  readonly errors: string[];
}> {
  const cleanQuery = params.query.trim();
  if (!cleanQuery) {
    return { files: [], trackMeta: null, errors: ["Judul lagu pencarian tidak boleh kosong."] };
  }

  // 1. Jalur cepat: JereXD `/api/downloader/play` (rotasi 2 akun)
  if (params.jerexdPool?.hasKeys) {
    try {
      const jere = await params.jerexdPool.fetchYoutubePlay(cleanQuery);
      if (jere.track) {
        const displayTitle = jere.track.artist
          ? `${jere.track.title} — ${jere.track.artist}`
          : jere.track.title;
        const dest = path.join(params.jobDir, "play_song.mp3");
        const ok = await streamHttpDownload({
          url: jere.track.downloadUrl,
          destPath: dest,
          maxBytes: params.maxBytes,
        });
        if (ok && fs.existsSync(dest)) {
          return {
            files: [
              {
                filePath: dest,
                kind: "audio",
                sizeBytes: fs.statSync(dest).size,
                title: displayTitle,
                fileName: sanitizeAudioFileName(jere.track.title),
              },
            ],
            trackMeta: {
              title: jere.track.title,
              artist: jere.track.artist,
              duration: jere.track.duration,
            },
            errors: [],
          };
        }
      }
    } catch (err) {
      if (err instanceof FileTooLargeError) {
        return {
          files: [],
          trackMeta: null,
          errors: [`Ukuran audio (${err.message}) melebihi batas pengiriman.`],
        };
      }
      params.logger?.debug({ err: String(err) }, "JereXD play gagal, mencoba fallback yt-dlp ytsearch1");
    }
  }

  // 2. Fallback: yt-dlp `ytsearch1:<query>` (dibatasi durasi <= 15 menit)
  if (hasSystemBinary("yt-dlp")) {
    try {
      const maxMb = Math.max(5, Math.floor(params.maxBytes / (1024 * 1024)));
      const outTpl = path.join(params.jobDir, "play_ytdlp_%(title).60s.%(ext)s");
      const res = await measuredYtDlp("yt-dlp",
        [
          "--ignore-config",
          "--no-playlist",
          "--match-filter",
          "duration < 900 & !is_live",
          "--max-filesize",
          `${maxMb}M`,
          "-x",
          "--audio-format",
          "mp3",
          "--audio-quality",
          "0",
          "-o",
          outTpl,
          "--",
          `ytsearch1:${cleanQuery}`,
        ],
        90_000,
      );

      if (!res.timedOut) {
        const files = listDownloadedFiles(params.jobDir);
        if (files[0]) {
          const st = fs.statSync(files[0]);
          const baseTitle = path.basename(files[0], path.extname(files[0])).replace(/^play_ytdlp_/, "");
          return {
            files: [
              {
                filePath: files[0],
                kind: "audio",
                sizeBytes: st.size,
                title: baseTitle,
                fileName: sanitizeAudioFileName(baseTitle),
              },
            ],
            trackMeta: { title: baseTitle, artist: "YouTube", duration: "" },
            errors: [],
          };
        }
      }
    } catch (err) {
      params.logger?.debug({ err: String(err) }, "Fallback ytsearch1 gagal");
    }
  }

  return {
    files: [],
    trackMeta: null,
    errors: [`Lagu "${cleanQuery}" tidak ditemukan atau gagal diunduh.`],
  };
}
