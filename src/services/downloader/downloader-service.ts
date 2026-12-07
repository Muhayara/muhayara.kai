import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import { sanitizeUrlDomain, type AuditService } from "../audit/audit-service.js";
import type { BotDatabase } from "../db/store.js";
import type { QueueSnapshot } from "../health/health-service.js";
import { JereXdKeyPool } from "./jerexd-client.js";
import { downloadInstagramMedia } from "./providers/ig.js";
import { downloadRedditMedia } from "./providers/reddit.js";
import { downloadTikTokMedia } from "./providers/tiktok.js";
import { downloadTwitterMedia } from "./providers/x.js";
import { analyzeYoutubeVideo, downloadYoutubeMedia } from "./providers/youtube.js";
import type {
  DownloadedMediaFile,
  DownloadOutcome,
  DownloadPlatform,
  YoutubeVideoInfo,
} from "./types.js";
import { isAllowedPlatformUrl } from "./url-guard.js";

export interface PendingYoutubeChoice {
  readonly url: string;
  readonly title: string;
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
}

export class DownloaderService {
  private readonly queue: PQueue;
  private readonly tmpRoot: string;
  private readonly maxMediaBytes: number;
  private readonly jerexdPool: JereXdKeyPool;

  private readonly pendingYtByUser = new LRUCache<string, PendingYoutubeChoice>({
    max: 500,
    ttl: 1000 * 60 * 10, // 10 menit seperti di muhayara_kai_bot
  });

  constructor(
    private readonly env: AppEnv,
    private readonly store: BotDatabase,
    private readonly logger: Logger,
    private readonly audit?: AuditService,
  ) {
    this.queue = new PQueue({ concurrency: env.downloadConcurrency });
    this.tmpRoot = path.resolve(path.dirname(path.resolve(env.dbPath)), "tmp");
    this.maxMediaBytes = env.maxMediaMb * 1024 * 1024;
    this.jerexdPool = new JereXdKeyPool(env.jerexdApiKeys, logger);
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  public get maxWhatsappMb(): number {
    return this.env.maxMediaMb;
  }

  public getQueueStats(): QueueSnapshot {
    return {
      name: "Downloader",
      running: this.queue.pending,
      queued: this.queue.size,
    };
  }

  public setPendingYoutubeChoice(userId: string, pending: PendingYoutubeChoice): void {
    this.pendingYtByUser.set(userId, pending);
  }

  public getPendingYoutubeChoice(userId: string): PendingYoutubeChoice | undefined {
    return this.pendingYtByUser.get(userId);
  }

  public clearPendingYoutubeChoice(userId: string): void {
    this.pendingYtByUser.delete(userId);
  }

  public async analyzeYoutube(url: string): Promise<YoutubeVideoInfo> {
    if (!isAllowedPlatformUrl(url, "yt")) {
      throw new Error("URL tidak valid untuk YouTube.");
    }
    return analyzeYoutubeVideo({
      url,
      cookiesDir: this.env.cookiesDir,
    });
  }

  public async download(params: {
    readonly userId: string;
    readonly platform: DownloadPlatform;
    readonly url: string;
    readonly quality?: string;
  }): Promise<DownloadOutcome> {
    const domain = sanitizeUrlDomain(params.url);

    if (!isAllowedPlatformUrl(params.url, params.platform)) {
      this.audit?.record({
        actorId: params.userId,
        action: "DOWNLOAD",
        target: domain,
        status: "denied",
        severity: "warning",
        detail: { platform: params.platform, reason: "disallowed_domain" },
      });
      return {
        files: [],
        errors: [`URL tidak valid atau bukan domain resmi untuk ${params.platform.toUpperCase()}.`],
        async cleanup() {},
      };
    }

    const jobId = crypto.randomBytes(6).toString("hex");
    const jobDir = path.join(this.tmpRoot, `dl_${params.platform}_${jobId}`);
    fs.mkdirSync(jobDir, { recursive: true });
    const startedAt = Date.now();

    const cleanup = async (): Promise<void> => {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup errors
      }
    };

    try {
      const result = await this.queue.add(async (): Promise<{
        files: DownloadedMediaFile[];
        errors: string[];
      }> => {
        switch (params.platform) {
          case "x":
            return downloadTwitterMedia({
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              logger: this.logger,
            });
          case "ig":
            return downloadInstagramMedia({
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              rapidApiKey: this.env.rapidApiKey,
              jerexdPool: this.jerexdPool,
              cookiesDir: this.env.cookiesDir,
              logger: this.logger,
            });
          case "reddit":
            return downloadRedditMedia({
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              cookiesDir: this.env.cookiesDir,
              proxyUrl: this.env.redditProxyUrl,
              proxySecret: this.env.redditProxySecret,
              logger: this.logger,
            });
          case "yt":
            return downloadYoutubeMedia({
              url: params.url,
              quality: params.quality ?? "720",
              jobDir,
              maxWhatsappBytes: this.maxMediaBytes,
              cookiesDir: this.env.cookiesDir,
              logger: this.logger,
            });
          case "tiktok":
            return downloadTikTokMedia({
              url: params.url,
              quality: params.quality,
              jobDir,
              maxBytes: this.maxMediaBytes,
              jerexdPool: this.jerexdPool,
              cookiesDir: this.env.cookiesDir,
              logger: this.logger,
            });
        }
      });

      if (!result) {
        await cleanup();
        return { files: [], errors: ["Antrean unduhan dibatalkan."], cleanup };
      }

      const durationMs = Date.now() - startedAt;

      if (result.files.length > 0) {
        this.store.incrementDownloadStat(params.userId, params.platform);
        this.audit?.record({
          actorId: params.userId,
          action: "DOWNLOAD",
          target: domain,
          status: "ok",
          severity: "info",
          detail: {
            platform: params.platform,
            domain,
            filesCount: result.files.length,
            durationMs,
          },
        });
      } else {
        await cleanup();
        this.audit?.record({
          actorId: params.userId,
          action: "DOWNLOAD",
          target: domain,
          status: "failed",
          severity: "error",
          detail: {
            platform: params.platform,
            domain,
            durationMs,
            err: result.errors[0] ?? "empty_result",
          },
        });
      }

      return {
        files: result.files,
        errors: result.errors,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      const msg = err instanceof Error ? err.message : String(err);
      this.audit?.record({
        actorId: params.userId,
        action: "DOWNLOAD",
        target: domain,
        status: "failed",
        severity: "error",
        detail: {
          platform: params.platform,
          domain,
          durationMs: Date.now() - startedAt,
          err: msg,
        },
      });
      this.logger.error({ platform: params.platform, err: msg }, "DownloaderService gagal");
      return {
        files: [],
        errors: [msg],
        cleanup,
      };
    }
  }
}
