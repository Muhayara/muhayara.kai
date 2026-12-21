import { LRUCache } from "lru-cache";
import { z } from "zod";
import { canonicalYoutubeUrl, friendlyYoutubeError } from "../downloader/providers/youtube.js";
import { assertSafePublicUrl, hostnameMatches, readProviderJson, safeFetchFollowingRedirects,
  streamHttpDownload } from "../downloader/url-guard.js";
import { runYtDlp } from "../downloader/ytdlp-runner.js";
import { LocalMediaError } from "../media/local-media.js";
import { durationError } from "./transcribe.js";

const track = z.record(z.string(), z.array(z.object({ ext: z.string(), url: z.string() })));
const metadata = z.object({
  duration: z.number().positive(), is_live: z.boolean().nullish(), url: z.string().nullish(),
  subtitles: track.nullish(), automatic_captions: track.nullish(),
});
const captions = z.object({ events: z.array(z.object({
  segs: z.array(z.object({ utf8: z.string() })).optional(),
})).max(30000) });

export function videoUrl(input: string) {
  try {
    if (!z.url().safeParse(input).success || !/^https?:\/\//i.test(input)) return null;
    const url = canonicalYoutubeUrl(input);
    return /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(url) ? url : null;
  } catch { return null; }
}

export function cleanCaptions(data: unknown) {
  const lines: string[] = [];
  for (const event of captions.parse(data).events) {
    const line = event.segs?.map(seg => seg.utf8).join("").replace(/\s+/g, " ").trim();
    if (line && line !== lines.at(-1)) lines.push(line);
  }
  return lines.join("\n");
}

function sources(tracks: z.infer<typeof track> = {}) {
  const rank = (lang: string) => /-orig$/.test(lang) ? 0 : /^id\b/.test(lang) ? 1 : /^en\b/.test(lang) ? 2 : 3;
  return Object.keys(tracks).filter(lang => lang !== "live_chat").sort((a, b) => rank(a) - rank(b))
    .map(key => tracks[key]?.find(t => t.ext === "json3")?.url)
    .filter((url): url is string => !!url && url.startsWith("https://") && hostnameMatches(url, ["youtube.com"]));
}

// Only cache successful public captions, never signed URLs, audio, or private media.
const cache = new LRUCache<string, string>({ max: 8, ttl: 300_000 });

export async function youtubeText(url: string, audioPath?: string): Promise<string> {
  const canonical = videoUrl(url);
  if (!canonical) throw new LocalMediaError("Tautan video YouTube tidak valid.");
  if (audioPath) return lookup(canonical, audioPath);
  const cached = cache.get(canonical);
  if (cached) return cached;
  // YouTube can intermittently return a valid player response with no tracks.
  const text = await lookup(canonical) || await lookup(canonical, undefined, true);
  if (text && text.length <= 100000) cache.set(canonical, text);
  return text;
}

async function lookup(canonical: string, audioPath?: string, final = false): Promise<string> {
  try {
    await assertSafePublicUrl(canonical);
    const result = await runYtDlp(["--ignore-config", "--no-playlist", "--skip-download", "--socket-timeout", "8",
      "--extractor-retries", "1", "--retries", "0", "--js-runtimes", "node",
      ...(audioPath ? ["-f", "bestaudio[protocol=https][ext=m4a]/bestaudio[protocol=https]"]
        : ["--ignore-no-formats-error"]),
      "--print", audioPath ? "%(.{duration,is_live,url})j" : "%(.{duration,is_live,subtitles,automatic_captions})j",
      "--", canonical], 25000);
    if (result.code !== 0) throw new LocalMediaError(friendlyYoutubeError(result.stderr));
    const info = metadata.parse(JSON.parse(result.stdout));
    if (info.is_live || info.duration > 3600) throw new LocalMediaError("Gunakan video publik non-live maksimal 60 menit.");
    if (audioPath) {
      if (info.duration > 300) throw new LocalMediaError(durationError);
      if (!info.url?.startsWith("https://") || !hostnameMatches(info.url, ["googlevideo.com"]) ||
          !await streamHttpDownload({ url: info.url, destPath: audioPath, maxBytes: 35 * 1024 * 1024,
            signal: AbortSignal.timeout(45000) })) throw new LocalMediaError("Audio YouTube tidak tersedia.");
      return "";
    }
    const urls = [...sources(info.subtitles ?? {}).slice(0, 2), ...sources(info.automatic_captions ?? {}).slice(0, 2)];
    let failed = false;
    for (const source of urls) {
      try {
        const { response } = await safeFetchFollowingRedirects(source, {
          allowedRedirectDomains: ["youtube.com"], timeoutMs: 6500,
        });
        if (response.status === 429) {
          await response.body?.cancel();
          throw new LocalMediaError("YouTube membatasi permintaan subtitle. Coba lagi nanti.");
        }
        if (!response.ok) { await response.body?.cancel(); throw new Error(); }
        const text = cleanCaptions(await readProviderJson(response, 3 * 1024 * 1024));
        if (text) return text;
      } catch (err) { if (err instanceof LocalMediaError) throw err; failed = true; }
    }
    if (failed && final) throw new LocalMediaError("Subtitle YouTube gagal diambil. Coba lagi nanti.");
    if (final && info.duration > 300) throw new LocalMediaError("Subtitle tidak tersedia. Durasi melebihi batas transkripsi lokal 5 menit.");
    return "";
  } catch (error) {
    if (error instanceof LocalMediaError) throw error;
    throw new LocalMediaError("YouTube tidak dapat dibaca. Periksa akses video dan yt-dlp.");
  }
}
