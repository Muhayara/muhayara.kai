import type { Logger } from "pino";
import { DEFAULT_HTTP_HEADERS } from "./url-guard.js";

const JEREXD_BASE_URL = "https://api.jerexd.my.id";
const RATE_LIMIT_COOLDOWN_MS = 60_000; // 1 menit saat kena HTTP 429
const AUTH_QUOTA_COOLDOWN_MS = 10 * 60_000; // 10 menit saat HTTP 401/403 (limit akun habis)

export interface JereXdIgItem {
  readonly url: string;
  readonly kind: "video" | "image";
  readonly ext: ".mp4" | ".jpg";
}

export interface JereXdTikTokItem {
  readonly url: string;
  readonly kind: "video" | "image" | "audio";
  readonly ext: ".mp4" | ".jpg" | ".mp3";
}

export interface JereXdResponseMeta {
  readonly keyIndex: number; // 1-based index (e.g. 1 for jere_xd1, 2 for jere_xd2)
  readonly rateLimitLimit: number | null;
  readonly rateLimitRemaining: number | null;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return typeof val === "object" && val !== null ? (val as Record<string, unknown>) : null;
}

function isHttpUrl(val: unknown): val is string {
  return typeof val === "string" && /^https?:\/\//i.test(val.trim());
}

function inferIgItemFromUrl(rawUrl: string, explicitType?: string): JereXdIgItem | null {
  const clean = rawUrl.trim();
  if (!/^https?:\/\//i.test(clean)) return null;
  const lowerType = (explicitType ?? "").toLowerCase();
  const isVideo =
    lowerType.includes("video") ||
    lowerType.includes("mp4") ||
    /\.mp4(?:\?|$)/i.test(clean) ||
    /mime_type=video/i.test(clean);

  return {
    url: clean,
    kind: isVideo ? "video" : "image",
    ext: isVideo ? ".mp4" : ".jpg",
  };
}

export class JereXdKeyPool {
  private readonly keys: readonly string[];
  private readonly cooldownUntilMs = new Map<number, number>();
  private nextCursor = 0;

  constructor(
    keys: readonly string[],
    private readonly logger?: Logger,
    private readonly baseUrl: string = JEREXD_BASE_URL,
  ) {
    this.keys = keys.map((k) => k.trim()).filter((k) => k.length > 0);
  }

  public get size(): number {
    return this.keys.length;
  }

  public get hasKeys(): boolean {
    return this.keys.length > 0;
  }

  private getOrderedCandidateIndices(nowMs: number = Date.now()): number[] {
    const n = this.keys.length;
    if (n === 0) return [];

    const start = this.nextCursor % n;
    this.nextCursor = (start + 1) % n;

    const active: number[] = [];
    const cooling: number[] = [];

    for (let offset = 0; offset < n; offset++) {
      const idx = (start + offset) % n;
      const until = this.cooldownUntilMs.get(idx) ?? 0;
      if (nowMs >= until) {
        active.push(idx);
      } else {
        cooling.push(idx);
      }
    }

    // Bila semua key sedang cooldown, tetap coba key yang paling cepat selesai cooldown-nya
    if (active.length === 0 && cooling.length > 0) {
      cooling.sort(
        (a, b) => (this.cooldownUntilMs.get(a) ?? 0) - (this.cooldownUntilMs.get(b) ?? 0),
      );
      return [cooling[0]!];
    }

    return active;
  }

  public async requestJson(params: {
    readonly path: string;
    readonly method?: "GET" | "POST";
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: Readonly<Record<string, unknown>>;
    readonly timeoutMs?: number;
  }): Promise<{ readonly json: unknown; readonly meta: JereXdResponseMeta }> {
    const candidates = this.getOrderedCandidateIndices();
    if (candidates.length === 0) {
      throw new Error("Tidak ada API Key JereXD yang terkonfigurasi.");
    }

    const method = params.method ?? "GET";
    const timeoutMs = params.timeoutMs ?? 20_000;
    let lastError: Error | null = null;

    for (const idx of candidates) {
      const apiKey = this.keys[idx]!;
      const qs = new URLSearchParams({
        ...(params.query ?? {}),
        apikey: apiKey,
      });
      const fullUrl = `${this.baseUrl}${params.path}?${qs.toString()}`;

      try {
        const res = await fetch(fullUrl, {
          method,
          headers: {
            ...DEFAULT_HTTP_HEADERS,
            Accept: "application/json",
            ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
          },
          ...(method === "POST" && params.body ? { body: JSON.stringify(params.body) } : {}),
          signal: AbortSignal.timeout(timeoutMs),
        });

        const rlLimitRaw = res.headers.get("x-ratelimit-limit");
        const rlRemRaw = res.headers.get("x-ratelimit-remaining");
        const rateLimitLimit = rlLimitRaw && /^\d+$/.test(rlLimitRaw) ? Number(rlLimitRaw) : null;
        const rateLimitRemaining = rlRemRaw && /^\d+$/.test(rlRemRaw) ? Number(rlRemRaw) : null;

        if (res.status === 429) {
          this.cooldownUntilMs.set(idx, Date.now() + RATE_LIMIT_COOLDOWN_MS);
          this.logger?.warn(
            { keySlot: idx + 1, path: params.path },
            "JereXD API Key terkena rate-limit (429), beralih otomatis ke akun berikutnya...",
          );
          lastError = new Error(`JereXD HTTP 429 pada key #${idx + 1}`);
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          this.cooldownUntilMs.set(idx, Date.now() + AUTH_QUOTA_COOLDOWN_MS);
          this.logger?.warn(
            { keySlot: idx + 1, status: res.status, path: params.path },
            "JereXD API Key ditolak / kuota habis (401/403), failover ke akun berikutnya...",
          );
          lastError = new Error(`JereXD HTTP ${res.status} pada key #${idx + 1}`);
          continue;
        }

        if (!res.ok) {
          lastError = new Error(`JereXD HTTP ${res.status} pada ${params.path}`);
          // Untuk 5xx / upstream gagal, tidak perlu ganti akun kecuali masih ada kandidat lain dan errornya timeout/502/503
          if (res.status === 502 || res.status === 503 || res.status === 504) {
            continue;
          }
          break;
        }

        const json: unknown = await res.json();
        return {
          json,
          meta: {
            keyIndex: idx + 1,
            rateLimitLimit,
            rateLimitRemaining,
          },
        };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        this.logger?.debug(
          { keySlot: idx + 1, path: params.path, err: lastError.message },
          "Request JereXD gagal, mencoba key cadangan bila tersedia...",
        );
      }
    }

    throw lastError ?? new Error(`Gagal menghubungi JereXD pada ${params.path}`);
  }

  public async fetchInstagramMedia(url: string): Promise<{
    readonly items: JereXdIgItem[];
    readonly audioUrl: string | null;
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) {
      return { items: [], audioUrl: null, meta: null };
    }

    // 1. Engine utama JereXD IG: `/api/downloader/savefromins` (mendukung tipe picture/video/audio eksplisit)
    try {
      const { json, meta } = await this.requestJson({
        path: "/api/downloader/savefromins",
        method: "POST",
        body: { url },
      });
      const parsed = parseJereXdInstagramPayload(json);
      if (parsed.items.length > 0) {
        return { ...parsed, meta };
      }
    } catch (err) {
      this.logger?.debug({ err: String(err) }, "JereXD savefromins gagal, mencoba /api/downloader/instagram");
    }

    // 2. Engine kedua JereXD IG: `/api/downloader/instagram` (Auto Multi-Provider)
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/instagram",
      method: "POST",
      body: { url },
    });
    const parsed = parseJereXdInstagramPayload(json);
    return { ...parsed, meta };
  }

  public async fetchTikTokMedia(
    url: string,
    mode: "auto" | "audio" = "auto",
  ): Promise<{
    readonly items: JereXdTikTokItem[];
    readonly truncatedCount: number;
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) {
      return { items: [], truncatedCount: 0, meta: null };
    }

    const { json, meta } = await this.requestJson({
      path: "/api/downloader/tiktok",
      method: "GET",
      query: { url },
    });
    const parsed = parseJereXdTikTokPayload(json, mode);
    return { ...parsed, meta };
  }
}

export function parseJereXdInstagramPayload(payload: unknown): {
  readonly items: JereXdIgItem[];
  readonly audioUrl: string | null;
} {
  const root = asRecord(payload);
  if (!root || root.status === false) {
    return { items: [], audioUrl: null };
  }

  const result = asRecord(root.result) ?? root;
  const items: JereXdIgItem[] = [];
  const seenUrls = new Set<string>();
  let audioUrl: string | null = null;

  if (Array.isArray(result.media)) {
    for (const rawEntry of result.media) {
      const entry = asRecord(rawEntry);
      if (!entry || !isHttpUrl(entry.url)) continue;
      const entryType = typeof entry.type === "string" ? entry.type.toLowerCase() : "";
      const entryFormat = typeof entry.format === "string" ? entry.format.toLowerCase() : "";

      if (entryType.includes("audio") || entryFormat === "mp3" || entryFormat === "m4a") {
        if (!audioUrl) audioUrl = entry.url.trim();
        continue;
      }

      const mapped = inferIgItemFromUrl(entry.url, `${entryType} ${entryFormat}`);
      if (mapped && !seenUrls.has(mapped.url)) {
        seenUrls.add(mapped.url);
        items.push(mapped);
      }
    }
  }

  if (items.length === 0 && Array.isArray(result.urls)) {
    for (const rawUrl of result.urls) {
      if (!isHttpUrl(rawUrl)) continue;
      const mapped = inferIgItemFromUrl(rawUrl);
      if (mapped && !seenUrls.has(mapped.url)) {
        seenUrls.add(mapped.url);
        items.push(mapped);
      }
    }
  }

  return { items, audioUrl };
}

export function parseJereXdTikTokPayload(
  payload: unknown,
  mode: "auto" | "audio" = "auto",
  maxImages: number = 15,
): {
  readonly items: JereXdTikTokItem[];
  readonly truncatedCount: number;
} {
  const root = asRecord(payload);
  if (!root || root.status === false) {
    return { items: [], truncatedCount: 0 };
  }

  const links = Array.isArray(root.links) ? root.links : [];
  let noWatermarkVideo: string | null = null;
  let fallbackVideo: string | null = null;
  let audioLink: string | null = null;

  for (const rawLink of links) {
    const rec = asRecord(rawLink);
    if (!rec || !isHttpUrl(rec.url)) continue;
    const label = typeof rec.label === "string" ? rec.label.toLowerCase() : "";
    if (label.includes("audio") || label.includes("mp3")) {
      if (!audioLink) audioLink = rec.url.trim();
    } else if (label.includes("no watermark") || label.includes("hd")) {
      if (!noWatermarkVideo) noWatermarkVideo = rec.url.trim();
    } else if (!fallbackVideo) {
      fallbackVideo = rec.url.trim();
    }
  }

  if (mode === "audio") {
    return {
      items: audioLink ? [{ url: audioLink, kind: "audio", ext: ".mp3" }] : [],
      truncatedCount: 0,
    };
  }

  if (Array.isArray(root.images) && root.images.length > 0) {
    const validImages = root.images.filter(isHttpUrl).map((u) => u.trim());
    const sliced = validImages.slice(0, maxImages);
    return {
      items: sliced.map((url) => ({ url, kind: "image" as const, ext: ".jpg" as const })),
      truncatedCount: Math.max(0, validImages.length - sliced.length),
    };
  }

  const chosenVideo = noWatermarkVideo ?? fallbackVideo;
  if (chosenVideo) {
    return {
      items: [{ url: chosenVideo, kind: "video", ext: ".mp4" }],
      truncatedCount: 0,
    };
  }

  return { items: [], truncatedCount: 0 };
}
