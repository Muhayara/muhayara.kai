import { hasStoredSqliteCreds } from "../../core/auth/sqlite-auth-provider.js";
import { backupReport } from "./backup-status.js";
import { ResourceMonitor } from "./resources.js";
import { activeTempPaths } from "../active-temp.js";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AppEnv } from "../../config/env.js";
import { measureEventLoopLagMs } from "../../utils/system-info.js";
import type { BotDatabase, DatabaseIntegrityStatus } from "../db/store.js";

export type HealthLevel = "healthy" | "degraded" | "critical";

export interface QueueSnapshot {
  readonly name: string;
  readonly running: number;
  readonly queued: number;
  readonly oldestMs?: number;
}

export interface BinaryProbeResult {
  readonly available: boolean;
  readonly version: string | null;
}

export interface FfmpegCapabilities {
  readonly ffmpeg: BinaryProbeResult;
  readonly ffprobe: BinaryProbeResult;
  readonly encoders: {
    readonly libwebp: boolean;
    readonly libwebpAnim: boolean;
    readonly libopus: boolean;
    readonly libmp3lame: boolean;
  };
}

export interface CookieFileStatus {
  readonly fileName: string;
  readonly present: boolean;
  readonly sizeBytes: number;
  readonly earliestExpiryDays: number | null;
  readonly expiredCount: number;
}

export interface TempDirReport {
  readonly totalFiles: number;
  readonly staleFiles: number;
  readonly totalBytes: number;
  readonly staleBytes: number;
}

export interface OperationalHealthReport {
  readonly checkedAtMs: number;
  readonly level: HealthLevel;
  readonly reasons: readonly string[];
  readonly connection: {
    readonly connected: boolean;
    readonly botUserJid: string | null;
    readonly reconnectCount: number;
    readonly authStorage: "file" | "sqlite";
    readonly credsPresent: boolean;
    readonly authFilesCount: number;
  };
  readonly database: DatabaseIntegrityStatus;
  readonly binaries: {
    readonly ytdlp: BinaryProbeResult;
    readonly media: FfmpegCapabilities;
  };
  readonly integrations: {
    readonly geminiConfigured: boolean;
    readonly activeGeminiModel: string;
    readonly jerexdKeysCount: number;
    readonly rapidApiConfigured: boolean;
    readonly redditProxyConfigured: boolean;
    readonly soundStickerEnabled: boolean;
  };
  readonly cookies: readonly CookieFileStatus[];
  readonly runtime: {
    readonly eventLoopLagMs: number;
    readonly rssBytes: number;
    readonly heapUsedBytes: number;
    readonly queues: readonly QueueSnapshot[];
    readonly temp: TempDirReport;
  };
  readonly telemetry24h: {
    readonly totalEvents: number;
    readonly okCount: number;
    readonly failedCount: number;
    readonly deniedCount: number;
    readonly alertCount: number;
    readonly downloadsCount: number;
    readonly aiQueriesCount: number;
    readonly stickersCount: number;
  };
}

export interface HealthServiceDeps {
  readonly env: AppEnv;
  readonly resources?: ResourceMonitor;
  readonly downloadBudgetReport?: () => string;
  readonly store: BotDatabase;
  readonly tmpRoot: string;
  readonly getConnectionStatus: () => {
    readonly connected: boolean;
    readonly botUserJid: string | null;
    readonly reconnectCount: number;
  };
  readonly getActiveAiModel?: () => string;
  readonly getQueues?: () => readonly QueueSnapshot[];
  readonly getDeliveryStats?: () => {
    pendingAcks: number; waitingBytes: number; bytes: number; outstanding: number; waiting: number;
  };
}

const COOKIE_FILES_TO_CHECK = [
  "youtube_cookies.txt",
  "ig_cookies.txt",
  "tiktok_cookies.txt",
  "reddit_cookies.json",
] as const;

const STALE_TEMP_AGE_MS = 30 * 60 * 1000; // 30 menit

function runQuickCommand(bin: string, args: readonly string[], timeoutMs = 5_000): Promise<{
  readonly ok: boolean;
  readonly stdout: string;
}> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ ok: false, stdout: "" });
      return;
    }

    let stdout = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve({ ok: false, stdout });
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 256 * 1024) stdout += chunk;
    });

    child.on("error", () => {
      clearTimeout(timer);
      resolve({ ok: false, stdout: "" });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, stdout });
    });
  });
}

function extractFirstLineVersion(raw: string): string | null {
  const first = raw.split(/\r?\n/)[0]?.trim() ?? "";
  if (!first) return null;
  const ffmpegMatch = first.match(/^ffmpeg version\s+([^\s]+)/i);
  if (ffmpegMatch?.[1]) return ffmpegMatch[1];
  const ffprobeMatch = first.match(/^ffprobe version\s+([^\s]+)/i);
  if (ffprobeMatch?.[1]) return ffprobeMatch[1];
  return first.slice(0, 48);
}

export function inspectCookieFile(filePath: string, nowMs: number = Date.now()): CookieFileStatus {
  const fileName = path.basename(filePath);
  if (!fs.existsSync(filePath)) {
    return {
      fileName,
      present: false,
      sizeBytes: 0,
      earliestExpiryDays: null,
      expiredCount: 0,
    };
  }

  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size === 0) {
      return {
        fileName,
        present: false,
        sizeBytes: 0,
        earliestExpiryDays: null,
        expiredCount: 0,
      };
    }

    const content = fs.readFileSync(filePath, "utf8");
    const expiriesSec: number[] = [];

    if (fileName.endsWith(".json")) {
      const parsed = JSON.parse(content) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "object" && item !== null) {
            const exp = Number((item as Record<string, unknown>).expirationDate ?? 0);
            if (Number.isFinite(exp) && exp > 0) {
              expiriesSec.push(exp);
            }
          }
        }
      }
    } else {
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const cols = trimmed.split("\t");
        if (cols.length >= 5) {
          const exp = Number(cols[4]);
          // Abaikan session cookie (expiry == 0)
          if (Number.isFinite(exp) && exp > 0) {
            expiriesSec.push(exp);
          }
        }
      }
    }

    const nowSec = Math.floor(nowMs / 1000);
    let expiredCount = 0;
    let minFutureSec: number | null = null;

    for (const exp of expiriesSec) {
      if (exp <= nowSec) {
        expiredCount += 1;
      } else if (minFutureSec === null || exp < minFutureSec) {
        minFutureSec = exp;
      }
    }

    const earliestExpiryDays =
      minFutureSec !== null ? Math.floor((minFutureSec - nowSec) / 86_400) : null;

    return {
      fileName,
      present: true,
      sizeBytes: st.size,
      earliestExpiryDays,
      expiredCount,
    };
  } catch {
    return {
      fileName,
      present: true,
      sizeBytes: 0,
      earliestExpiryDays: null,
      expiredCount: 0,
    };
  }
}

export function scanTempDir(tmpRoot: string, nowMs: number = Date.now()): TempDirReport {
  let totalFiles = 0;
  let staleFiles = 0;
  let totalBytes = 0;
  let staleBytes = 0;

  if (!fs.existsSync(tmpRoot)) {
    return { totalFiles: 0, staleFiles: 0, totalBytes: 0, staleBytes: 0 };
  }

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(fullPath);
          totalFiles += 1;
          totalBytes += st.size;
          if (nowMs - st.mtimeMs >= STALE_TEMP_AGE_MS) {
            staleFiles += 1;
            staleBytes += st.size;
          }
        } catch {
          // Ignore disappearing temp files
        }
      }
    }
  };

  walk(tmpRoot);
  return { totalFiles, staleFiles, totalBytes, staleBytes };
}

export function cleanStaleTempFiles(
  tmpRoot: string,
  maxAgeMs: number = STALE_TEMP_AGE_MS,
  nowMs: number = Date.now(),
): { readonly deletedFiles: number; readonly freedBytes: number } {
  if (!fs.existsSync(tmpRoot)) {
    return { deletedFiles: 0, freedBytes: 0 };
  }

  let deletedFiles = 0;
  let freedBytes = 0;

  const protectedPaths = activeTempPaths();
  const sweep = (dir: string, isRoot: boolean): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }

    let remaining = 0;
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (protectedPaths.has(path.resolve(fullPath))) {
        remaining++;
        continue;
      }
      if (entry.isDirectory()) {
        const emptySubdir = sweep(fullPath, false);
        if (!emptySubdir) remaining += 1;
      } else {
        try {
          const st = fs.statSync(fullPath);
          // A fresh mtime may have sub-millisecond precision beyond Date.now().
          if (maxAgeMs === 0 || nowMs - st.mtimeMs >= maxAgeMs) {
            fs.rmSync(fullPath, { force: true });
            deletedFiles += 1;
            freedBytes += st.size;
          } else {
            remaining += 1;
          }
        } catch {
          // Ignore race condition
        }
      }
    }

    if (!isRoot && remaining === 0) {
      try {
        fs.rmdirSync(dir);
        return true;
      } catch {
        return false;
      }
    }
    return remaining === 0;
  };

  sweep(tmpRoot, true);
  return { deletedFiles, freedBytes };
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class HealthService {
  private cachedBinaries: {
    readonly expiresAtMs: number;
    readonly ytdlp: BinaryProbeResult;
    readonly media: FfmpegCapabilities;
  } | null = null;

  constructor(private readonly deps: HealthServiceDeps) {}

  deliveryReport() {
    const stats = this.deps.getDeliveryStats?.();
    if (!stats) return "";
    return [
      `ACK WhatsApp tertunda • ${stats.pendingAcks}`,
      `Menunggu unggah • ${formatBytesCompact(stats.waitingBytes)}`,
      `Total media dalam pengiriman • ${stats.outstanding} pekerjaan (${formatBytesCompact(stats.bytes)})`,
      `Menunggu sebelum pemrosesan • ${stats.waiting}`,
    ].join("\n");
  }

  backupReport() {
    return backupReport(this.deps.env);
  }

  async resourceReport() {
    const monitor = this.deps.resources ?? new ResourceMonitor(this.deps.env);
    return [await monitor.report(this.deps.getQueues?.() ?? []), this.deps.downloadBudgetReport?.()].filter(Boolean).join("\n");
  }

  private async probeBinaries(nowMs: number): Promise<{
    readonly ytdlp: BinaryProbeResult;
    readonly media: FfmpegCapabilities;
  }> {
    if (this.cachedBinaries && nowMs < this.cachedBinaries.expiresAtMs) {
      return { ytdlp: this.cachedBinaries.ytdlp, media: this.cachedBinaries.media };
    }

    const [ytdlpRes, ffmpegVerRes, ffprobeVerRes, encodersRes] = await Promise.all([
      runQuickCommand("yt-dlp", ["--version"]),
      runQuickCommand("ffmpeg", ["-version"]),
      runQuickCommand("ffprobe", ["-version"]),
      runQuickCommand("ffmpeg", ["-hide_banner", "-encoders"]),
    ]);

    const ytdlp: BinaryProbeResult = {
      available: ytdlpRes.ok,
      version: ytdlpRes.ok ? extractFirstLineVersion(ytdlpRes.stdout) : null,
    };

    const encText = encodersRes.stdout;
    const media: FfmpegCapabilities = {
      ffmpeg: {
        available: ffmpegVerRes.ok,
        version: ffmpegVerRes.ok ? extractFirstLineVersion(ffmpegVerRes.stdout) : null,
      },
      ffprobe: {
        available: ffprobeVerRes.ok,
        version: ffprobeVerRes.ok ? extractFirstLineVersion(ffprobeVerRes.stdout) : null,
      },
      encoders: {
        libwebp: /\blibwebp\b/.test(encText),
        libwebpAnim: /\blibwebp_anim\b/.test(encText),
        libopus: /\blibopus\b/.test(encText),
        libmp3lame: /\blibmp3lame\b/.test(encText),
      },
    };

    this.cachedBinaries = {
      expiresAtMs: nowMs + 5 * 60 * 1000,
      ytdlp,
      media,
    };

    return { ytdlp, media };
  }

  public cleanTemp(maxAgeMs: number = STALE_TEMP_AGE_MS): {
    readonly deletedFiles: number;
    readonly freedBytes: number;
  } {
    return cleanStaleTempFiles(this.deps.tmpRoot, maxAgeMs);
  }

  public async checkAll(): Promise<OperationalHealthReport> {
    const nowMs = Date.now();
    const conn = this.deps.getConnectionStatus();
    const authStorage = this.deps.env.authStorage;
    let credsPresent = false;
    let authFilesCount = 0;

    try {
      if (authStorage === "sqlite") {
        credsPresent = hasStoredSqliteCreds(this.deps.env.authDbPath);
      } else {
        const authDir = path.resolve(this.deps.env.authDir);
        if (fs.existsSync(authDir)) {
          const files = fs.readdirSync(authDir, { withFileTypes: true });
          authFilesCount = files.filter(f => f.isFile() && f.name.endsWith(".json") && f.name !== "creds.json").length;
          const credentials = fs.lstatSync(path.join(authDir, "creds.json"));
          credsPresent = credentials.isFile() && credentials.size > 0;
        }
      }
    } catch {
      credsPresent = false;
    }

    const database = this.deps.store.checkIntegrity();
    const [{ ytdlp, media }, eventLoopLagMs] = await Promise.all([
      this.probeBinaries(nowMs),
      measureEventLoopLagMs(),
    ]);

    const cookiesDir = path.resolve(this.deps.env.cookiesDir);
    const cookies = COOKIE_FILES_TO_CHECK.map((name) =>
      inspectCookieFile(path.join(cookiesDir, name), nowMs),
    );

    const mem = process.memoryUsage();
    const temp = scanTempDir(this.deps.tmpRoot, nowMs);
    const queues = this.deps.getQueues ? this.deps.getQueues() : [];

    const summary24h = this.deps.store.getAuditSummary24h(nowMs - 24 * 60 * 60 * 1000);
    const rawGeminiKey = this.deps.env.geminiApiKey;
    const geminiConfigured =
      rawGeminiKey.length > 10 && rawGeminiKey !== "your_gemini_api_key_here";

    const criticalReasons: string[] = [];
    const degradedReasons: string[] = [];

    if (!credsPresent) degradedReasons.push("Kredensial sesi belum ditemukan atau tidak terbaca");
    if (!conn.connected) {
      criticalReasons.push("Socket WhatsApp sedang terputus");
    }
    if (!database.ok) {
      criticalReasons.push(`Integritas SQLite bermasalah (${database.message})`);
    }
    if (!media.ffmpeg.available || !media.ffprobe.available) {
      degradedReasons.push("Binary ffmpeg/ffprobe belum tersedia (Stiker & Muxing terganggu)");
    } else {
      if (!media.encoders.libwebp) {
        degradedReasons.push("Encoder ffmpeg libwebp tidak ditemukan");
      }
      if (this.deps.env.enableSoundSticker && !media.encoders.libopus) {
        degradedReasons.push("Encoder ffmpeg libopus tidak ditemukan untuk Sound Sticker");
      }
    }
    if (!ytdlp.available) {
      degradedReasons.push("Binary yt-dlp belum terpasang (Downloader fallback nonaktif)");
    }
    if (!geminiConfigured) {
      degradedReasons.push("GEMINI_API_KEY belum diisi (fitur .ai belum aktif)");
    }
    if (eventLoopLagMs > 120) {
      degradedReasons.push(`Event loop lag tinggi (${eventLoopLagMs.toFixed(1)} ms)`);
    }
    if (temp.staleFiles > 10) {
      degradedReasons.push(`${temp.staleFiles} file temp gantung (>30m) di data/tmp`);
    }

    const alertCount = summary24h.bySeverity["alert"] ?? 0;
    const failedCount = summary24h.byStatus["failed"] ?? 0;
    if (alertCount > 0) {
      degradedReasons.push(`${alertCount} Security Alert tercatat dalam 24 jam terakhir`);
    }
    if (failedCount >= 10) {
      degradedReasons.push(`${failedCount} eksekusi gagal dalam 24 jam terakhir`);
    }

    for (const ck of cookies) {
      if (ck.present && ck.earliestExpiryDays !== null && ck.earliestExpiryDays <= 5) {
        degradedReasons.push(`Cookie ${ck.fileName} hampir kedaluwarsa (${ck.earliestExpiryDays} hari)`);
      }
    }

    const level: HealthLevel =
      criticalReasons.length > 0
        ? "critical"
        : degradedReasons.length > 0
          ? "degraded"
          : "healthy";

    return {
      checkedAtMs: nowMs,
      level,
      reasons: [...criticalReasons, ...degradedReasons],
      connection: {
        connected: conn.connected,
        botUserJid: conn.botUserJid,
        reconnectCount: conn.reconnectCount,
        authStorage,
        credsPresent,
        authFilesCount,
      },
      database,
      binaries: { ytdlp, media },
      integrations: {
        geminiConfigured,
        activeGeminiModel: this.deps.getActiveAiModel
          ? this.deps.getActiveAiModel()
          : this.deps.env.geminiModel,
        jerexdKeysCount: this.deps.env.jerexdApiKeys.length,
        rapidApiConfigured: this.deps.env.rapidApiKey.length > 0,
        redditProxyConfigured: this.deps.env.redditProxyUrl.length > 0,
        soundStickerEnabled: this.deps.env.enableSoundSticker,
      },
      cookies,
      runtime: {
        eventLoopLagMs,
        rssBytes: mem.rss,
        heapUsedBytes: mem.heapUsed,
        queues,
        temp,
      },
      telemetry24h: {
        totalEvents: summary24h.total,
        okCount: summary24h.byStatus["ok"] ?? 0,
        failedCount,
        deniedCount: summary24h.byStatus["denied"] ?? 0,
        alertCount,
        downloadsCount: summary24h.byAction["DOWNLOAD"] ?? 0,
        aiQueriesCount: summary24h.byAction["AI_QUERY"] ?? 0,
        stickersCount:
          (summary24h.byAction["STICKER"] ?? 0) + (summary24h.byAction["SOUND_STICKER"] ?? 0),
      },
    };
  }
}
