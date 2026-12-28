import { requireAccess, withGroupSignal } from "../group-access.js";
import { ranked, beginProvider, providerSkipped } from "./provider-metrics.js";
import { ProviderHealth, retryDelay } from "./provider-health.js";
import { openAsBlob } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { z } from "zod";
import path from "node:path";
import type { Logger } from "pino";
import { DEFAULT_HTTP_HEADERS, readProviderJson, safeFetchFollowingRedirects, FileTooLargeError } from "./url-guard.js";

const JEREXD_BASE_URL = "https://api.jerexd.my.id";
const AUTH_QUOTA_COOLDOWN_MS = 10 * 60_000; // 10 menit saat HTTP 401/403 (limit akun habis)

export interface JereXdIgItem {
  readonly url: string;
  readonly kind: "video" | "image";
  readonly ext: ".mp4" | ".jpg";
}

export interface JereXdTikTokItem {
  readonly sourceIndex?: number;
  readonly url: string;
  readonly kind: "video" | "image" | "audio";
  readonly ext: ".mp4" | ".jpg" | ".mp3";
}

export interface JereXdGenericMediaItem {
  readonly url: string;
  readonly kind: "video" | "image" | "audio";
  readonly ext: ".mp4" | ".jpg" | ".png" | ".mp3";
  readonly title?: string;
}

export interface JereXdAudioTrackResult {
  readonly title: string;
  readonly artist: string;
  readonly duration: string;
  readonly downloadUrl: string;
  readonly sourceUrl?: string;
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

/**
 * Mendeteksi URL segmen DASH tunggal Meta (`fbcdn.net` / `cdninstagram.com`) yang HANYA berisi
 * video tanpa audio (mis. `m367` / `m366` `dash_r2evevp9` / `dash_av1`) atau hanya audio (`m78`).
 * Segmen ini tidak boleh dipakai sebagai file MP4 final karena bisu & ber-codec VP9/AV1.
 */
export function isMetaDashOnlyTrackUrl(rawUrl: string): boolean {
  const clean = rawUrl.trim();
  if (!/^https?:\/\//i.test(clean)) return false;

  if (/\/o1\/v\/t2\/f2\/m(?:366|367|78)\//i.test(clean)) {
    return true;
  }

  try {
    const parsed = new URL(clean);
    const efgParam = parsed.searchParams.get("efg");
    if (efgParam) {
      const normalizedB64 = efgParam.replace(/-/g, "+").replace(/_/g, "/");
      const decoded = Buffer.from(normalizedB64, "base64").toString("utf8").toLowerCase();
      if (decoded.includes("vencode_tag")) {
        const isProgressive = decoded.includes("progressive");
        const isDashTrack =
          decoded.includes("dash_") ||
          decoded.includes("vp9") ||
          decoded.includes("av1") ||
          decoded.includes("_heaac");
        if (isDashTrack && !isProgressive) {
          return true;
        }
      }
    }
  } catch {
    // Abaikan bila gagal mem-parsing URL
  }

  return false;
}

function isAudioProxyUrl(rawUrl: string): boolean {
  return (
    /[?&](?:sf|format|type)=mp3(?:&|$)/i.test(rawUrl) ||
    /\.mp3(?:\?|$)/i.test(rawUrl) ||
    /\.m4a(?:\?|$)/i.test(rawUrl)
  );
}

function looksLikeProxyVideoTokenUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const token = parsed.searchParams.get("token") ?? "";
    if (!token) return false;
    // Ketiga alignment Base64 dari `.mp4` di dalam token proxy (`dl.tiktokio.com`, `rapidcdn`, dll.)
    if (token.includes("Lm1wNA") || token.includes("5tcDQ") || token.includes("ubXA0")) {
      return true;
    }
    // Coba decode bagian payload base64 setelah prefix obfuscation (biasanya 8 karakter)
    for (const offset of [0, 8, 6, 4]) {
      if (token.length <= offset + 16) continue;
      const decoded = Buffer.from(token.slice(offset), "base64").toString("latin1");
      if (decoded.includes(".mp4") || decoded.includes("xpv_progressive") || decoded.includes("/o1/v/t2/")) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

function inferIgItemFromUrl(
  rawUrl: string,
  explicitType?: string,
  forceVideoHint: boolean = false,
): JereXdIgItem | null {
  const clean = rawUrl.trim();
  if (!/^https?:\/\//i.test(clean)) return null;
  if (isMetaDashOnlyTrackUrl(clean)) return null;

  const lowerType = (explicitType ?? "").toLowerCase();
  const isVideo =
    forceVideoHint ||
    lowerType.includes("video") ||
    lowerType.includes("mp4") ||
    /\.mp4(?:\?|$)/i.test(clean) ||
    /mime_type=video/i.test(clean) ||
    looksLikeProxyVideoTokenUrl(clean);

  return {
    url: clean,
    kind: isVideo ? "video" : "image",
    ext: isVideo ? ".mp4" : ".jpg",
  };
}

function inferGenericMediaFromUrl(
  rawUrl: string,
  hintType?: string,
  title?: string,
): JereXdGenericMediaItem | null {
  const clean = rawUrl.trim();
  if (!/^https?:\/\//i.test(clean)) return null;
  if (isMetaDashOnlyTrackUrl(clean)) return null;
  const hint = `${hintType ?? ""} ${clean}`.toLowerCase();

  if (hint.includes("audio") || isAudioProxyUrl(clean)) {
    return { url: clean, kind: "audio", ext: ".mp3", ...(title ? { title } : {}) };
  }
  if (
    hint.includes("video") ||
    hint.includes("mp4") ||
    /\.mp4(?:\?|$)/i.test(clean) ||
    /videoplayback|fbcdn\.net.*video/i.test(clean) ||
    looksLikeProxyVideoTokenUrl(clean)
  ) {
    return { url: clean, kind: "video", ext: ".mp4", ...(title ? { title } : {}) };
  }
  const isPng = /\.png(?:\?|$)/i.test(clean);
  return {
    url: clean,
    kind: "image",
    ext: isPng ? ".png" : ".jpg",
    ...(title ? { title } : {}),
  };
}

function extractImageUrlFromJsonPayload(payload: unknown): string | null {
  const root = asRecord(payload);
  if (!root || root.status === false) return null;
  const res = asRecord(root.result) ?? asRecord(root.data) ?? root;

  for (const key of [
    "upscaled_url",
    "download_url",
    "downloadUrl",
    "image_url",
    "imageUrl",
    "output_url",
    "result_url",
    "image",
    "url",
    "download",
  ]) {
    if (isHttpUrl(res[key])) {
      return (res[key] as string).trim();
    }
    if (isHttpUrl(root[key])) {
      return (root[key] as string).trim();
    }
  }
  if (typeof root.result === "string" && isHttpUrl(root.result)) {
    return root.result.trim();
  }
  return null;
}

const imageJsonLimit = 256 * 1024;
const imagePayload = z.record(z.string(), z.unknown());
const imageLimit = () => new FileTooLargeError("Ukuran respons gambar melebihi batas.");

// Direct binary or a small JSON envelope. Never buffer the original upload or
// a binary response in memory. The byte count also applies after decompression.
async function receiveImage(res: Response, destination: string, maxBytes: number, allowJson: boolean) {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Respons gambar kosong.");
  const declared = Number(res.headers.get("content-length") ?? NaN);
  let json = /json/i.test(res.headers.get("content-type") ?? "");
  let length = 0;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let complete = false;
  let header = Buffer.alloc(0);
  const jsonLimit = Math.min(maxBytes, imageJsonLimit);
  let envelope: Buffer | undefined;
  try {
    if (declared > (json ? jsonLimit : maxBytes)) throw imageLimit();
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value.byteLength) continue;
      requireAccess();
      if (!length && [9, 10, 13, 32, 123, 91].includes(value[0]!)) json = true;
      length += value.byteLength;
      const limit = json ? jsonLimit : maxBytes;
      if (declared > limit || length > limit) throw imageLimit();
      if (json) {
        if (!allowJson) throw new Error("Tautan hasil tidak mengembalikan gambar.");
        envelope ??= Buffer.allocUnsafe(jsonLimit);
        envelope.set(value, length - value.byteLength);
        continue;
      }
      if (!file) {
        await mkdir(path.dirname(destination), { recursive: true });
        file = await open(destination, "wx", 0o600);
      }
      if (header.length < 12) header = Buffer.concat([header, value.subarray(0, 12 - header.length)]);
      await file.writeFile(value);
    }
    if (!length || (!res.headers.has("content-encoding") && Number.isFinite(declared) && length !== declared))
      throw new Error("Respons gambar kosong atau tidak lengkap.");
    if (envelope) {
      let payload: unknown;
      try { payload = JSON.parse(envelope.toString("utf8", 0, length)); }
      catch { throw new Error("Respons JSON gambar tidak valid."); }
      const parsed = imagePayload.safeParse(payload);
      const url = parsed.success && extractImageUrlFromJsonPayload(parsed.data);
      if (!url) throw new Error("Respons JereXD tidak berisi URL gambar.");
      return url;
    }
    const magic = header.toString("hex");
    if (!file || !(magic.startsWith("89504e470d0a1a0a") || magic.startsWith("ffd8ff") ||
      /^52494646.{8}57454250/.test(magic) || /^47494638(37|39)61/.test(magic)))
      throw new Error("Format gambar hasil tidak didukung.");
    await file.close();
    complete = true;
    return null;
  } finally {
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
    if (file && !complete) {
      await file.close().catch(() => {});
      await rm(destination, { force: true });
    }
  }
}

export class JereXdKeyPool {
  readonly health = new ProviderHealth();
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

  public cooldowns(): number[] {
    const now = Date.now();
    return [...this.cooldownUntilMs.values()].map(until => until - now).filter(ms => ms > 0);
  }

  private rateLimited(idx: number, res: Response): void {
    const until = Date.now() + retryDelay(res.headers.get("retry-after"));
    this.cooldownUntilMs.set(idx, Math.max(this.cooldownUntilMs.get(idx) ?? 0, until));
    void res.body?.cancel().catch(() => {});
  }

  private getOrderedCandidateIndices(nowMs: number = Date.now()): number[] {
    const n = this.keys.length;
    if (n === 0) return [];

    const start = this.nextCursor % n;
    this.nextCursor = (start + 1) % n;

    const active: number[] = [];

    for (let offset = 0; offset < n; offset++) {
      const idx = (start + offset) % n;
      const until = this.cooldownUntilMs.get(idx) ?? 0;
      if (nowMs >= until) {
        active.push(idx);
      }
    }
    return active;
  }

  private parseRateLimitHeaders(res: Response, idx: number): JereXdResponseMeta {
    const rlLimitRaw = res.headers.get("x-ratelimit-limit");
    const rlRemRaw = res.headers.get("x-ratelimit-remaining");
    return {
      keyIndex: idx + 1,
      rateLimitLimit: rlLimitRaw && /^\d+$/.test(rlLimitRaw) ? Number(rlLimitRaw) : null,
      rateLimitRemaining: rlRemRaw && /^\d+$/.test(rlRemRaw) ? Number(rlRemRaw) : null,
    };
  }

  public async requestJson(params: {
    readonly path: string;
    readonly method?: "GET" | "POST";
    readonly query?: Readonly<Record<string, string>>;
    readonly body?: Readonly<Record<string, unknown>>;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ readonly json: unknown; readonly meta: JereXdResponseMeta }> {
    const candidates = this.getOrderedCandidateIndices();
    if (candidates.length === 0) {
      if (this.hasKeys) providerSkipped();
      if (this.hasKeys) throw new Error("Semua akun JereXD sedang dalam masa tunggu.");
      throw new Error("Tidak ada API Key JereXD yang terkonfigurasi.");
    }

    const method = params.method ?? "GET";
    // One budget for the whole route, including key failover and reading JSON.
    const maxMs = /\/(?:ytmp4|play|spotify)$/.test(params.path) ? 10_000 : 5_000;
    return this.health.lookup(params.path, Math.min(params.timeoutMs ?? maxMs, maxMs), async timeout => {
      const signal = params.signal ? AbortSignal.any([timeout, params.signal]) : timeout;
      return this.requestCandidates(params.path, method, params.query, params.body, candidates, signal);
    });
  }

  private async requestCandidates(
    route: string, method: "GET" | "POST", query: Readonly<Record<string, string>> | undefined,
    body: Readonly<Record<string, unknown>> | undefined, candidates: number[], signal: AbortSignal,
  ): Promise<{ readonly json: unknown; readonly meta: JereXdResponseMeta }> {
    let lastError: Error | null = null;

    for (const idx of candidates) {
      signal.throwIfAborted();
      if ((this.cooldownUntilMs.get(idx) ?? 0) > Date.now()) continue;
      const apiKey = this.keys[idx]!;
      const qs = new URLSearchParams({
        ...(query ?? {}),
        apikey: apiKey,
      });
      const fullUrl = `${this.baseUrl}${route}?${qs.toString()}`;

      const finish = beginProvider(route);
      lastError = null;
      try {
        requireAccess();
        const res = await fetch(fullUrl, {
          method,
          headers: {
            ...DEFAULT_HTTP_HEADERS,
            Accept: "application/json",
            ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
          },
          ...(method === "POST" && body ? { body: JSON.stringify(body) } : {}),
          redirect: "error",
          signal,
        });

        const meta = this.parseRateLimitHeaders(res, idx);

        if (res.status === 429) {
          this.rateLimited(idx, res);
          this.logger?.warn(
            { keySlot: idx + 1, path: route },
            "JereXD API Key terkena rate-limit (429), beralih otomatis ke akun berikutnya...",
          );
          lastError = new Error(`JereXD HTTP 429 pada key #${idx + 1}`);
          continue;
        }

        if (res.status === 401 || res.status === 403) {
          void res.body?.cancel().catch(() => {});
          this.cooldownUntilMs.set(idx, Date.now() + AUTH_QUOTA_COOLDOWN_MS);
          this.logger?.warn(
            { keySlot: idx + 1, status: res.status, path: route },
            "JereXD API Key ditolak / kuota habis (401/403), failover ke akun berikutnya...",
          );
          lastError = new Error(`JereXD HTTP ${res.status} pada key #${idx + 1}`);
          continue;
        }

        this.health.checkResponse(route, res);
        if (!res.ok) {
          lastError = new Error(`JereXD HTTP ${res.status} pada ${route}`);
          void res.body?.cancel().catch(() => {});
          break;
        }

        const json = await readProviderJson(res);
        const status = asRecord(json)?.statusCode;
        if (status === 429 || status === "429") {
          this.rateLimited(idx, res);
          lastError = new Error("JereXD HTTP 429");
          continue;
        }
        return { json, meta };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (this.health.remaining(route) || signal.aborted || (err instanceof Error && err.name === "TimeoutError")) throw err;
        this.logger?.debug(
          { keySlot: idx + 1, path: route, type: lastError.name },
          "Request JereXD gagal, mencoba key cadangan bila tersedia...",
        );
      } finally {
        finish?.(signal.aborted ? "timeout" : lastError ?? undefined);
      }
    }

    throw lastError ?? new Error(`Gagal menghubungi JereXD pada ${route}`);
  }

  /**
   * Mengunggah berkas gambar lokal via multipart/form-data ke endpoint tools/AI JereXD
   * (mendukung respons binary PNG/JPG langsung seperti `/api/tools/removebg` MAUPUN respons JSON URL seperti `/api/tools/hd2`).
   */
  public async uploadImageAndSaveOutput(params: {
    readonly path: string;
    readonly inputFilePath: string;
    readonly destFilePath: string;
    readonly query?: Readonly<Record<string, string>>;
    readonly maxBytes?: number;
    readonly timeoutMs?: number;
  }): Promise<{ readonly filePath: string; readonly meta: JereXdResponseMeta }> {
    const candidates = this.getOrderedCandidateIndices();
    if (candidates.length === 0) {
      if (this.hasKeys) throw new Error("Semua akun JereXD sedang dalam masa tunggu.");
      throw new Error("API Key JereXD belum diisi di `.env` (tambahkan `jere_xd1` / `JEREXD_API_KEYS`).");
    }

    const ext = path.extname(params.inputFilePath).toLowerCase();
    const inputMime =
      ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
    const fileName = "upload." + (inputMime === "image/jpeg" ? "jpg" : inputMime.slice(6));
    const source = await openAsBlob(params.inputFilePath, { type: inputMime });
    const maxBytes = params.maxBytes ?? 35 * 1024 * 1024;
    const timeoutMs = params.timeoutMs ?? 45_000;
    let lastError: Error | null = null;

    for (const idx of candidates) {
      const apiKey = this.keys[idx]!;
      const qs = new URLSearchParams({
        ...(params.query ?? {}),
        apikey: apiKey,
      });
      const fullUrl = `${this.baseUrl}${params.path}?${qs.toString()}`;

      try {
        const form = new FormData();
        form.append("file", source, fileName);

        requireAccess();
        const res = await fetch(fullUrl, {
          method: "POST",
          headers: {
            "User-Agent": DEFAULT_HTTP_HEADERS["User-Agent"] ?? "Mozilla/5.0",
          },
          body: form,
          redirect: "error",
          signal: withGroupSignal(AbortSignal.timeout(timeoutMs)),
        });

        const meta = this.parseRateLimitHeaders(res, idx);

        if (res.status === 429) {
          this.rateLimited(idx, res);
          lastError = new Error(`JereXD HTTP 429 pada key #${idx + 1}`);
          continue;
        }
        if (res.status === 401 || res.status === 403) {
          void res.body?.cancel().catch(() => {});
          this.cooldownUntilMs.set(idx, Date.now() + AUTH_QUOTA_COOLDOWN_MS);
          lastError = new Error(`JereXD HTTP ${res.status} pada key #${idx + 1}`);
          continue;
        }
        if (!res.ok) {
          void res.body?.cancel().catch(() => {});
          lastError = new Error(`JereXD HTTP ${res.status} pada ${params.path}`);
          if (res.status === 502 || res.status === 503 || res.status === 504) {
            continue;
          }
          break;
        }

        const imageUrl = await receiveImage(res, params.destFilePath, maxBytes, true);
        if (imageUrl) {
          const { response } = await safeFetchFollowingRedirects(imageUrl, { timeoutMs });
          if (!response.ok) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`HTTP ${response.status} pada tautan hasil gambar.`);
          }
          await receiveImage(response, params.destFilePath, maxBytes, false);
        }
        return { filePath: params.destFilePath, meta };
      } catch (err) {
        requireAccess();
        if (err instanceof FileTooLargeError) throw err;
        lastError = err instanceof Error ? err : new Error("Transfer gambar gagal.");
        this.logger?.debug(
          { keySlot: idx + 1, path: params.path, type: lastError.name },
          "Upload multipart JereXD gagal",
        );
      }
    }

    throw lastError ?? new Error(`Gagal memproses gambar melalui JereXD (${params.path}).`);
  }

  public async enhanceImageToHd(params: {
    readonly inputFilePath: string;
    readonly destFilePath: string;
    readonly scale?: "2" | "4";
  }): Promise<{ readonly filePath: string; readonly engine: string; readonly meta: JereXdResponseMeta }> {
    const scale = params.scale ?? "2";
    const attempts: ReadonlyArray<{
      readonly path: string;
      readonly engine: string;
      readonly query: Readonly<Record<string, string>>;
    }> = [
      { path: "/api/tools/hd2", engine: "PicsArt Ultra HD", query: { scale } },
      { path: "/api/tools/hd", engine: "Super HD Upscaler", query: { scale } },
      { path: "/api/ai/beautyplus", engine: "BeautyPlus Ultra HD", query: { action: "enhance", plus: "true" } },
    ];

    let lastErr: Error | null = null;
    for (const attempt of attempts) {
      try {
        const res = await this.uploadImageAndSaveOutput({
          path: attempt.path,
          inputFilePath: params.inputFilePath,
          destFilePath: params.destFilePath,
          query: attempt.query,
        });
        return { ...res, engine: attempt.engine };
      } catch (err) {
        requireAccess();
        if (err instanceof FileTooLargeError) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr ?? new Error("Semua engine AI HD sedang sibuk.");
  }

  public async removeImageBackground(params: {
    readonly inputFilePath: string;
    readonly destPngPath: string;
  }): Promise<{ readonly filePath: string; readonly meta: JereXdResponseMeta }> {
    const attempts: ReadonlyArray<{
      readonly path: string;
      readonly query?: Readonly<Record<string, string>>;
    }> = [
      { path: "/api/tools/removebg" },
      { path: "/api/ai/beautyplus", query: { action: "removebg" } },
    ];

    let lastErr: Error | null = null;
    for (const attempt of attempts) {
      try {
        return await this.uploadImageAndSaveOutput({
          path: attempt.path,
          inputFilePath: params.inputFilePath,
          destFilePath: params.destPngPath,
          query: attempt.query,
        });
      } catch (err) {
        requireAccess();
        if (err instanceof FileTooLargeError) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr ?? new Error("Gagal menghapus background gambar.");
  }

  public async fetchInstagramMedia(
    url: string,
    endpoint: "instagram" | "savefromins" = "instagram",
    timeoutMs: number = 12_000,
  ): Promise<{
    readonly items: JereXdIgItem[];
    readonly audioUrl: string | null;
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], audioUrl: null, meta: null };

    const { json, meta } = await this.requestJson({
      path: `/api/downloader/${endpoint}`,
      method: "POST",
      body: { url },
      timeoutMs,
    });
    return { ...parseJereXdInstagramPayload(json), meta };
  }

  public async fetchTikTokMedia(
    url: string,
    mode: "auto" | "audio" = "auto",
    signal?: AbortSignal,
  ): Promise<{
    readonly items: JereXdTikTokItem[];
    readonly requestedCount?: number;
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
      timeoutMs: 3_500,
      signal,
    });
    const parsed = parseJereXdTikTokPayload(json, mode);
    return { ...parsed, meta };
  }

  public async fetchFacebookMedia(url: string): Promise<{
    readonly items: JereXdGenericMediaItem[];
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], meta: null };
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/facebook",
      method: "POST",
      body: { url },
    });
    return { items: parseJereXdFacebookPayload(json), meta };
  }

  public async fetchPinterestMedia(url: string): Promise<{
    readonly items: JereXdGenericMediaItem[];
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], meta: null };
    for (const ep of ranked(["/api/downloader/pin", "/api/downloader/pinterest-downloader"] as const, ep => ep)) {
      try {
        const { json, meta } = await this.requestJson({
          path: ep,
          method: "GET",
          query: { url },
        });
        const items = parseJereXdGenericPayload(json);
        if (items.length > 0) return { items, meta };
      } catch {
        // Lanjut ke endpoint cadangan
      }
    }
    return { items: [], meta: null };
  }

  public async fetchThreadsMedia(url: string): Promise<{
    readonly items: JereXdGenericMediaItem[];
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], meta: null };
    for (const ep of ranked([
      "/api/downloader/threadsv2",
      "/api/downloader/sssthreads",
      "/api/downloader/threads",
    ] as const, ep => ep)) {
      try {
        const { json, meta } = await this.requestJson({
          path: ep,
          method: "GET",
          query: { url },
        });
        const items = parseJereXdGenericPayload(json);
        if (items.length > 0) return { items, meta };
      } catch {
        // Lanjut ke endpoint berikutnya
      }
    }
    return { items: [], meta: null };
  }

  public async fetchCapcutMedia(url: string): Promise<{
    readonly items: JereXdGenericMediaItem[];
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], meta: null };
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/capcut",
      method: "GET",
      query: { url },
    });
    return { items: parseJereXdGenericPayload(json, "video"), meta };
  }

  public async fetchSpotifyTrack(url: string): Promise<{
    readonly track: JereXdAudioTrackResult | null;
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { track: null, meta: null };
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/spotify",
      method: "POST",
      body: { url },
    });
    return { track: parseJereXdAudioTrackPayload(json), meta };
  }

  public async fetchYoutubePlay(queryOrUrl: string): Promise<{
    readonly track: JereXdAudioTrackResult | null;
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { track: null, meta: null };
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/play",
      method: "GET",
      query: { q: queryOrUrl },
      timeoutMs: 25_000,
    });
    return { track: parseJereXdAudioTrackPayload(json), meta };
  }

  public async fetchYoutubeMp4(
    url: string,
    quality: string = "720",
  ): Promise<{
    readonly items: JereXdGenericMediaItem[];
    readonly meta: JereXdResponseMeta | null;
  }> {
    if (!this.hasKeys) return { items: [], meta: null };
    const cleanQ = ["144", "360", "480", "720", "1080"].includes(quality) ? quality : "720";
    const { json, meta } = await this.requestJson({
      path: "/api/downloader/ytmp4",
      method: "GET",
      query: { url, quality: cleanQ },
      timeoutMs: 25_000,
    });
    return { items: parseJereXdGenericPayload(json, "video"), meta };
  }
}

export function parseJereXdFacebookPayload(payload: unknown): JereXdGenericMediaItem[] {
  const root = asRecord(payload);
  if (!root || root.status === false) return [];
  const data = asRecord(root.result) ?? asRecord(root.data) ?? root;
  const title = typeof data.title === "string" ? data.title.trim() : undefined;

  const isPlayableFbVideoUrl = (val: unknown): val is string =>
    isHttpUrl(val) && !String(val).includes("facebook.com/") && !isMetaDashOnlyTrackUrl(val);

  const chosenUrl =
    (isPlayableFbVideoUrl(data.video_hd) ? data.video_hd : null) ??
    (isPlayableFbVideoUrl(data.hd) ? data.hd : null) ??
    (isPlayableFbVideoUrl(data.video_sd) ? data.video_sd : null) ??
    (isPlayableFbVideoUrl(data.sd) ? data.sd : null) ??
    (isPlayableFbVideoUrl(data.download_url) ? data.download_url : null) ??
    (isPlayableFbVideoUrl(data.url) ? data.url : null);

  if (chosenUrl) {
    return [{ url: chosenUrl.trim(), kind: "video", ext: ".mp4", ...(title ? { title } : {}) }];
  }
  return parseJereXdGenericPayload(payload, "video");
}

export function parseJereXdAudioTrackPayload(payload: unknown): JereXdAudioTrackResult | null {
  const root = asRecord(payload);
  if (!root || root.status === false) return null;
  const data = asRecord(root.result) ?? asRecord(root.data) ?? root;

  let dlUrl: string | null = null;
  for (const k of ["downloadUrl", "download_url", "download", "audio", "mp3"]) {
    if (isHttpUrl(data[k])) {
      dlUrl = (data[k] as string).trim();
      break;
    }
    if (isHttpUrl(root[k])) {
      dlUrl = (root[k] as string).trim();
      break;
    }
  }
  if (!dlUrl) return null;

  const title =
    (typeof data.title === "string" && data.title.trim()) ||
    (typeof root.title === "string" && root.title.trim()) ||
    "Audio";
  const artist =
    (typeof data.artist === "string" && data.artist.trim()) ||
    (typeof data.channel === "string" && data.channel.trim()) ||
    (typeof root.artist === "string" && root.artist.trim()) ||
    "";
  const duration =
    (typeof data.duration === "string" && data.duration.trim()) ||
    (typeof root.duration === "string" && root.duration.trim()) ||
    "";
  const sourceUrl = isHttpUrl(data.url) ? data.url.trim() : undefined;

  return {
    title,
    artist,
    duration,
    downloadUrl: dlUrl,
    ...(sourceUrl ? { sourceUrl } : {}),
  };
}

export function parseJereXdGenericPayload(
  payload: unknown,
  defaultKind?: "video" | "image" | "audio",
): JereXdGenericMediaItem[] {
  const root = asRecord(payload);
  if (!root || root.status === false) return [];
  const data = asRecord(root.result) ?? asRecord(root.data) ?? root;
  const title = typeof data.title === "string" ? data.title.trim() : undefined;
  const items: JereXdGenericMediaItem[] = [];
  const seen = new Set<string>();

  const addCandidate = (urlVal: unknown, typeHint?: string) => {
    if (!isHttpUrl(urlVal)) return;
    const mapped = inferGenericMediaFromUrl(urlVal, typeHint ?? defaultKind, title);
    if (mapped && !seen.has(mapped.url)) {
      seen.add(mapped.url);
      items.push(mapped);
    }
  };

  // Array `downloads` (Pinterest: ambil kualitas tertinggi item pertama bila semua variasi resolusi gambar yang sama)
  if (Array.isArray(data.downloads) && data.downloads.length > 0) {
    const first = asRecord(data.downloads[0]);
    if (first) {
      addCandidate(
        first.direct_url ?? first.url,
        typeof first.format === "string" ? first.format : undefined,
      );
      if (items.length > 0) return items;
    }
  }

  for (const arrKey of ["media", "urls", "videos", "images"] as const) {
    const arr = data[arrKey];
    if (Array.isArray(arr)) {
      for (const entry of arr) {
        if (typeof entry === "string") {
          addCandidate(entry, arrKey === "videos" ? "video" : defaultKind);
        } else {
          const rec = asRecord(entry);
          if (rec) {
            addCandidate(
              rec.direct_url ?? rec.download_url ?? rec.url,
              `${typeof rec.type === "string" ? rec.type : ""} ${typeof rec.format === "string" ? rec.format : ""}`,
            );
          }
        }
      }
      if (items.length > 0) return items;
    }
  }

  for (const key of [
    "downloadUrl",
    "download_url",
    "download",
    "video_hd",
    "video_url",
    "video",
    "image_url",
    "url",
  ]) {
    const val = data[key];
    if (
      isHttpUrl(val) &&
      !/^https?:\/\/(?:www\.)?(?:pinterest\.com\/pin|threads\.(?:net|com)|facebook\.com|youtube\.com\/watch)/i.test(
        val,
      )
    ) {
      addCandidate(val, key.includes("video") ? "video" : defaultKind);
      if (items.length > 0) return items;
    }
  }

  return items;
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

      if (
        entryType.includes("audio") ||
        entryFormat === "mp3" ||
        entryFormat === "m4a" ||
        isAudioProxyUrl(entry.url)
      ) {
        if (!audioUrl && !isMetaDashOnlyTrackUrl(entry.url)) {
          audioUrl = entry.url.trim();
        }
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
    const validUrls = result.urls.filter(isHttpUrl).map((u) => u.trim());
    const audioCandidates = validUrls.filter((u) => isAudioProxyUrl(u));
    const mediaCandidates = validUrls.filter((u) => !isAudioProxyUrl(u));

    if (!audioUrl && audioCandidates[0] && !isMetaDashOnlyTrackUrl(audioCandidates[0])) {
      audioUrl = audioCandidates[0];
    }

    const siblingAudioImpliesVideo =
      audioCandidates.length > 0 &&
      mediaCandidates.length === 1 &&
      !/\.(?:jpe?g|png|webp)(?:\?|$)/i.test(mediaCandidates[0] ?? "");

    for (const rawUrl of mediaCandidates) {
      const mapped = inferIgItemFromUrl(rawUrl, undefined, siblingAudioImpliesVideo);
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
  readonly requestedCount?: number;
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
    const selected = root.images.slice(0, maxImages);
    return {
      items: selected.flatMap((url, i) => isHttpUrl(url)
        ? [{ url: url.trim(), kind: "image" as const, ext: ".jpg" as const, sourceIndex: i + 1 }] : []),
      requestedCount: selected.length,
      truncatedCount: root.images.length - selected.length,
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
