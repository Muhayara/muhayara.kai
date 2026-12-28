import { createHash, type Hash } from "node:crypto";
import { discardedBytes, providerUrl } from "./provider-metrics.js";
import { workspace, TempLimitError } from "./temp-budget.js";
import { withGroupSignal } from "../group-access.js";
import { measure } from "../health/command-perf.js";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { DownloadPlatform } from "./types.js";

export const MAX_URLS_PER_MESSAGE = 5;

export const PLATFORM_ALLOWED_DOMAINS: Record<DownloadPlatform, readonly string[]> = {
  ig: ["instagram.com", "instagr.am"],
  yt: ["youtube.com", "youtu.be"],
  x: ["x.com", "twitter.com", "fxtwitter.com", "vxtwitter.com"],
  reddit: ["reddit.com", "redd.it"],
  tiktok: ["tiktok.com", "vm.tiktok.com", "vt.tiktok.com"],
  fb: ["facebook.com", "fb.watch", "fb.com"],
  threads: ["threads.net", "threads.com"],
  pin: ["pinterest.com", "pin.it"],
  capcut: ["capcut.com"],
  spotify: ["open.spotify.com", "spotify.com", "spotify.link"],
  soundcloud: ["soundcloud.com", "on.soundcloud.com"],
};

export const DEFAULT_HTTP_HEADERS: Readonly<Record<string, string>> = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
};

export class FileTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileTooLargeError";
  }
}

export function hostnameMatches(rawUrl: string, allowedDomains: readonly string[]): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return allowedDomains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

export function isAllowedPlatformUrl(rawUrl: string, platform: DownloadPlatform): boolean {
  return hostnameMatches(rawUrl, PLATFORM_ALLOWED_DOMAINS[platform]);
}

export function detectPlatformFromUrl(rawUrl: string): DownloadPlatform | null {
  for (const platform of [
    "ig",
    "yt",
    "x",
    "reddit",
    "tiktok",
    "fb",
    "threads",
    "pin",
    "capcut",
    "spotify",
    "soundcloud",
  ] as const) {
    if (isAllowedPlatformUrl(rawUrl, platform)) {
      return platform;
    }
  }
  return null;
}

export function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/gi) ?? [];
  const cleaned: string[] = [];
  for (const raw of matches) {
    const trimmed = raw.replace(/[),.;!?]+$/g, "");
    if (trimmed && !cleaned.includes(trimmed)) {
      cleaned.push(trimmed);
    }
    if (cleaned.length >= MAX_URLS_PER_MESSAGE) {
      break;
    }
  }
  return cleaned;
}

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const a = parts[0] ?? 0;
  const b = parts[1] ?? 0;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  const c = parts[2];
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

const globalUnicastIpv6 = new net.BlockList();
globalUnicastIpv6.addSubnet("2000::", 3, "ipv6");
const reservedUnicastIpv6 = new net.BlockList();
reservedUnicastIpv6.addSubnet("2001::", 23, "ipv6");
reservedUnicastIpv6.addSubnet("2001:db8::", 32, "ipv6");
reservedUnicastIpv6.addSubnet("2002::", 16, "ipv6");
reservedUnicastIpv6.addSubnet("3fff::", 20, "ipv6");

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const version = net.isIP(normalized);
  if (version === 4) {
    return isPrivateIpv4(normalized);
  }
  if (version === 6) {
    return !globalUnicastIpv6.check(normalized, "ipv6") || reservedUnicastIpv6.check(normalized, "ipv6");
  }
  return true;
}

export async function assertSafePublicUrl(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Format URL tidak valid.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Skema URL harus http atau https.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("URL dengan kredensial tidak diizinkan.");
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new Error("Host lokal tidak diizinkan (SSRF guard).");
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error("Alamat IP privat/internal diblokir (SSRF guard).");
    }
    return parsed;
  }

  const records = await dns.lookup(host, { all: true, verbatim: true });
  if (records.length === 0) {
    throw new Error(`DNS tidak ditemukan untuk host ${host}.`);
  }
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Resolusi DNS ${host} mengarah ke jaringan internal (SSRF guard).`);
    }
  }

  return parsed;
}

export async function safeFetchFollowingRedirects(
  rawUrl: string,
  options: {
    readonly headers?: Record<string, string>;
    readonly timeoutMs?: number;
    readonly maxRedirects?: number;
    readonly allowedRedirectDomains?: readonly string[];
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 25_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = withGroupSignal(options.signal ? AbortSignal.any([timeout, options.signal]) : timeout);
  const headers = new Headers(options.headers ?? DEFAULT_HTTP_HEADERS);
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    signal.throwIfAborted();
    await assertSafePublicUrl(currentUrl);
    signal.throwIfAborted();
    if (
      options.allowedRedirectDomains &&
      (!hostnameMatches(currentUrl, options.allowedRedirectDomains) ||
        (rawUrl.startsWith("https:") && currentUrl.startsWith("http:")))
    ) {
      throw new Error("Redirect keluar dari domain resmi diblokir.");
    }

    const response = await fetch(currentUrl, {
      method: "GET",
      headers,
      redirect: "manual",
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`HTTP ${response.status} tanpa header Location.`);
      }
      const next = new URL(location, currentUrl);
      if (next.origin !== new URL(currentUrl).origin) {
        headers.delete("authorization");
        headers.delete("cookie");
        headers.delete("x-csrftoken");
      }
      currentUrl = next.toString();
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error("Terlalu banyak redirect HTTP.");
}

export async function readProviderJson(response: Response, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Provider tidak memberikan respons JSON.");

  let total = 0;
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("Respons JSON provider melebihi batas ukuran.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

export interface DownloadRange {
  readonly start: number;
  readonly end: number;
  readonly total: number;
  readonly digest: Hash;
}

export class InvalidRangeError extends Error {}

type DownloadRequest = {
  readonly range?: DownloadRange;
  readonly expectedSha256?: string;
  readonly maxRedirects?: number;
  readonly allowedRedirectDomains?: readonly string[];
  readonly allowPlainText?: boolean;
  readonly url: string;
  readonly destPath: string;
  readonly maxBytes: number;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
};

export function streamHttpDownload(params: DownloadRequest): Promise<boolean> {
  providerUrl();
  return measure("transfer", async () => {
    // Limit inactivity, not total time spent receiving a large file.
    const idle = new AbortController();
    const timer = setTimeout(() => idle.abort(new DOMException("Transfer terhenti", "TimeoutError")), 10_000);
    const signal = params.signal ? AbortSignal.any([params.signal, idle.signal]) : idle.signal;
    try {
      return await downloadToDisk({ ...params, signal }, () => timer.refresh());
    } finally {
      clearTimeout(timer);
    }
  });
}

async function downloadToDisk(params: DownloadRequest, onProgress: () => void): Promise<boolean> {
  const job = workspace.getStore();
  if (job && job.available(params.destPath) === 0) {
    job.limited = true;
    throw new TempLimitError();
  }
  fs.mkdirSync(path.dirname(params.destPath), { recursive: true });
  const range = params.range;
  const headers = params.headers ?? DEFAULT_HTTP_HEADERS;
  const { response } = await safeFetchFollowingRedirects(params.url, {
    headers: range ? { ...headers, Range: `bytes=${range.start}-${range.end}`, "Accept-Encoding": "identity" } : headers,
    allowedRedirectDomains: params.allowedRedirectDomains,
    maxRedirects: params.maxRedirects,
    timeoutMs: params.timeoutMs ?? 45_000,
    signal: params.signal,
  });

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }

  // Never accept a full body, a compressed representation, or a different slice.
  const rangeSize = range ? range.end - range.start + 1 : 0;
  if (range && (response.status !== 206 ||
      response.headers.get("content-range") !== `bytes ${range.start}-${range.end}/${range.total}` ||
      (response.headers.get("content-encoding") ?? "identity") !== "identity" ||
      (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== rangeSize))) {
    await response.body.cancel().catch(() => {});
    throw new InvalidRangeError();
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.startsWith("text/html") ||
    contentType.startsWith("application/xhtml") ||
    contentType.startsWith("application/json") ||
    (!params.allowPlainText && contentType.startsWith("text/plain"))
  ) {
    await response.body.cancel().catch(() => {});
    throw new Error(`Respons bukan berkas media (Content-Type: ${contentType.split(";")[0]})`);
  }

  const contentLength = response.headers.get("content-length");
  if (contentLength && /^\d+$/.test(contentLength)) {
    const declared = Number(contentLength);
    if (declared > params.maxBytes) {
      await response.body.cancel().catch(() => {});
      throw new FileTooLargeError(`${(declared / (1024 * 1024)).toFixed(1)} MB`);
    }
  }

  const expected = range ? rangeSize : (contentLength && /^\d+$/.test(contentLength) ? Number(contentLength) : 0);
  try { job?.claim(params.destPath, 0, expected); }
  catch (error) { await response.body.cancel().catch(() => {}); throw error; }
  const reader = response.body.getReader();
  const digest = params.expectedSha256 ? createHash("sha256") : undefined;
  let written = 0;
  const output = fs.createWriteStream(params.destPath, { mode: 0o600 });

  try {
    await pipeline(async function* () {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;

        if (value.byteLength) onProgress();
        written += value.byteLength;
        if (range && written > rangeSize) throw new InvalidRangeError();
        if (written > params.maxBytes) {
          throw new FileTooLargeError(`> ${Math.floor(params.maxBytes / (1024 * 1024))} MB`);
        }
        job?.claim(params.destPath, written, expected);
        range?.digest.update(value);
        digest?.update(value);
        yield value;
      }
    }, output);
    if (range && written !== rangeSize) throw new InvalidRangeError();
    if (digest && digest.digest("hex") !== params.expectedSha256) throw new Error("Checksum file tidak cocok.");
  } catch (err) {
    discardedBytes(written);
    await reader.cancel().catch(() => {});
    // A source error can reject pipeline before the pending file open completes.
    if (!output.closed) await new Promise<void>(resolve => output.once("close", resolve));
    fs.rmSync(params.destPath, { force: true });
    job?.files.delete(params.destPath);
    throw err;
  } finally {
    reader.releaseLock();
  }

  if (params.allowedRedirectDomains && contentLength && !response.headers.has("content-encoding") && Number(contentLength) !== written) {
    fs.rmSync(params.destPath, { force: true });
    job?.files.delete(params.destPath);
    discardedBytes(written);
    throw new Error("Unduhan tidak lengkap.");
  }
  if (written === 0) {
    fs.rmSync(params.destPath, { force: true });
    job?.files.delete(params.destPath);
    return false;
  }
  job?.claim(params.destPath, written);
  return true;
}
