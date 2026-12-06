import fs from "node:fs";
import path from "node:path";
import type { Logger } from "pino";
import { z } from "zod";
import type { DownloadedMediaFile } from "../types.js";
import { DEFAULT_HTTP_HEADERS, FileTooLargeError, streamHttpDownload } from "../url-guard.js";
import { hasSystemBinary, listDownloadedFiles, runYtDlp } from "../ytdlp-runner.js";

const ANYCAST_CDN_HOST = "scontent.cdninstagram.com";

const RAPIDAPI_HOST_PRIMARY = "instagram-looter2.p.rapidapi.com";
const RAPIDAPI_HOST_FALLBACK = "instagram-downloader-download-instagram-stories-videos4.p.rapidapi.com";
const RAPIDAPI_HOST_TERTIARY = "instagram-post-reels-stories-downloader-api.p.rapidapi.com";

export interface ExtractedIgMedia {
  readonly url: string;
  readonly ext: ".mp4" | ".jpg";
  readonly kind: "video" | "image";
}

const IgResourceSchema = z.object({ src: z.string().url().optional() });
const IgNodeSchema = z.object({
  is_video: z.boolean().optional(),
  media_type: z.number().optional(),
  video_url: z.string().url().optional(),
  display_url: z.string().url().optional(),
  display_resources: z.array(IgResourceSchema).optional(),
});

const IgPrimaryResponseSchema = z.object({
  status: z.boolean().optional(),
  is_video: z.boolean().optional(),
  media_type: z.number().optional(),
  video_url: z.string().url().optional(),
  display_url: z.string().url().optional(),
  display_resources: z.array(IgResourceSchema).optional(),
  edge_sidecar_to_children: z
    .object({
      edges: z.array(z.object({ node: IgNodeSchema.optional() })).optional(),
    })
    .optional(),
});

const IgFallbackResponseSchema = z.object({
  media: z
    .array(
      z.object({
        url: z.string().url().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

const IgTertiaryResponseSchema = z.object({
  status: z.boolean().optional(),
  result: z
    .array(
      z.object({
        url: z.string().url().optional(),
        type: z.string().optional(),
      }),
    )
    .optional(),
});

export function parseInstagramPrimaryJson(raw: unknown): ExtractedIgMedia[] {
  const parsed = IgPrimaryResponseSchema.safeParse(raw);
  if (!parsed.success || parsed.data.status === false) return [];

  const data = parsed.data;
  const edges = data.edge_sidecar_to_children?.edges ?? [];
  if (edges.length > 0) {
    const out: ExtractedIgMedia[] = [];
    for (const edge of edges) {
      const node = edge.node;
      if (!node) continue;
      if (node.is_video && node.video_url) {
        out.push({ url: node.video_url, ext: ".mp4", kind: "video" });
      } else {
        const bestImg = node.display_resources?.at(-1)?.src ?? node.display_url;
        if (bestImg) {
          out.push({ url: bestImg, ext: ".jpg", kind: "image" });
        }
      }
    }
    return out;
  }

  if ((data.is_video || data.media_type === 2) && data.video_url) {
    return [{ url: data.video_url, ext: ".mp4", kind: "video" }];
  }

  const singleImg = data.display_resources?.at(-1)?.src ?? data.display_url;
  if (singleImg) {
    return [{ url: singleImg, ext: ".jpg", kind: "image" }];
  }
  return [];
}

export function buildInstagramCdnCandidates(mediaUrl: string): string[] {
  const candidates = [mediaUrl];
  let parsed: URL;
  try {
    parsed = new URL(mediaUrl);
  } catch {
    return candidates;
  }

  const host = parsed.hostname.toLowerCase();
  if (!host || host === ANYCAST_CDN_HOST) {
    return candidates;
  }
  if (!host.endsWith(".fbcdn.net") && !host.endsWith(".cdninstagram.com")) {
    return candidates;
  }

  const swappedHost = new URL(parsed.toString());
  swappedHost.hostname = ANYCAST_CDN_HOST;
  const s1 = swappedHost.toString();
  if (!candidates.includes(s1)) {
    candidates.push(s1);
  }

  if (parsed.searchParams.has("_nc_ht")) {
    const swappedBoth = new URL(s1);
    swappedBoth.searchParams.set("_nc_ht", ANYCAST_CDN_HOST);
    const s2 = swappedBoth.toString();
    if (!candidates.includes(s2)) {
      candidates.push(s2);
    }
  }

  return candidates;
}

async function downloadWithIgCdnFallback(params: {
  readonly mediaUrl: string;
  readonly destPath: string;
  readonly maxBytes: number;
}): Promise<boolean> {
  const candidates = buildInstagramCdnCandidates(params.mediaUrl);
  let lastErr: unknown;

  for (const [idx, candidate] of candidates.entries()) {
    try {
      const ok = await streamHttpDownload({
        url: candidate,
        destPath: params.destPath,
        maxBytes: params.maxBytes,
        timeoutMs: idx === 0 ? 15_000 : 35_000,
      });
      if (ok) return true;
    } catch (err) {
      if (err instanceof FileTooLargeError) throw err;
      lastErr = err;
    }
  }

  if (lastErr) throw lastErr;
  return false;
}

async function fetchRapidApiJson(
  endpointUrl: string,
  host: string,
  rapidApiKey: string,
): Promise<unknown> {
  const resp = await fetch(endpointUrl, {
    headers: {
      ...DEFAULT_HTTP_HEADERS,
      "x-rapidapi-key": rapidApiKey,
      "x-rapidapi-host": host,
    },
    signal: AbortSignal.timeout(18_000),
  });
  if (!resp.ok) return null;
  return resp.json();
}

export async function downloadInstagramMedia(params: {
  readonly url: string;
  readonly jobDir: string;
  readonly maxBytes: number;
  readonly rapidApiKey: string;
  readonly cookiesDir: string;
  readonly logger?: Logger;
}): Promise<{ files: DownloadedMediaFile[]; errors: string[] }> {
  const match = /instagram\.com\/(?:p|reel|reels|tv)\/([A-Za-z0-9_-]+)/i.exec(params.url);
  if (!match?.[1]) {
    return {
      files: [],
      errors: ["Format link Instagram tidak dikenali (gunakan link Post / Reel / TV)."],
    };
  }

  const shortcode = match[1];
  const errors: string[] = [];
  let sawTooLarge = false;

  if (params.rapidApiKey) {
    const encoded = encodeURIComponent(params.url);
    const providers: Array<() => Promise<ExtractedIgMedia[]>> = [
      async () => {
        const json = await fetchRapidApiJson(
          `https://${RAPIDAPI_HOST_PRIMARY}/post?url=${encoded}`,
          RAPIDAPI_HOST_PRIMARY,
          params.rapidApiKey,
        );
        return parseInstagramPrimaryJson(json);
      },
      async () => {
        const json = await fetchRapidApiJson(
          `https://${RAPIDAPI_HOST_FALLBACK}/convert?url=${encoded}`,
          RAPIDAPI_HOST_FALLBACK,
          params.rapidApiKey,
        );
        const parsed = IgFallbackResponseSchema.safeParse(json);
        if (!parsed.success) return [];
        return (parsed.data.media ?? [])
          .filter((m): m is { url: string; type?: string } => typeof m.url === "string")
          .map((m) => ({
            url: m.url,
            ext: m.type === "video" ? (".mp4" as const) : (".jpg" as const),
            kind: m.type === "video" ? ("video" as const) : ("image" as const),
          }));
      },
      async () => {
        const json = await fetchRapidApiJson(
          `https://${RAPIDAPI_HOST_TERTIARY}/instagram/?url=${encoded}`,
          RAPIDAPI_HOST_TERTIARY,
          params.rapidApiKey,
        );
        const parsed = IgTertiaryResponseSchema.safeParse(json);
        if (!parsed.success || !parsed.data.status) return [];
        return (parsed.data.result ?? [])
          .filter((m): m is { url: string; type?: string } => typeof m.url === "string")
          .map((m) => ({
            url: m.url,
            ext: (m.type ?? "").includes("video") ? (".mp4" as const) : (".jpg" as const),
            kind: (m.type ?? "").includes("video") ? ("video" as const) : ("image" as const),
          }));
      },
    ];

    for (const fetchMedia of providers) {
      try {
        const items = await fetchMedia();
        if (items.length === 0) continue;

        const downloaded: DownloadedMediaFile[] = [];
        for (const [idx, item] of items.entries()) {
          const dest = path.join(params.jobDir, `ig_${shortcode}_${idx + 1}${item.ext}`);
          try {
            const ok = await downloadWithIgCdnFallback({
              mediaUrl: item.url,
              destPath: dest,
              maxBytes: params.maxBytes,
            });
            if (ok) {
              downloaded.push({ filePath: dest, kind: item.kind });
            }
          } catch (err) {
            if (err instanceof FileTooLargeError) {
              sawTooLarge = true;
              errors.push(`Media IG #${idx + 1} terlalu besar (${err.message}).`);
            }
          }
        }

        if (downloaded.length > 0) {
          return { files: downloaded, errors };
        }
      } catch (err) {
        params.logger?.debug({ err: String(err), shortcode }, "Provider RapidAPI IG gagal");
      }
    }
  }

  // Fallback langsung via yt-dlp (bekerja tanpa RAPIDAPI_KEY untuk konten publik / cookie lokal)
  if (!sawTooLarge && hasSystemBinary("yt-dlp")) {
    try {
      const cookiePath = path.resolve(params.cookiesDir, "ig_cookies.txt");
      const outTpl = path.join(params.jobDir, `ig_${shortcode}_%(autonumber)s.%(ext)s`);
      const args = [
        "--max-filesize",
        String(params.maxBytes),
        "--merge-output-format",
        "mp4",
        "-f",
        hasSystemBinary("ffmpeg") ? "bv*+ba/b" : "b",
        "-o",
        outTpl,
      ];
      if (fs.existsSync(cookiePath)) {
        args.push("--cookies", cookiePath);
      }
      args.push("--", params.url);

      await runYtDlp(args, 90_000);
      const files = listDownloadedFiles(params.jobDir);
      if (files.length > 0) {
        return {
          files: files.map((fp) => ({
            filePath: fp,
            kind: /\.(mp4|mkv|webm|mov)$/i.test(fp) ? "video" : "image",
          })),
          errors,
        };
      }
    } catch (err) {
      params.logger?.warn({ err: String(err), shortcode }, "Fallback yt-dlp IG gagal");
    }
  }

  if (errors.length === 0) {
    errors.push(
      "Gagal mengunduh dari Instagram (konten private, dihapus, atau butuh RAPIDAPI_KEY / ig_cookies.txt).",
    );
  }
  return { files: [], errors };
}
