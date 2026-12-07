import dns from "node:dns/promises";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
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
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  const version = net.isIP(normalized);
  if (version === 4) {
    return isPrivateIpv4(normalized);
  }
  if (version === 6) {
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA fc00::/7
    if (/^fe[89ab]/.test(normalized)) return true; // Link-local fe80::/10
    if (normalized.startsWith("::ffff:")) {
      const v4Suffix = normalized.slice("::ffff:".length);
      if (net.isIP(v4Suffix) === 4) {
        return isPrivateIpv4(v4Suffix);
      }
      // Hex form e.g. ::ffff:7f00:1
      return true;
    }
    return false;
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
  } = {},
): Promise<{ response: Response; finalUrl: string }> {
  const maxRedirects = options.maxRedirects ?? 5;
  const timeoutMs = options.timeoutMs ?? 25_000;
  let currentUrl = rawUrl;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertSafePublicUrl(currentUrl);
    if (
      options.allowedRedirectDomains &&
      !hostnameMatches(currentUrl, options.allowedRedirectDomains)
    ) {
      throw new Error("Redirect keluar dari domain resmi diblokir.");
    }

    const response = await fetch(currentUrl, {
      method: "GET",
      headers: options.headers ?? DEFAULT_HTTP_HEADERS,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`HTTP ${response.status} tanpa header Location.`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error("Terlalu banyak redirect HTTP.");
}

export async function streamHttpDownload(params: {
  readonly url: string;
  readonly destPath: string;
  readonly maxBytes: number;
  readonly headers?: Record<string, string>;
  readonly timeoutMs?: number;
}): Promise<boolean> {
  fs.mkdirSync(path.dirname(params.destPath), { recursive: true });
  const { response } = await safeFetchFollowingRedirects(params.url, {
    headers: params.headers ?? DEFAULT_HTTP_HEADERS,
    timeoutMs: params.timeoutMs ?? 45_000,
  });

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${response.status}`);
  }

  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (
    contentType.startsWith("text/html") ||
    contentType.startsWith("application/xhtml") ||
    contentType.startsWith("application/json") ||
    contentType.startsWith("text/plain")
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

  const reader = response.body.getReader();
  const out = fs.createWriteStream(params.destPath);
  let written = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      written += value.byteLength;
      if (written > params.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FileTooLargeError(`> ${Math.floor(params.maxBytes / (1024 * 1024))} MB`);
      }

      if (!out.write(value)) {
        await once(out, "drain");
      }
    }

    out.end();
    await once(out, "finish");
  } catch (err) {
    out.destroy();
    fs.rmSync(params.destPath, { force: true });
    throw err;
  }

  if (written === 0) {
    fs.rmSync(params.destPath, { force: true });
    return false;
  }
  return true;
}
