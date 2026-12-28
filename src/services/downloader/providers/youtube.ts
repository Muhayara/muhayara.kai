import { downloadSignal, requireAccess } from "../../group-access.js";
import { noProviderResult, ranked, measuredYtDlp, providerSkipped } from "../provider-metrics.js";
import type { ProviderHealth } from "../provider-health.js";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { JereXdKeyPool } from "../jerexd-client.js";
import type {
  DownloadedMediaFile,
  YoutubeQualityOption,
  YoutubeVideoInfo,
} from "../types.js";
import { probeMediaFile } from "../media-normalizer.js";
import { isAllowedPlatformUrl, streamHttpDownload } from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles } from "../ytdlp-runner.js";

const MAX_DURATION_SEC = 3 * 3600; // 3 hours max (aligned with muhayara_kai_bot)
const QUALITY_TARGETS = [360, 480, 720, 1080] as const;
const MP3_KBPS = 192;
const FALLBACK_PLAYER_CLIENTS = "youtube:player_client=web_safari,web_embedded,tv,ios,mweb";

interface YtFormatRaw {
  readonly width?: number | null;
  readonly height?: number | null;
  readonly vcodec?: string | null;
  readonly acodec?: string | null;
  readonly ext?: string | null;
  readonly filesize?: number | null;
  readonly filesize_approx?: number | null;
  readonly tbr?: number | null;
  readonly abr?: number | null;
}

interface YtInfoRaw {
  readonly id?: string;
  readonly title?: string;
  readonly uploader?: string;
  readonly channel?: string;
  readonly duration?: number;
  readonly is_live?: boolean;
  readonly live_status?: string;
  readonly formats?: readonly YtFormatRaw[];
}

function shortEdgeRes(fmt: YtFormatRaw): number {
  const w = fmt.width ?? 0;
  const h = fmt.height ?? 0;
  return w > 0 && h > 0 ? Math.min(w, h) : h;
}

function estimateFormatBytes(fmt: YtFormatRaw | undefined, durationSec: number): number | null {
  if (!fmt) return null;
  const exact = fmt.filesize ?? fmt.filesize_approx;
  if (typeof exact === "number" && exact > 0) return Math.round(exact);
  if (typeof fmt.tbr === "number" && fmt.tbr > 0 && durationSec > 0) {
    return Math.round(((fmt.tbr * 1000) / 8) * durationSec);
  }
  return null;
}

function botCheck(message: string): boolean {
  return /confirm (?:that )?you.{0,5}re not a bot|confirm you are not a bot|bot check|automated traffic/i.test(message);
}

function retryPublicClient(message: string): boolean {
  return botCheck(message) || /403|unavailable|requested format|signature solving|nsig extraction/i.test(message);
}

function publicClientArgs(): string[] {
  return ["--js-runtimes", "node", "--extractor-args", FALLBACK_PLAYER_CLIENTS];
}

export function canonicalYoutubeUrl(raw: string): string {
  if (!isAllowedPlatformUrl(raw, "yt")) throw new Error("URL YouTube tidak valid.");
  const parsed = new URL(raw);
  const id = parsed.hostname.endsWith("youtu.be") ? parsed.pathname.split("/")[1]
    : parsed.pathname === "/watch" ? parsed.searchParams.get("v")
    : parsed.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})(?:\/|$)/)?.[1];
  return id && /^[\w-]{11}$/.test(id) ? "https://www.youtube.com/watch?v=" + id : raw;
}

export function friendlyYoutubeError(stderrOrMsg: string): string {
  const lower = stderrOrMsg.toLowerCase();
  if (lower.includes("yt-dlp` belum terpasang")) return "yt-dlp belum terpasang di bot.";
  if (botCheck(lower)) return "YouTube meminta verifikasi anti-bot dari jaringan bot. Coba lagi nanti.";
  if (/age-restricted|confirm your age|age verification/.test(lower)) return "YouTube meminta verifikasi usia untuk video ini.";
  if (lower.includes("private video")) return "Video YouTube ini bersifat privat.";
  if (lower === "cooldown") return "Jalur YouTube sedang dijeda. Coba lagi sebentar lagi.";
  if (/timeout|timed out/.test(lower)) return "Penyedia YouTube belum merespons. Coba lagi sebentar lagi.";
  if (/\b429\b|too many requests/.test(lower)) return "YouTube membatasi permintaan (HTTP 429). Coba lagi nanti.";
  if (lower.includes("403")) return "YouTube menolak permintaan (HTTP 403). Coba lagi beberapa saat.";
  if (lower.includes("sign in")) return "YouTube meminta login untuk mengakses video ini.";
  if (lower.includes("requested format")) return "Format yang diminta tidak tersedia. Coba resolusi lain.";
  if (lower.includes("unavailable") || lower.includes("removed")) {
    return "Video tidak tersedia atau sudah dihapus.";
  }
  if (lower.includes("max-filesize") || lower.includes("larger than max-filesize")) {
    return "Ukuran file melebihi batas MAX_MEDIA_MB yang dikonfigurasi.";
  }
  return "Gagal memproses video YouTube.";
}

function getCookieArgs(cookiesDir: string): string[] {
  const cookiePath = path.resolve(cookiesDir, "youtube_cookies.txt");
  return fs.existsSync(cookiePath) ? ["--cookies", cookiePath] : [];
}

function clientRoute(cookies: readonly string[], fallback: boolean): string {
  return cookies.length ? "yt-auth" : fallback ? "yt-alt" : "yt-public";
}

function pauseFailedRoute(health: ProviderHealth | undefined, route: string, error: string, timedOut: boolean) {
  if (/\b429\b|too many requests/i.test(error)) health?.pause("yt-rate", 60_000);
  else if (timedOut || botCheck(error)) health?.pause(route);
}

type YoutubeTargets = Pick<YoutubeVideoInfo, "title" | "url" | "options"> & { readonly unverified: true };

export async function analyzeYoutubeVideo(params: {
  readonly signal?: AbortSignal;
  readonly hasBackup?: boolean;
  readonly logger?: Logger;
  readonly health?: ProviderHealth;
  readonly url: string;
  readonly cookiesDir: string;
}): Promise<YoutubeVideoInfo | YoutubeTargets> {
  const url = canonicalYoutubeUrl(params.url);
  const cookieArgs = getCookieArgs(params.cookiesDir);
  let rawJson = "";
  let blocked = false;
  let lastErr = "";

  for (const phaseCookies of cookieArgs.length ? [[], cookieArgs] : [[]]) {
    for (const useFallback of phaseCookies.length ? [false] : ranked([false, true], fallback => clientRoute(phaseCookies, fallback))) {
      requireAccess();
      const route = clientRoute(phaseCookies, useFallback);
      if (params.health?.remaining("yt-rate")) { providerSkipped(); lastErr = "429"; break; }
      if (params.health?.remaining(route)) { providerSkipped(); lastErr ||= "cooldown"; continue; }
      const args = ["--ignore-config", "--no-playlist", "--dump-single-json", "--skip-download", ...phaseCookies];
      if (useFallback) {
        args.push(...publicClientArgs());
      }
      args.push("--", url);

      if (!hasSystemBinary("yt-dlp")) {
        lastErr = "Binary `yt-dlp` belum terpasang";
        break;
      }
      params.signal?.throwIfAborted();
      const res = await measuredYtDlp(route, args, 9000, undefined, params.signal);
      params.signal?.throwIfAborted();
      if (res.code === 0 && res.stdout.trim().startsWith("{")) {
        rawJson = res.stdout;
        break;
      }
      if (!res.code) noProviderResult();
      lastErr = res.timedOut ? "timeout" : res.stderr || "extract failed";
      pauseFailedRoute(params.health, route, lastErr, res.timedOut);
      blocked ||= botCheck(lastErr);
      if (!phaseCookies.length && (res.timedOut || retryPublicClient(lastErr))) {
        continue;
      }
      break;
    }

    if (rawJson) break;
  }

  if (!rawJson) {
    const restricted = /private video|age-restricted|confirm your age|age verification|video (?:unavailable|removed)/i.test(lastErr);
    const temporary = !restricted && (botCheck(lastErr) ||
      /timeout|cooldown|timed out|\b(403|429)\b|too many requests|signature solving|nsig extraction|yt-dlp` belum terpasang/i.test(lastErr));
    const canOffer = temporary && params.hasBackup && /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(url);
    const reason = friendlyYoutubeError(blocked && !cookieArgs.length ? "bot check" : lastErr);
    params.logger?.warn({ reason, hasBackup: !!params.hasBackup, offeredTargets: !!canOffer }, "Analisis metadata YouTube gagal");
    if (!canOffer) throw new Error(reason);

    // No format list from yt-dlp. Do not spend an API request or claim that
    // these targets exist. The selected download will probe the actual file.
    return {
      unverified: true,
      title: "YouTube",
      url,
      options: [
        ...QUALITY_TARGETS.map(t => ({ key: String(t), label: t + "p", estimatedBytes: null })),
        { key: "audio", label: "Audio", estimatedBytes: null },
      ],
    };
  }

  const info = JSON.parse(rawJson) as YtInfoRaw;
  if (info.is_live || info.live_status === "is_live" || info.live_status === "is_upcoming") {
    throw new Error("Live stream atau premiere yang belum dimulai tidak didukung.");
  }

  const durationSec = Math.round(info.duration ?? 0);
  if (durationSec > MAX_DURATION_SEC) {
    throw new Error("Video terlalu panjang (maksimal 3 jam).");
  }

  const formats = info.formats ?? [];
  const videoFormats = formats.filter((f) => f.vcodec && f.vcodec !== "none" && shortEdgeRes(f) > 0);
  const audioFormats = formats.filter((f) => f.vcodec === "none" && f.acodec && f.acodec !== "none");

  const bestAudio = [...audioFormats].sort(
    (a, b) => Number(b.ext === "m4a") - Number(a.ext === "m4a") || (b.abr ?? b.tbr ?? 0) - (a.abr ?? a.tbr ?? 0),
  )[0];
  const audioSize = estimateFormatBytes(bestAudio, durationSec);

  const maxRes = videoFormats.reduce((acc, f) => Math.max(acc, shortEdgeRes(f)), 0);
  const targets = QUALITY_TARGETS.filter((t) => t <= maxRes);
  if (targets.length === 0 && maxRes > 0) {
    targets.push(360);
  }

  const options: YoutubeQualityOption[] = [];
  for (const t of targets) {
    const candidates = videoFormats
      .filter((f) => shortEdgeRes(f) <= t)
      .sort(
        (a, b) =>
          shortEdgeRes(b) - shortEdgeRes(a) ||
          Number((b.vcodec ?? "").startsWith("avc")) - Number((a.vcodec ?? "").startsWith("avc")) ||
          (b.tbr ?? 0) - (a.tbr ?? 0),
      );
    const vSize = estimateFormatBytes(candidates[0], durationSec);
    options.push({
      key: String(t),
      label: `${t}p`,
      estimatedBytes: vSize !== null ? vSize + (audioSize ?? 0) : null,
    });
  }

  const hasFfmpeg = hasSystemBinary("ffmpeg");
  options.push({
    key: "audio",
    label: hasFfmpeg ? "Audio MP3" : "Audio M4A",
    estimatedBytes:
      hasFfmpeg && durationSec > 0
        ? Math.round(((MP3_KBPS * 1000) / 8) * durationSec)
        : audioSize,
  });

  return {
    id: info.id ?? "yt",
    url: params.url,
    title: info.title ?? "YouTube Video",
    uploader: info.uploader ?? info.channel ?? "-",
    durationSec,
    options,
  };
}

export function normalizeYoutubeQualityArg(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim().toLowerCase().replace(/p$/i, "");
  if (clean === "mp3" || clean === "audio" || clean === "m4a") return "audio";
  if (["360", "480", "720", "1080"].includes(clean)) return clean;
  return null;
}

export async function downloadYoutubeMedia(params: {
  readonly url: string;
  readonly quality: string; // "360" | "480" | "720" | "1080" | "audio"
  readonly jobDir: string;
  readonly maxWhatsappBytes: number;
  readonly cookiesDir: string;
  readonly jerexdPool?: JereXdKeyPool;
  readonly logger?: Logger;
}): Promise<{
  files: DownloadedMediaFile[];
  errors: string[];
  alternative?: { file: DownloadedMediaFile; height: number };
}> {
  const url = canonicalYoutubeUrl(params.url);
  const cookieArgs = getCookieArgs(params.cookiesDir);
  const hasFfmpeg = hasSystemBinary("ffmpeg");
  const isAudio = params.quality === "audio";
  let lastErr = "";
  const health = params.jerexdPool?.health;
  const reserve = path.join(params.jobDir, "lower.mp4");
  let bestLower = 0;
  let blocked = false;

  async function validVideo(file: string, requireAudio = false): Promise<boolean> {
    const probe = await probeMediaFile(file);
    const video = probe?.streams?.find(s => s.codec_type === "video" && !s.disposition?.attached_pic);
    if (!video?.width || !video.height || (requireAudio && !probe?.streams?.some(s => s.codec_type === "audio"))) return false;
    if (Number(probe?.format?.duration) > MAX_DURATION_SEC) return false;
    const actual = Math.min(video.width, video.height);
    if (params.quality === "1080" && actual < 1080) {
      if (actual > bestLower && probe?.streams?.some(s => s.codec_type === "audio")) {
        fs.renameSync(file, reserve);
        bestLower = actual;
      }
      return false;
    }
    return true;
  }

  async function tryYtDlp(phaseCookies: readonly string[]): Promise<{ files: DownloadedMediaFile[]; errors: string[] } | null> {
    for (const useFallback of phaseCookies.length ? [false] : ranked([false, true], fallback => clientRoute(phaseCookies, fallback))) {
      const route = clientRoute(phaseCookies, useFallback);
      if (health?.remaining("yt-rate")) { providerSkipped(); lastErr = "429"; break; }
      if (health?.remaining(route)) { providerSkipped(); lastErr ||= "cooldown"; continue; }
      // Bersihkan sisa percobaan sebelumnya di jobDir
      for (const existing of fs.readdirSync(params.jobDir)) {
        if (existing === "lower.mp4") continue;
        fs.rmSync(path.join(params.jobDir, existing), { recursive: true, force: true });
      }

      const outTpl = path.join(params.jobDir, "%(title).60B_%(id)s.%(ext)s");
      const args: string[] = [
        "--ignore-config",
        "--no-playlist",
        "--restrict-filenames",
        "--max-filesize",
        String(params.maxWhatsappBytes),
        "--match-filter",
        `!is_live & duration <= ${MAX_DURATION_SEC}`,
        ...phaseCookies,
        "-o",
        outTpl,
      ];

      if (useFallback) {
        args.push(...publicClientArgs());
      }

      if (isAudio) {
        if (hasFfmpeg) {
          args.push(
            "-f",
            "ba/b",
            "-x",
            "--audio-format",
            "mp3",
            "--audio-quality",
            `${MP3_KBPS}K`,
            "--embed-metadata",
          );
        } else {
          args.push("-f", "ba[ext=m4a]/ba");
        }
      } else {
        args.push("-S", `res:${params.quality},vcodec:h264,acodec:aac,ext:mp4:m4a`);
        if (!hasFfmpeg) {
          args.push("-f", "b");
        } else {
          args.push("-f", "bv*+ba/b", "--merge-output-format", "mp4");
        }
      }

      args.push("--", url);

      try {
        const res = await measuredYtDlp(route, args, 360_000, useFallback ? 12_000 : 8000, downloadSignal.getStore());
        const files = listDownloadedFiles(params.jobDir).filter(file => file !== reserve);
        if (!res.timedOut && res.code === 0 && files.length > 0) {
          // Ambil file hasil utama (terbesar jika ada file pendamping)
          const sortedBySize = [...files].sort(
            (a, b) => fs.statSync(b).size - fs.statSync(a).size,
          );
          const primary = sortedBySize[0];
          if (!primary) break;

          const sizeBytes = fs.statSync(primary).size;
          if (sizeBytes > params.maxWhatsappBytes) {
            fs.rmSync(primary, { force: true });
            const limitMb = Math.round(params.maxWhatsappBytes / (1024 * 1024));
            return {
              files: [],
              errors: [
                `Ukuran file (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB) melebihi batas MAX_MEDIA_MB (${limitMb} MB). Naikkan MAX_MEDIA_MB di .env atau pilih resolusi lebih rendah.`,
              ],
            };
          }

          if (!isAudio && params.quality === "1080" && !(await validVideo(primary))) {
            continue;
          }
          const cleanDisplayName = path
            .basename(primary)
            .replace(/_[A-Za-z0-9_-]{11}(\.\w+)$/, "$1");
          return {
            files: [
              {
                filePath: primary,
                kind: isAudio ? "audio" : "video",
                sizeBytes,
                fileName: cleanDisplayName,
              },
            ],
            errors: [],
          };
        }

        lastErr = res.timedOut ? "timeout" : res.stderr || "yt-dlp gagal";
        pauseFailedRoute(health, route, lastErr, res.timedOut);
        blocked ||= botCheck(lastErr);
        params.logger?.debug({
          route, timedOut: res.timedOut, botCheck: botCheck(lastErr), rateLimited: !!health?.remaining("yt-rate"),
        }, "Jalur YouTube gagal");
        if (!phaseCookies.length && (res.timedOut || retryPublicClient(lastErr))) {
          continue;
        }
        break;
      } catch (err) {
        requireAccess();
        lastErr = err instanceof Error ? err.message : String(err);
        break;
      }
    }
    return null;
  }

  const publicResult = await tryYtDlp([]);
  requireAccess();
  if (publicResult) return publicResult;

  // Fallback JereXD Multi-Key Pool bila yt-dlp lokal diblokir 403 / bot-check oleh YouTube
  if (params.jerexdPool?.hasKeys) {
    try {
      if (isAudio) {
        const playRes = await params.jerexdPool.fetchYoutubePlay(url);
        if (playRes.track) {
          const dest = path.join(params.jobDir, "yt_jerexd.mp3");
          const ok = await streamHttpDownload({
            url: playRes.track.downloadUrl,
            destPath: dest,
            maxBytes: params.maxWhatsappBytes,
          });
          if (ok && fs.existsSync(dest)) {
            const safeName =
              playRes.track.title.replace(/[<>:"/\\|?*\x00-\x1F]/g, " ").trim().slice(0, 70) ||
              "youtube_audio";
            return {
              files: [
                {
                  filePath: dest,
                  kind: "audio",
                  sizeBytes: fs.statSync(dest).size,
                  fileName: `${safeName}.mp3`,
                },
              ],
              errors: [],
            };
          }
        }
      } else {
        let mp4Res = await params.jerexdPool.fetchYoutubeMp4(url, params.quality);
        // Some providers return an empty list for unsupported HD requests.
        if (!mp4Res.items.length && params.quality === "1080" && !bestLower) {
          mp4Res = await params.jerexdPool.fetchYoutubeMp4(url, "360");
        }
        if (mp4Res.items[0]) {
          const dest = path.join(params.jobDir, "yt_jerexd.mp4");
          const ok = await streamHttpDownload({
            url: mp4Res.items[0].url,
            destPath: dest,
            maxBytes: params.maxWhatsappBytes,
          });
          if (ok && fs.existsSync(dest) && await validVideo(dest, true)) {
            return {
              files: [
                {
                  filePath: dest,
                  kind: "video",
                  sizeBytes: fs.statSync(dest).size,
                  fileName: `${(mp4Res.items[0].title ?? "youtube_video").replace(/[<>:"/\\|?*\x00-\x1F]/g, " ").trim().slice(0, 70)}.mp4`,
                },
              ],
              errors: [],
            };
          }
        }
      }
    } catch (err) {
      requireAccess();
      params.logger?.debug({ type: err instanceof Error ? err.name : "unknown" }, "Fallback JereXD YouTube gagal");
    }
  }

  if (cookieArgs.length) {
    const authenticatedResult = await tryYtDlp(cookieArgs);
    if (authenticatedResult) return authenticatedResult;
  }

  return {
    files: [],
    ...(bestLower ? {
      alternative: {
        height: bestLower,
        file: { filePath: reserve, kind: "video" as const, fileName: `youtube_${bestLower}p.mp4` },
      },
    } : {}),
    errors: [bestLower
      ? `1080p belum tersedia dari sumber yang berhasil diakses. Resolusi tertinggi yang diterima ${bestLower}p. Coba kualitas lebih rendah.`
      : friendlyYoutubeError(blocked && !cookieArgs.length ? "bot check" : lastErr)],
  };
}
