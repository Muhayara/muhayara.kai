import { measuredYtDlp } from "../provider-metrics.js";
import { ProviderHealth } from "../provider-health.js";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import type { DownloadedMediaFile } from "../types.js";
import {
  assertSafePublicUrl,
  DEFAULT_HTTP_HEADERS,
  FileTooLargeError,
  hostnameMatches,
  safeFetchFollowingRedirects,
  streamHttpDownload,
} from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles } from "../ytdlp-runner.js";

const REDDIT_HOSTS = ["reddit.com", "redd.it"] as const;
const EXTERNAL_MEDIA_DOMAINS = [
  "redgifs.com",
  "imgur.com",
  "giphy.com",
  "tenor.com",
  "v.redd.it",
  "streamable.com",
] as const;

export interface ExtractedRedditItem {
  readonly url: string;
  readonly dashUrl: string | null;
  readonly ext: string;
  readonly kind: "video" | "image";
  readonly isGif?: boolean;
}

function asObj(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null ? (val as Record<string, unknown>) : null;
}

export function extractRedditPostItems(rawPostData: unknown): {
  items: ExtractedRedditItem[];
  externalUrl: string | null;
} {
  const postData = asObj(rawPostData);
  if (!postData) return { items: [], externalUrl: null };

  const items: ExtractedRedditItem[] = [];

  // 1. v.redd.it video
  const media = asObj(postData.media);
  const redditVideo = asObj(media?.reddit_video);
  const fallbackUrl =
    typeof redditVideo?.fallback_url === "string" ? redditVideo.fallback_url : null;
  if (fallbackUrl) {
    const dashUrl =
      redditVideo?.has_audio && typeof redditVideo.dash_url === "string"
        ? redditVideo.dash_url
        : null;
    return {
      items: [{ url: fallbackUrl, dashUrl, ext: ".mp4", kind: "video" }],
      externalUrl: null,
    };
  }

  // 2. Reddit Gallery
  const galleryData = asObj(postData.gallery_data);
  const mediaMetadata = asObj(postData.media_metadata);
  if (galleryData && mediaMetadata && Array.isArray(galleryData.items)) {
    for (const rawGalleryItem of galleryData.items) {
      const gItem = asObj(rawGalleryItem);
      const mediaId = typeof gItem?.media_id === "string" ? gItem.media_id : "";
      const meta = mediaId ? asObj(mediaMetadata[mediaId]) : null;
      const source = asObj(meta?.s);
      if (!source) continue;

      const gifUrl =
        typeof source.gif === "string" ? source.gif.replaceAll("&amp;", "&") : "";
      if (gifUrl) {
        items.push({ url: gifUrl, dashUrl: null, ext: ".gif", kind: "image", isGif: true });
        continue;
      }

      const mp4Url =
        typeof source.mp4 === "string" ? source.mp4.replaceAll("&amp;", "&") : "";
      if (mp4Url) {
        items.push({ url: mp4Url, dashUrl: null, ext: ".mp4", kind: "video", isGif: true });
        continue;
      }

      const imgUrl = typeof source.u === "string" ? source.u.replaceAll("&amp;", "&") : "";
      if (imgUrl) {
        const ext = imgUrl.includes(".png") ? ".png" : ".jpg";
        items.push({ url: imgUrl, dashUrl: null, ext, kind: "image" });
      }
    }
  }

  // 3. Direct image / GIF
  if (items.length === 0 && typeof postData.url === "string") {
    const directUrl = postData.url;
    const directMatch = /\.(jpg|jpeg|png|gif|mp4)(\?|$)/i.exec(directUrl);
    if (directMatch?.[1]) {
      const ext = `.${directMatch[1].toLowerCase()}`;
      items.push({
        url: directUrl,
        dashUrl: null,
        ext,
        kind: ext === ".mp4" ? "video" : "image",
        isGif: ext === ".gif",
      });
    } else if (hostnameMatches(directUrl, EXTERNAL_MEDIA_DOMAINS)) {
      return { items: [], externalUrl: directUrl };
    }
  }

  return { items, externalUrl: null };
}

function loadRedditCookieHeader(cookiesDir: string): string | null {
  const cookieFile = path.resolve(cookiesDir, "reddit_cookies.json");
  if (!fs.existsSync(cookieFile)) return null;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(cookieFile, "utf8"));
    if (!Array.isArray(parsed)) return null;
    const pairs: string[] = [];
    for (const item of parsed) {
      const rec = asObj(item);
      if (typeof rec?.name === "string" && typeof rec?.value === "string") {
        pairs.push(`${rec.name}=${rec.value}`);
      }
    }
    return pairs.length > 0 ? pairs.join("; ") : null;
  } catch {
    return null;
  }
}

async function fetchRedditListingJson(params: {
  readonly health: ProviderHealth;
  readonly cleanUrl: string;
  readonly cookieHeader?: string;
  readonly proxyUrl: string;
  readonly proxySecret: string;
}): Promise<unknown> {
  const cookieHeader = params.cookieHeader;
  const headers: Record<string, string> = cookieHeader
    ? { ...DEFAULT_HTTP_HEADERS, Accept: "application/json", Cookie: cookieHeader }
    : { "User-Agent": "linux:muhayara.kai.wabot:v1.0", Accept: "application/json" };

  try {
    const route = cookieHeader ? "reddit-auth" : "reddit";
    return await params.health.json(route, 5000, async signal => {
      const options = { headers, signal, allowedRedirectDomains: REDDIT_HOSTS };
      const { response: page, finalUrl } = await safeFetchFollowingRedirects(params.cleanUrl, options);
      params.health.checkResponse(route, page);
      await page.body?.cancel().catch(() => {});
      const resolvedClean = finalUrl.split("?")[0]?.replace(/\/+$/, "") ?? finalUrl;
      const targetBase = cookieHeader
        ? resolvedClean
        : resolvedClean.replace(/^https?:\/\/[^/]+/i, "https://old.reddit.com");
      return (await safeFetchFollowingRedirects(`${targetBase}/.json?raw_json=1`, options)).response;
    }, 4 * 1024 * 1024);
  } catch {
    // Try next strategy
  }

  // 2. Optional Cloudflare Worker Proxy (compatible with worker_secure.js)
  if (
    !cookieHeader &&
    params.proxyUrl &&
    !params.proxyUrl.includes("<") &&
    !params.proxyUrl.includes("subdomain")
  ) {
    try {
      const proxyTarget = new URL(params.proxyUrl);
      if (proxyTarget.protocol !== "https:") return null;
      proxyTarget.searchParams.set("url", params.cleanUrl);
      await assertSafePublicUrl(proxyTarget.toString());
      return await params.health.json("reddit-proxy", 5000, signal => fetch(proxyTarget.toString(), {
        headers: params.proxySecret ? { "X-Proxy-Secret": params.proxySecret } : {},
        redirect: "error",
        signal,
      }), 4 * 1024 * 1024);
    } catch {
      // Ignore proxy failure
    }
  }

  return null;
}

function hasMp4MagicBytes(filePath: string): boolean {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    return bytesRead >= 8 && buf.subarray(4, 8).toString("ascii") === "ftyp";
  } catch {
    return false;
  }
}

export async function downloadRedditMedia(params: {
  readonly health?: ProviderHealth;
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly cookiesDir: string;
  readonly proxyUrl: string;
  readonly proxySecret: string;
  readonly logger?: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[] }> {
  const cleanUrl = params.url.split("?")[0]?.replace(/\/+$/, "") ?? params.url;
  const errors: string[] = [];

  async function downloadListing(listing: unknown): Promise<{ files: DownloadedMediaFile[]; errors: string[] } | null> {
    if (Array.isArray(listing)) {
      const firstListing = asObj(listing[0]);
      const listingData = asObj(firstListing?.data);
      const children = Array.isArray(listingData?.children) ? listingData.children : [];

      for (const child of children) {
        const postObj = asObj(child);
        const extracted = extractRedditPostItems(postObj?.data);

        if (extracted.externalUrl && hasSystemBinary("yt-dlp")) {
          const extTpl = path.join(params.jobDir, "reddit_ext_%(autonumber)s.%(ext)s");
          await measuredYtDlp("attachment",
            [
              "--ignore-config",
            "--max-filesize",
              String(params.maxBytes),
              "-S",
              "vcodec:h264,acodec:aac,ext:mp4:m4a",
              "--merge-output-format",
              "mp4",
              "-o",
              extTpl,
              "--",
              extracted.externalUrl,
            ],
            90_000,
          ).catch(() => {});
          const extFiles = listDownloadedFiles(params.jobDir).filter((fp) => path.basename(fp).startsWith("reddit_ext_"));
          if (extFiles.length > 0) {
            return {
              files: extFiles.map((fp) => ({
                filePath: fp,
                kind: /\.(mp4|mkv|webm|mov)$/i.test(fp) ? "video" : "image",
              })),
              errors,
            };
          }
        }

        if (extracted.items.length > 0) {
          const downloaded: DownloadedMediaFile[] = [];
          for (const [idx, item] of extracted.items.entries()) {
            // Merge v.redd.it DASH video + audio when yt-dlp + ffmpeg exist
            if (
              item.dashUrl &&
              hostnameMatches(item.dashUrl, ["v.redd.it"]) &&
              hasSystemBinary("yt-dlp") &&
              hasSystemBinary("ffmpeg")
            ) {
              const dashDir = path.join(params.jobDir, `dash_${idx + 1}`);
              fs.mkdirSync(dashDir, { recursive: true });
              await measuredYtDlp("attachment",
                [
                  "-S",
                  "vcodec:h264,acodec:aac,ext:mp4:m4a",
                  "-f",
                  "bv*[height<=1080]+ba/b",
                  "--merge-output-format",
                  "mp4",
                  "--ignore-config",
            "--max-filesize",
                  String(params.maxBytes),
                  "-o",
                  path.join(dashDir, `reddit_${idx + 1}.%(ext)s`),
                  "--",
                  item.dashUrl,
                ],
                90_000,
              ).catch(() => {});
              const merged = listDownloadedFiles(dashDir)[0];
              if (merged) {
                downloaded.push({ filePath: merged, kind: "video" });
                continue;
              }
            }

            let dest = path.join(params.jobDir, `reddit_${idx + 1}${item.ext}`);
            try {
              const ok = await streamHttpDownload({
                url: item.url,
                destPath: dest,
                maxBytes: params.maxBytes,
              });
              if (!ok) continue;

              let kind = item.kind;
              if (hasMp4MagicBytes(dest) && !dest.endsWith(".mp4")) {
                const mp4Dest = `${dest}.mp4`;
                fs.renameSync(dest, mp4Dest);
                dest = mp4Dest;
                kind = "video";
              }
              downloaded.push({ filePath: dest, kind, isGif: item.isGif });
            } catch (err) {
              if (err instanceof FileTooLargeError) {
                errors.push(`Media Reddit #${idx + 1} terlalu besar (${err.message}).`);
              }
            }
          }

          if (downloaded.length > 0) {
            return { files: downloaded, errors };
          }
        }
      }
    }
    return null;
  }

  const lookup = { health: params.health ?? new ProviderHealth(), cleanUrl, proxyUrl: params.proxyUrl, proxySecret: params.proxySecret };
  const publicResult = await downloadListing(await fetchRedditListingJson(lookup));
  if (publicResult) return publicResult;

  // Fallback yt-dlp langsung
  if (hasSystemBinary("yt-dlp")) {
    const outTpl = path.join(params.jobDir, "reddit_fb_%(autonumber)s.%(ext)s");
    await measuredYtDlp("yt-dlp",
      [
        "--ignore-config",
        "--max-filesize",
        String(params.maxBytes),
        "-S",
        "vcodec:h264,acodec:aac,ext:mp4:m4a",
        "--merge-output-format",
        "mp4",
        "-o",
        outTpl,
        "--",
        cleanUrl,
      ],
      90_000,
    ).catch(() => {});
    const fbFiles = listDownloadedFiles(params.jobDir).filter((fp) => path.basename(fp).startsWith("reddit_fb_"));
    if (fbFiles.length > 0) {
      return {
        files: fbFiles.map((fp) => ({
          filePath: fp,
          kind: /\.(mp4|mkv|webm|mov)$/i.test(fp) ? "video" : "image",
        })),
        errors,
      };
    }
  }

  const cookieHeader = loadRedditCookieHeader(params.cookiesDir);
  if (cookieHeader) {
    const authenticatedResult = await downloadListing(await fetchRedditListingJson({ ...lookup, cookieHeader }));
    if (authenticatedResult) return authenticatedResult;
  }

  if (errors.length === 0) {
    errors.push(
      "Gagal mengambil media dari Reddit (pastikan link berisi media, atau tambahkan reddit_cookies.json di data/cookies/).",
    );
  }
  return { files: [], errors };
}
