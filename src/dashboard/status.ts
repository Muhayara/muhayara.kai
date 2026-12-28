import { queueSample, hasActivity } from "../services/health/queue-monitor.js";
import { execFileSync } from "node:child_process";
import { lstatSync, opendirSync, readFileSync, statfsSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { join } from "node:path";
import * as z from "zod/mini";
import { safeProvider } from "../services/health/command-trace.js";
import { PLATFORM_LABELS } from "../services/downloader/types.js";

export const categories = ["all", "general", "media", "downloader", "ai", "group", "owner", "tools"] as const;
export type Category = typeof categories[number];
export const services = ["cloudconvert", "groq", "iloveapi", "gemini"] as const;
const uint = z.int().check(z.minimum(0));
const platform = z.enum([...Object.values(PLATFORM_LABELS), "Play", "MediaFire", "YouTube metadata"]);
const providerCause = z.object({
  code: z.string().check(z.regex(/^(timeout|http_[45]\d\d|format|empty|verification|connection|config|size|unknown)$/)),
  count: uint,
});
export const build = z.string().check(z.regex(/^(?:[0-9a-f]{10}|dev|unknown)$/));
const releases = z.array(z.object({
  at:uint, from:build, to:z.string().check(z.regex(/^[0-9a-f]{10}$/)),
  result:z.enum(["failed","success"]), step:z.enum(["check","backup","merge","validate","install","restart"]),
})).check(z.maxLength(64));
const monitor = z.object({
  build:z.optional(build), historyMissed:z.optional(uint),
  profile: z.enum(["web", "desktop", "android"]), uptime: uint, rss: uint, missed: z.optional(uint),
  categories: z.record(z.string(), z.enum(categories)),
  limits: z.optional(z.partialRecord(z.enum(services), uint)),
  providerRequests: z.optional(z.array(z.object({
    platform, requests: uint, calls: uint, fallback: uint, sent: uint, files: uint,
  }))),
  providers: z.array(z.object({
    platform, p50: z.optional(uint), responses: z.optional(uint), results: z.optional(uint),
    formatted: z.optional(uint), formatIssues: z.optional(uint), sent: z.optional(uint),
    incomplete: z.optional(uint), files: z.optional(uint),
    causes: z.optional(z.catch(z.array(providerCause).check(z.maxLength(5)), [])),
    provider: z.string(), calls: uint, failed: uint, fallback: uint, p95: z.number(), cooldown: z.number(),
  })),
});
const heartbeat = z.object({ updatedAtMs: uint, connected: z.boolean(), monitoring: z.catch(z.optional(monitor), undefined) });
const backupEvent = z.object({
  at: uint,
  source: z.enum(["manual","weekly","update","check","unknown"]),
  result: z.enum(["local-failure","pending","uploaded","skipped","failed"]),
  step: z.optional(z.enum(["snapshot","verify","publish","no_rclone","config_read","config_write","list","no_remote","upload"])),
});
const evidence = z.object({
  uploadAt:uint, checkedAt:uint, matched:z.boolean(), restored:z.nullable(z.boolean()),
});
const backup = z.object({
  monitor: z.optional(z.object({
    lastUploadAt: z.nullable(uint), weekly: z.nullable(backupEvent),
    history: z.array(backupEvent).check(z.minLength(1), z.maxLength(12)),
  })),
  updatedAt: uint, failed: z.boolean(),
  snapshot: z.nullable(z.object({
    size: uint, verifiedAt: uint, drive: z.enum(["pending", "uploaded", "skipped", "failed"]),
    telegram: z.optional(z.enum(["pending", "uploaded", "skipped", "failed"])),
  })),
});

// Optional, display-only projection. Never enumerate user files or open the vault.
const label = z.string().check(z.regex(/^(?!.*\d{6})(?!.*[a-zA-Z0-9_-]{28})[\p{L}\p{N} ._()-]{1,100}$/u));
const index = z.object({
  items: z.array(z.object({
    source: z.enum(["Drive", "Vault"]), name: label, size: uint, at: uint,
    tags: z.array(label).check(z.maxLength(8)),
  })).check(z.maxLength(250)),
});

export function attempt<T>(read: () => T) {
  try { return read(); } catch { return null; }
}

export function regular(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile()) throw new Error("Berkas tidak tersedia");
  return stat.size;
}

function sidecar<T>(root: string, file: string, schema: z.ZodMiniType<T>) {
  return attempt(() => {
    const path = join(root, file);
    if (regular(path) > 65536) return null;
    return schema.parse(JSON.parse(readFileSync(path, "utf8")));
  });
}

// This route skips the full monitoring projection, SQLite and systemd entirely.
const queueBeat = z.object({ updatedAtMs:uint, monitoring:z.object({queueEpoch:uint}) });
export function readQueues(root:string, now=Date.now()) {
  const beat = sidecar(root,"wa-health.json",queueBeat);
  const sample = sidecar(root,"wa-queues.json",queueSample);
  if (!beat || !sample || beat.monitoring.queueEpoch !== sample.epoch ||
      beat.updatedAtMs < sample.epoch || beat.updatedAtMs > now || sample.at > now)
    return {status:"missing",now} as const;
  const {at,lanes,jobs} = sample;
  const expires = Math.min(beat.updatedAtMs+180_000,at+(hasActivity(sample)?15_000:45_000));
  if (now>=expires) return {status:"stale",at,now} as const;
  return {status:"fresh",now,at,expires,lanes,jobs} as const;
}

function temp(root: string) {
  const path = join(root, "tmp");
  if (!lstatSync(path).isDirectory()) return null;
  const dir = opendirSync(path);
  let files = 0, bytes = 0;
  try {
    for (let i = 0; i < 1000; i++) {
      const entry = dir.readSync();
      if (!entry) return { files, bytes, truncated: false };
      if (entry.isFile()) {
        const size = attempt(() => regular(join(path, entry.name)));
        if (size !== null) { files++; bytes += size; }
      }
    }
    return { files, bytes, truncated: true };
  } finally { dir.closeSync(); }
}

export function readStatus(root: string, production: boolean, now: number) {
  const beat = sidecar(root, "wa-health.json", heartbeat);
  const age = beat && now - beat.updatedAtMs;
  const fresh = age !== null && age >= 0 && age <= 180000;
  const info = beat?.monitoring;
  const ram = { total: totalmem(), used: totalmem() - freemem() };
  const swap = attempt(() => {
    const mem = readFileSync("/proc/meminfo", "utf8");
    const total = Number(/^SwapTotal:\s+(\d+)/m.exec(mem)?.[1]) * 1024;
    const free = Number(/^SwapFree:\s+(\d+)/m.exec(mem)?.[1]) * 1024;
    return Number.isFinite(total + free) ? { total, used: total - free } : null;
  });
  const disk = attempt(() => {
    const fs = statfsSync(root);
    return { total: fs.blocks * fs.bsize, used: (fs.blocks - fs.bfree) * fs.bsize };
  });
  const tunnel = production ? attempt(() => {
    const state = execFileSync("/usr/bin/systemctl", ["show", "cloudflared.service", "-p", "ActiveState", "--value"],
      { timeout: 750, maxBuffer: 256, encoding: "utf8", stdio: ["ignore","pipe","ignore"], env: { LANG: "C" } }).trim();
    return state === "active" ? "active" : state ? "inactive" : null;
  }) : null;
  const restarts = production ? attempt(() => {
    const n = execFileSync("/usr/bin/systemctl", ["show", "wa-bot.service", "-p", "NRestarts", "--value"],
      { timeout: 750, maxBuffer: 256, encoding: "utf8", stdio: ["ignore","pipe","ignore"], env: { LANG: "C" } }).trim();
    return /^\d+$/.test(n) ? Number(n) : null;
  }) : null;
  const diagnostics = join(root, "diagnostics");
  const hasDiagnostics = attempt(() => lstatSync(diagnostics).isDirectory());
  const record = sidecar(root, "bot.db.backup-status.json", backup);
  const log = record?.monitor;
  const latest = log?.history[0];
  const validLog = !log || (latest && latest.at === record?.updatedAt &&
    latest.result === (record.failed ? "local-failure" : record.snapshot?.drive) &&
    log.history.every((e,i) => e.at > 0 && e.at <= (log.history[i-1]?.at ?? now)) &&
    (!log.weekly || (log.weekly.source === "weekly" && log.weekly.at > 0 && log.weekly.at <= latest.at)) &&
    (log.lastUploadAt === null || (log.lastUploadAt > 0 && log.lastUploadAt <= latest.at)));
  const validBackup = record && validLog && record.updatedAt > 0 && record.updatedAt <= now && (record.snapshot
    ? record.snapshot.verifiedAt > 0 && record.snapshot.verifiedAt <= record.updatedAt && record.snapshot.size > 0
    : record.failed);
  const lastUploadAt = log?.lastUploadAt ?? (!record?.failed && record?.snapshot?.drive === "uploaded" ? record.updatedAt : null);
  const check = lastUploadAt && sidecar(root, "bot.db.backup-check.json", evidence);
  const verified = check && check.uploadAt === lastUploadAt && check.checkedAt >= check.uploadAt && check.checkedAt <= now &&
    (check.matched ? check.restored !== null : check.restored === null);
  return {
    categories: info?.categories ?? {}, limits: info?.limits, hasDiagnostics,
    service: {
      name: production ? "Bot 1" : "Bot 2", heartbeat: beat?.updatedAtMs, restarts, tunnel,
      status: !beat ? "unknown" : !fresh ? "stale" : beat.connected ? "online" : "offline",
      build:fresh ? info?.build : null, historyMissed:info?.historyMissed,
      releases:hasDiagnostics ? sidecar(diagnostics,"deployments.json",releases)?.filter(e=>e.at>0 && e.at<=now) : null,
      uptime: fresh ? info?.uptime : null, profile: info?.profile, rss: fresh ? info?.rss : null,
      ram, swap, disk, temp: attempt(() => temp(root)), missed: info?.missed,
      backup: validBackup ? {
        ...record,
        lastUploadAt, check: verified ? check : null,
        weeklyOverdue: log?.weekly ? now - log.weekly.at > 7 * 86400000 + 3600000 : null,
      } : null,
    },
    providerRequests: fresh ? info?.providerRequests : undefined,
    providers: fresh ? info?.providers.map(p => ({
      ...p, provider: safeProvider(p.provider), retryAt: p.cooldown ? beat!.updatedAtMs + p.cooldown : 0,
    })) : undefined,
    index: hasDiagnostics ? sidecar(diagnostics, "index.json", index)?.items ?? null : null,
  };
}
