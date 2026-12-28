import { AsyncLocalStorage } from "node:async_hooks";
import { PLATFORM_LABELS, type DownloadPlatform } from "./types.js";
import type { ProviderHealth } from "./provider-health.js";
import { runYtDlp } from "./ytdlp-runner.js";
import { routes } from "./provider-labels.js";
import { currentTrace } from "../health/command-perf.js";
import { failureCode, type Attempt } from "../health/command-trace.js";

const platforms = { ...PLATFORM_LABELS, play: "Play", mediafire: "MediaFire", metadata: "YouTube metadata" };
type Platform = keyof typeof platforms;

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

interface Sample {
  ms: number; fallback: boolean; failure?: string;
  discarded?: number; deliveredFiles?: number;
  metadata?: boolean; url?: boolean; format?: boolean; sent?: boolean;
  request?: RequestSample;
}
type RequestSample = { calls: number; fallback: boolean; sent: boolean; files: number };

// Keep the association on the in-memory result, never on a URL or sender ID.
const ready = new WeakMap<object, Sample>();
export function retainProviderSample(original: object, copy: object) {
  const sample = ready.get(original);
  if (sample) ready.set(copy, sample);
}
export function providerDelivered(file: object | undefined, complete: boolean, count = complete ? 1 : 0) {
  const sample = file && ready.get(file);
  if (sample && sample.sent === undefined) {
    sample.sent = complete;
    sample.deliveredFiles = count;
    if (sample.request) {
      sample.request.sent ||= complete;
      sample.request.files += count;
    }
  }
}

export function discardedBytes(bytes: number) {
  const sample = current.getStore()?.last;
  if (sample) sample.discarded = (sample.discarded ?? 0) + bytes;
}

export function providerUrl() {
  const lookup = current.getStore();
  if (lookup?.last && !lookup.supplement && !lookup.last.failure) lookup.last.url = true;
}

export function providerFormat() {
  const sample = current.getStore()?.last;
  return (file?: object, complete = true) => {
    if (!sample || sample.failure) return;
    if (file) sample.url = true;
    sample.format = !!file && complete;
    if (file) ready.set(file, sample);
  };
}

// Callers only pass interchangeable routes in the SAME privacy, price and quality tier.
export function ranked<T>(choices: readonly T[], key: (choice: T) => string): readonly T[] {
  const lookup = current.getStore();
  return lookup ? lookup.metrics.rank(lookup.platform, choices, key) : choices;
}
interface Row { platform: Platform; route: string; samples: Sample[] }
interface Lookup { health?: ProviderHealth; metrics: ProviderMetrics; platform: Platform; tried: boolean; last?: Sample; attempt?: Attempt; supplement?: boolean; request?: RequestSample }
const current = new AsyncLocalStorage<Lookup>();

export function mediaFireHealth() { return current.getStore()?.health; }

export function mediaFireAttempt(route: string, ms: number, code: string) {
  currentTrace()?.attempt(routes.get(route)!, ms, code, true);
  const lookup = current.getStore();
  if (!lookup) return;
  const sample: Sample = {
    ms: Math.round(ms), fallback: true, metadata: code === "ok" || code === "empty",
    failure: code === "ok" ? undefined : code === "empty" ? "tanpa hasil" : code,
  };
  lookup.metrics.record(lookup.platform, route, sample);
  lookup.last = sample;
}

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
  if (lookup?.last && !lookup.supplement && !lookup.last.failure) {
    lookup.last.failure = "tanpa hasil";
    if (lookup.attempt) lookup.attempt.code = "empty";
  }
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
  const trace = currentTrace();
  const start = performance.now();
  return (error?: unknown) => {
    const sample: Sample = {
      metadata: error === undefined,
      ms: Math.round(performance.now() - start), fallback,
      failure: error === undefined ? undefined : reason(error),
    };
    const attempt = trace?.attempt(routes.get(route)!, sample.ms, error === undefined ? "ok" : failureCode(error), fallback);
    if (!extra) {
      lookup.last = sample;
      lookup.attempt = attempt;
    }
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
function failureCounts(samples: Sample[]) {
  const counts = new Map<string, number>();
  for (const { failure } of samples) {
    if (!failure) continue;
    const reason = failure === "429" ? "http_429" : failure === "tanpa hasil" ? "empty"
      : failure === "anti-bot" ? "verification" : failure.replace(/^HTTP /, "http_");
    const code = /^(timeout|http_[45]\d\d|format|empty|verification|connection|config|size)$/.test(reason) ? reason : "unknown";
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts].sort((a,b) => b[1] - a[1]).slice(0,5).map(([code, count]) => ({ code, count }));
}

export class ProviderMetrics {
  private readonly rows = new Map<string, Row>();
  private readonly requests = new Map<Platform, RequestSample[]>();

  run<T>(platform: Platform, task: () => Promise<T>, health?: ProviderHealth): Promise<T> {
    return current.run({ metrics: this, platform, health, tried: false }, task);
  }

  record(platform: Platform, route: string, sample: Sample): void {
    // Start one observation at the first measured attempt. Skipped routes and
    // uninstrumented lookups must not inflate the request denominator.
    const lookup = current.getStore();
    if (lookup?.metrics === this && lookup.platform === platform) {
      if (!lookup.request) {
        const recent = this.requests.get(platform) ?? [];
        lookup.request = { calls: 0, fallback: false, sent: false, files: 0 };
        recent.push(lookup.request);
        if (recent.length > windowSize) recent.shift();
        this.requests.set(platform, recent);
      }
      sample.request = lookup.request;
      lookup.request.calls++;
      lookup.request.fallback ||= sample.fallback;
    }
    const key = platform + ":" + route;
    const row = this.rows.get(key) ?? { platform, route, samples: [] as Sample[] };
    row.samples.push(sample);
    if (row.samples.length > windowSize) row.samples.shift();
    this.rows.set(key, row);
  }

  requestSnapshot() {
    return [...this.requests].map(([platform, recent]) => ({
      platform: platforms[platform], requests: recent.length,
      calls: recent.reduce((n, r) => n + r.calls, 0),
      fallback: recent.filter(r => r.fallback).length,
      sent: recent.filter(r => r.sent).length,
      files: recent.reduce((n, r) => n + r.files, 0),
    }));
  }

  rank<T>(platform: Platform, choices: readonly T[], key: (choice: T) => string): readonly T[] {
    const scores = choices.map(choice => {
      const samples = this.rows.get(platform + ":" + key(choice))?.samples ?? [];
      const done = samples.filter(s => s.failure || s.format === false || s.sent !== undefined ||
        (platform === "metadata" && s.metadata));
      if (done.length < 5) return undefined;
      // Network/ACK uncertainty is a much weaker signal than an unusable file.
      return done.reduce((sum, s) => sum + (s.failure || s.format === false ? 0 : s.sent === false ? 0.8 : 1)
        - Math.min(s.ms / 60000, 0.1), 0) / done.length;
    });
    // Leave under-sampled routes in their original slots.
    const proven = choices.map((choice, i) => ({ choice, score: scores[i] }))
      .filter(row => row.score !== undefined).sort((a, b) => b.score! - a.score!);
    let next = 0;
    return choices.map((choice, i) => scores[i] === undefined ? choice : proven[next++]!.choice);
  }

  snapshot(health: ProviderHealth, keyDelays: number[] = [], keyCount = 0) {
    const poolWait = keyCount && keyDelays.length === keyCount ? Math.min(...keyDelays) : 0;
    return [...this.rows.values()].map(({ platform, route, samples }) => {
      const times = samples.map(s => s.ms).sort((a, b) => a - b);
      const shared = ["yt-public", "yt-alt", "yt-auth"].includes(route) ? health.remaining("yt-rate")
        : route.startsWith("/api/") || route === "mf-jere" ? poolWait : 0;
      return {
        platform: platforms[platform], provider: routes.get(route) ?? "-",
        calls: times.length, failed: samples.filter(s => s.failure).length,
        p50: times[Math.ceil(times.length * .5) - 1] ?? 0,
        responses: samples.filter(s => s.metadata).length,
        results: samples.filter(s => s.url).length,
        formatted: samples.filter(s => s.format).length,
        formatIssues: samples.filter(s => s.format === false && !s.failure).length,
        sent: samples.filter(s => s.sent).length,
        incomplete: samples.filter(s => s.sent === false).length,
        files: samples.reduce((n,s) => n + (s.deliveredFiles ?? 0), 0),
        causes: failureCounts(samples),
        fallback: samples.filter(s => s.fallback).length, p95: times[Math.ceil(times.length * .95) - 1] ?? 0,
        cooldown: Math.max(shared, health.remaining(route)),
      };
    });
  }

  report(health: ProviderHealth, keyDelays: number[], keyCount = 0): string {
    const lines = ["*Provider downloader*",
      `Maks. ${windowSize} percobaan terakhir per jalur sejak restart.`,
      "P50/P95 (ms) · coba/gagal · fallback masuk · cooldown",
      "Waktu API sampai JSON, yt-dlp termasuk transfer. M/U/F/K = respons OK, URL/berkas, format sesuai, kirim lengkap."];
    if (keyDelays.length) {
      const total = keyCount ? "/" + keyCount : "";
      lines.push(`Cooldown JereXD · ${keyDelays.length}${total} akun, terdekat ${Math.ceil(Math.min(...keyDelays) / 1000)} dtk`);
    }
    if (!this.rows.size) lines.push("Belum ada percobaan provider.");
    for (const [platform, label] of Object.entries(platforms)) {
      const rows = [...this.rows.values()].filter(row => row.platform === platform);
      if (!rows.length) continue;
      lines.push(`\n*${label}*`);
      const calls = rows.filter(row => row.route.startsWith("/api/") || row.route === "mf-jere").reduce((n, row) => n + row.samples.length, 0);
      const successes = rows.flatMap(row => row.samples).reduce((n, s) => n + (s.deliveredFiles ?? 0), 0);
      const discarded = rows.flatMap(row => row.samples).reduce((n, s) => n + (s.discarded ?? 0), 0);
      if (calls || discarded) lines.push(`JereXD/file terkonfirmasi: ${successes ? (calls / successes).toFixed(2) : "—"} • HTTP gagal: ${discarded} byte terbuang`);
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
          [samples.filter(s => s.metadata).length, samples.filter(s => s.url).length,
            samples.filter(s => s.format).length, samples.filter(s => s.sent).length].join("/"),
        ].join(" · "));
      }
    }
    return lines.join("\n");
  }
}
