import { AsyncLocalStorage } from "node:async_hooks";
import { PLATFORM_LABELS, type DownloadPlatform } from "./types.js";
import type { ProviderHealth } from "./provider-health.js";
import { runYtDlp } from "./ytdlp-runner.js";

const platforms = { ...PLATFORM_LABELS, play: "Play", metadata: "YouTube metadata" };
type Platform = keyof typeof platforms;

// Only fixed labels enter the rolling history. Never retain arguments, errors or payloads.
const routes = new Map<string, string>([
  ["fx", "FxTwitter"], ["vx", "VxTwitter"], ["tikwm", "TikWM"],
  ["reddit", "Reddit JSON"], ["reddit-auth", "Reddit login"], ["reddit-proxy", "Proxy"],
  ["ig-v1", "Instagram V1"],
  ["instagram-looter2.p.rapidapi.com", "RapidAPI Looter2"],
  ["instagram-downloader-download-instagram-stories-videos4.p.rapidapi.com", "RapidAPI Stories"],
  ["instagram-post-reels-stories-downloader-api.p.rapidapi.com", "RapidAPI Reels"],
  ["yt-public", "yt-dlp publik"], ["yt-alt", "yt-dlp alternatif"], ["yt-auth", "yt-dlp login"],
  ["fb", "yt-dlp"], ["capcut", "yt-dlp"], ["yt-dlp", "yt-dlp"], ["cookies", "yt-dlp login"],
  ["compatible", "yt-dlp H.264"], ["attachment", "yt-dlp lampiran"],
]);
for (const path of ["instagram", "savefromins", "tiktok", "facebook", "pin", "pinterest-downloader",
  "threadsv2", "sssthreads", "threads", "capcut", "spotify", "play", "ytmp4"]) {
  routes.set(`/api/downloader/${path}`, `JereXD ${path}`);
}

function reason(error: unknown): string {
  const text = error instanceof Error ? error.name + " " + error.message : typeof error === "string" ? error : "";
  if (/timeout|timed out|abort/i.test(text)) return "timeout";
  if (/\b429\b|too many requests/i.test(text)) return "429";
  if (/not a bot|anti-bot|not a robot/i.test(text)) return "anti-bot";
  const status = /HTTP (?:Error )?([45]\d\d)\b/i.exec(text);
  if (status) return "HTTP " + status[1];
  if (/json|payload/i.test(text)) return "format";
  return "lainnya";
}

interface Sample { ms: number; fallback: boolean; failure?: string }
interface Row { platform: Platform; route: string; samples: Sample[] }
interface Lookup { metrics: ProviderMetrics; platform: Platform; tried: boolean; last?: Sample; supplement?: boolean }
const current = new AsyncLocalStorage<Lookup>();

export function providerSkipped(): void {
  const lookup = current.getStore();
  if (lookup) lookup.tried = true;
}

// A photo already delivered by the provider can still need an audio lookup.
export function supplementOnly(): void {
  const lookup = current.getStore();
  if (lookup) lookup.supplement = true;
}

export function noProviderResult(): void {
  const lookup = current.getStore();
  if (lookup?.last && !lookup.supplement) lookup.last.failure ??= "tanpa hasil";
}

export function beginProvider(route: string) {
  const lookup = current.getStore();
  if (!lookup || !routes.has(route)) return;
  // Supplemental transfers are not retries of a listing or a successfully fetched video.
  const extra = lookup.supplement || route === "compatible" || route === "attachment";
  const fallback = !extra && lookup.tried;
  if (!extra) {
    noProviderResult();
    lookup.tried = true;
  }
  const start = performance.now();
  return (error?: unknown) => {
    const sample = {
      ms: Math.round(performance.now() - start), fallback,
      failure: error === undefined ? undefined : reason(error),
    };
    if (!extra) lookup.last = sample;
    lookup.metrics.record(lookup.platform, route, sample);
  };
}

export async function measuredYtDlp(route: string, ...args: Parameters<typeof runYtDlp>) {
  const finish = beginProvider(route);
  const [, , , signal] = args;
  try {
    const result = await runYtDlp(...args);
    signal?.throwIfAborted();
    finish?.(result.timedOut ? "timeout" : result.code === 0 ? undefined : result.stderr);
    return result;
  } catch (error) {
    if (!signal?.aborted) finish?.(error);
    throw error;
  }
}

function failureSummary(samples: Sample[]): string {
  const counts = new Map<string, number>();
  for (const { failure } of samples) {
    if (failure) counts.set(failure, (counts.get(failure) ?? 0) + 1);
  }
  const causes = [...counts].map(([cause, count]) => count + "× " + cause);
  return causes.length ? " (" + causes.join(", ") + ")" : "";
}

const windowSize = 100;
export class ProviderMetrics {
  private readonly rows = new Map<string, Row>();

  run<T>(platform: Platform, task: () => Promise<T>): Promise<T> {
    return current.run({ metrics: this, platform, tried: false }, task);
  }

  record(platform: Platform, route: string, sample: Sample): void {
    const key = platform + ":" + route;
    const row = this.rows.get(key) ?? { platform, route, samples: [] as Sample[] };
    row.samples.push(sample);
    if (row.samples.length > windowSize) row.samples.shift();
    this.rows.set(key, row);
  }

  report(health: ProviderHealth, keyDelays: number[], keyCount = 0): string {
    const lines = ["*Provider downloader*",
      `Maks. ${windowSize} percobaan terakhir per jalur sejak restart.`,
      "P50/P95 (ms) · coba/gagal · fallback masuk · cooldown",
      "API sampai JSON, yt-dlp termasuk transfer. Tanpa pengiriman WA."];
    if (keyDelays.length) {
      const total = keyCount ? "/" + keyCount : "";
      lines.push(`Cooldown JereXD · ${keyDelays.length}${total} akun, terdekat ${Math.ceil(Math.min(...keyDelays) / 1000)} dtk`);
    }
    if (!this.rows.size) lines.push("Belum ada percobaan provider.");
    for (const [platform, label] of Object.entries(platforms)) {
      const rows = [...this.rows.values()].filter(row => row.platform === platform);
      if (!rows.length) continue;
      lines.push(`\n*${label}*`);
      for (const { route, samples } of rows) {
        const times = samples.map(s => s.ms).sort((a, b) => a - b);
        const percentile = (p: number) => times[Math.ceil(times.length * p) - 1];
        const failed = samples.filter(s => s.failure);
        const fallback = samples.filter(s => s.fallback).length;
        const youtube = route === "yt-public" || route === "yt-alt" || route === "yt-auth";
        const pause = Math.max(health.remaining(route), youtube ? health.remaining("yt-rate") : 0);
        lines.push([
          routes.get(route), `${percentile(.5)}/${percentile(.95)}`,
          `${times.length}/${failed.length}${failureSummary(failed)}`, fallback,
          pause ? Math.ceil(pause / 1000) + " dtk" : "—",
        ].join(" · "));
      }
    }
    return lines.join("\n");
  }
}
