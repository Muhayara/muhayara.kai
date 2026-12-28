import { safeErrorText } from "../../utils/logger.js";
import { AlbumRetries } from "./album-retries.js";
import { onAccessRevoked, requireAccess } from "../group-access.js";
import { DownloadBudget, workspace, TempLimitError } from "./temp-budget.js";
import { computeQueue } from "../media/resources.js";
import { ProviderMetrics, noProviderResult, providerFormat, retainProviderSample } from "./provider-metrics.js";
import { CommandJobs, JobCancelledError } from "../command-jobs.js";
import { currentTrace, measure } from "../health/command-perf.js";
import { protectDraft, releaseDraft, tempPath } from "../active-temp.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { LRUCache } from "lru-cache";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import { sanitizeUrlDomain, type AuditService } from "../audit/audit-service.js";
import type { BotDatabase } from "../db/store.js";
import type { QueueSnapshot } from "../health/health-service.js";
import { MEDIA_QUEUE_FULL_MESSAGE, MediaJobQueue, MediaQueueFullError, type QueueWaitListener } from "../media-job-queue.js";
import { JereXdKeyPool } from "./jerexd-client.js";
import { normalizeDownloadedFilesForWhatsApp } from "./media-normalizer.js";
import { downloadInstagramMedia } from "./providers/ig.js";
import {
  downloadExtendedPlatformMedia,
  searchAndDownloadSong,
} from "./providers/jerexd-platforms.js";
import { downloadRedditMedia } from "./providers/reddit.js";
import { downloadTikTokMedia } from "./providers/tiktok.js";
import { downloadTwitterMedia } from "./providers/x.js";
import { YoutubeMetadataQueue } from "./youtube-metadata-queue.js";
import { analyzeYoutubeVideo, canonicalYoutubeUrl, downloadYoutubeMedia } from "./providers/youtube.js";
import type {
  AlbumSource,
  DownloadedMediaFile,
  DownloadOutcome,
  DownloadPlatform,
} from "./types.js";
import { LocalMediaError } from "../media/local-media.js";
import { assertSafePublicUrl, DEFAULT_HTTP_HEADERS, isAllowedPlatformUrl, streamHttpDownload } from "./url-guard.js";

interface SavedVideo {
  readonly file: DownloadedMediaFile;
  consumed?: boolean;
}

function discardVideo(video: SavedVideo): void {
  releaseDraft(video.file.filePath);
  try {
    fs.rmSync(video.file.filePath, { force: true });
  } catch {
    // Leave locked files for the normal temp sweeper.
  }
}

export interface PendingYoutubeChoice {
  readonly menuId: string;
  readonly saved?: SavedVideo;
  readonly url: string;
  readonly title: string;
  readonly options: ReadonlyArray<{ readonly key: string; readonly label: string }>;
}

export class DownloaderService {
  private readonly queue: MediaJobQueue;
  readonly retries = new AlbumRetries();
  private readonly metadata: YoutubeMetadataQueue;
  private readonly tmpRoot: string;
  private readonly maxMediaBytes: number;
  private readonly jerexdPool: JereXdKeyPool;

  private readonly youtubeRequests = new Map<string, AbortController>();
  private readonly detachChoices = new Map<string, () => void>();
  private readonly pendingYtByChatSender = new LRUCache<string, PendingYoutubeChoice>({
    max: 500,
    maxSize: 256 * 1024 * 1024,
    sizeCalculation: choice => choice.saved?.file.sizeBytes ?? 1,
    ttlAutopurge: true,
    dispose: (choice, key) => {
      this.detachChoices.get(key)?.();
      this.detachChoices.delete(key);
      if (choice.saved && !choice.saved.consumed) discardVideo(choice.saved);
    },
    ttl: 1000 * 60 * 10, // 10 menit seperti di muhayara_kai_bot
  });

  constructor(
    private readonly env: AppEnv,
    private readonly store: BotDatabase,
    private readonly logger: Logger,
    private readonly audit?: AuditService,
    readonly tempBudget = new DownloadBudget(),
  ) {
    this.queue = new MediaJobQueue(env.downloadConcurrency);
    this.metadata = new YoutubeMetadataQueue(Math.min(2, env.downloadConcurrency));
    this.tmpRoot = path.resolve(path.dirname(path.resolve(env.dbPath)), "tmp");
    this.maxMediaBytes = env.maxMediaMb * 1024 * 1024;
    this.jerexdPool = new JereXdKeyPool(env.jerexdApiKeys, logger);
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  // Keep disk reservations through delivery, but return the network slot before ACK.
  public async queuePublic<T>(task: (root: string) => Promise<T>, waiting: QueueWaitListener,
    deliver?: (value: T) => Promise<void>): Promise<T> {
    const dir = tempPath(this.tmpRoot, "public_" + crypto.randomUUID());
    const job = this.tempBudget.open(dir, this.maxMediaBytes);
    try {
      return await workspace.run(job, async () => {
        const value = await this.queue.add(() => {
          fs.mkdirSync(dir, { recursive: true });
          return task(dir);
        }, waiting);
        requireAccess();
        job.reconcile("ready");
        await deliver?.(value);
        return value;
      });
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); }
      finally { this.tempBudget.close(dir); }
    }
  }

  public async publicBackup(route: "stickertele" | "terabox" | "mediafire", url: string) {
    if (!this.jerexdPool.hasKeys) throw new LocalMediaError("JereXD belum dikonfigurasi oleh Owner.");
    await assertSafePublicUrl("https://api.jerexd.my.id");
    const { json } = await this.jerexdPool.requestJson({ path: "/api/downloader/" + route, query: { url } });
    return json;
  }

  public get maxWhatsappMb(): number {
    return this.env.maxMediaMb;
  }

  public get isQueueFull(): boolean {
    return this.queue.isFull;
  }

  public getMetadataQueueStats(): QueueSnapshot {
    return this.metadata.stats();
  }

  public getQueueStats(): QueueSnapshot {
    return {
      name: "Downloader",
      running: this.queue.pending,
      queued: this.queue.size, oldestMs: this.queue.oldestMs,
    };
  }

  public async withYoutubeRequest<T>(key: string, task: (current: () => boolean, signal: AbortSignal) => Promise<T>, keepMenu = false) {
    const token = new AbortController();
    this.youtubeRequests.get(key)?.abort(new JobCancelledError());
    this.youtubeRequests.set(key, token);
    if (!keepMenu) this.pendingYtByChatSender.delete(key);
    const current = () => this.youtubeRequests.get(key) === token;
    try { return await task(current, token.signal); }
    finally { if (current()) this.youtubeRequests.delete(key); }
  }

  public cancelYoutubeRequest(key: string): boolean {
    this.youtubeRequests.get(key)?.abort(new JobCancelledError());
    const active = this.youtubeRequests.delete(key);
    return this.pendingYtByChatSender.delete(key) || active;
  }

  public setPendingYoutubeChoice(key: string, pending: PendingYoutubeChoice): void {
    requireAccess();
    this.pendingYtByChatSender.set(key, pending);
    this.detachChoices.set(key, onAccessRevoked(() => this.clearPendingYoutubeChoice(key)));
  }

  public getPendingYoutubeChoice(key: string): PendingYoutubeChoice | undefined {
    return this.pendingYtByChatSender.get(key);
  }

  public clearPendingYoutubeChoice(key: string): void {
    this.pendingYtByChatSender.delete(key);
  }

  public canOfferYoutubeVideo(file: DownloadedMediaFile): boolean {
    const size = fs.statSync(file.filePath).size;
    return size > 0 && size <= this.pendingYtByChatSender.maxSize;
  }

  public offerYoutubeVideo(key: string, url: string, file: DownloadedMediaFile, height: number, menuId: string): void {
    requireAccess();
    const sizeBytes = fs.statSync(file.filePath).size;
    // Move only the verified result out of the job that is about to be cleaned.
    const filePath = tempPath(this.tmpRoot, `yt_offer_${crypto.randomUUID()}.mp4`);
    fs.renameSync(file.filePath, filePath);
    protectDraft(filePath);
    const savedFile = { ...file, filePath, sizeBytes };
    retainProviderSample(file, savedFile);
    this.setPendingYoutubeChoice(key, {
      menuId, url, title: "YouTube", options: [{ key: String(height), label: `${height}p` }],
      saved: { file: savedFile },
    });
  }

  public takeYoutubeVideo(key: string) {
    const saved = this.getPendingYoutubeChoice(key)?.saved;
    if (!saved) return;
    saved.consumed = true;
    this.clearPendingYoutubeChoice(key);
    return { file: saved.file, cleanup: () => discardVideo(saved) };
  }

  public recordDelivery(userId: string, platform: DownloadPlatform | "mediafire" | "terabox" | "ttsticker" | "telesticker", confirmed: number, total: number, partial: boolean): void {
    const trace = currentTrace();
    if (trace) {
      trace.confirmed += confirmed;
      trace.expected += total;
    }
    const complete = total > 0 && confirmed === total && !partial;
    if (complete) {
      this.store.incrementDownloadStat(userId, platform);
      trace?.downloadPlatforms.push(platform);
    }
    this.audit?.record({
      actorId: userId,
      action: "DOWNLOAD",
      target: platform,
      status: complete ? "ok" : "failed",
      severity: complete ? "info" : "warning",
      detail: { platform, confirmed, total, execution: trace?.id, delivery: complete ? "confirmed" : confirmed ? "partial" : "unconfirmed" },
    });
  }

  private readonly metrics = new ProviderMetrics();

  get prefix() { return this.env.prefixes[0] ?? "."; }

  public trackMediaFire<T>(task: () => Promise<T>) {
    return this.metrics.run("mediafire", task, this.jerexdPool.health);
  }

  public providerSnapshot() {
    return this.metrics.snapshot(this.jerexdPool.health, this.jerexdPool.cooldowns(), this.jerexdPool.size);
  }

  public providerRequests() {
    return this.metrics.requestSnapshot();
  }

  public providerReport(): string {
    return this.metrics.report(this.jerexdPool.health, this.jerexdPool.cooldowns(), this.jerexdPool.size);
  }

  public async analyzeYoutube(url: string, onWaiting?: (id: string) => unknown, signal?: AbortSignal) {
    const canonical = canonicalYoutubeUrl(url);
    CommandJobs.progress("metadata");
    const shared = /^https:\/\/www\.youtube\.com\/watch\?v=[\w-]{11}$/.test(canonical) &&
      [...new URL(url).searchParams.keys()].every(key => ["v", "t", "si", "feature"].includes(key)) &&
      !fs.existsSync(path.resolve(this.env.cookiesDir, "youtube_cookies.txt"));
    const lookupKey = shared ? canonical : crypto.randomUUID();
    const info = await measure("metadata", () => this.metadata.lookup(lookupKey, sharedSignal => this.metrics.run("metadata", () => analyzeYoutubeVideo({
      signal: sharedSignal,
      hasBackup: this.jerexdPool.hasKeys,
      logger: this.logger,
      health: this.jerexdPool.health,
      url: canonical,
      cookiesDir: this.env.cookiesDir,
    })), onWaiting, signal));
    return { ...info, url };
  }

  private queueDownload<T extends { readonly files: readonly DownloadedMediaFile[] }>(
    jobDir: string,
    platform: DownloadPlatform | "play",
    fetchFiles: () => Promise<T>,
    onQueued?: QueueWaitListener,
  ) {
    CommandJobs.progress("metadata");
    const job = this.tempBudget.open(jobDir, this.maxMediaBytes);
    return this.queue.add(() => workspace.run(job, async () => {
      CommandJobs.progress("unduh");
      const { result, format } = await measure("provider", () => this.metrics.run(platform, async () => {
        const response = await fetchFiles();
        if (!response.files.length) noProviderResult();
        return { result: response, format: providerFormat() };
      }));
      requireAccess();
      job.album ||= result.files.length > 1;
      CommandJobs.progress("validasi format");
      job.reconcile("normalize");
      const normalized = result.files.length
        ? await computeQueue.add(() => normalizeDownloadedFilesForWhatsApp({
            files: result.files,
            jobDir,
            maxBytes: this.maxMediaBytes,
            logger: this.logger,
          }), onQueued)
        : { files: [], droppedReasons: [] };
      job.reconcile("ready");
      if (job.limited && !result.files.length) throw new TempLimitError();
      if (job.limited && job.album) normalized.droppedReasons.push(new TempLimitError().message);
      format(normalized.files[0], normalized.files.length === result.files.length && !normalized.droppedReasons.length);
      return { result, normalized };
    }), onQueued);
  }

  public async download(params: {
    readonly userId: string;
    readonly platform: DownloadPlatform;
    readonly url: string;
    readonly quality?: string;
    readonly onQueued?: QueueWaitListener;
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

    if (this.queue.isFull) {
      return { files: [], errors: [MEDIA_QUEUE_FULL_MESSAGE], queueFull: true, async cleanup() {} };
    }

    const jobId = crypto.randomBytes(6).toString("hex");
    const jobDir = tempPath(this.tmpRoot, `dl_${params.platform}_${jobId}`);
    fs.mkdirSync(jobDir, { recursive: true });
    const startedAt = Date.now();

    const cleanup = async (): Promise<void> => {
      try {
        fs.rmSync(jobDir, { recursive: true, force: true });
      } catch {
        this.logger.warn("Pembersihan direktori unduhan gagal.");
      } finally { this.tempBudget.close(jobDir); }
    };

    try {
      let offeredHeight: number | undefined;
      const job = await this.queueDownload(jobDir, params.platform, async (): Promise<{
        files: DownloadedMediaFile[];
        errors: string[];
        album?: DownloadOutcome["album"];
        sources?: DownloadOutcome["sources"];
      }> => {
        switch (params.platform) {
          case "x":
            return downloadTwitterMedia({
              health: this.jerexdPool.health,
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              logger: this.logger,
            });
          case "ig":
            return downloadInstagramMedia({
              health: this.jerexdPool.health,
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
              health: this.jerexdPool.health,
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              cookiesDir: this.env.cookiesDir,
              proxyUrl: this.env.redditProxyUrl,
              proxySecret: this.env.redditProxySecret,
              logger: this.logger,
            });
          case "yt": {
            const youtube = await downloadYoutubeMedia({
              url: params.url,
              quality: params.quality ?? "720",
              jobDir,
              maxWhatsappBytes: this.maxMediaBytes,
              cookiesDir: this.env.cookiesDir,
              jerexdPool: this.jerexdPool,
              logger: this.logger,
            });
            if (!youtube.alternative) return youtube;
            offeredHeight = youtube.alternative.height;
            return { files: [youtube.alternative.file], errors: [] };
          }
          case "tiktok":
            return downloadTikTokMedia({
              health: this.jerexdPool.health,
              url: params.url,
              quality: params.quality,
              jobDir,
              maxBytes: this.maxMediaBytes,
              jerexdPool: this.jerexdPool,
              cookiesDir: this.env.cookiesDir,
              logger: this.logger,
            });
          case "fb":
          case "threads":
          case "pin":
          case "capcut":
          case "spotify":
          case "soundcloud":
            return downloadExtendedPlatformMedia({
              health: this.jerexdPool.health,
              platform: params.platform,
              url: params.url,
              jobDir,
              maxBytes: this.maxMediaBytes,
              jerexdPool: this.jerexdPool,
              logger: this.logger,
            });
        }
      }, params.onQueued);

      if (!job) {
        await cleanup();
        return { files: [], errors: ["Antrean unduhan dibatalkan."], cleanup };
      }

      const { result, normalized } = job;
      const finalFiles = normalized.files;
      const finalErrors = [...result.errors, ...normalized.droppedReasons].map(safeErrorText);
      const durationMs = Date.now() - startedAt;

      if (offeredHeight && finalFiles[0]) {
        return {
          files: [], errors: [], cleanup,
          youtubeAlternative: { file: finalFiles[0], height: offeredHeight },
        };
      }

      if (!finalFiles.length) {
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
            err: finalErrors[0] ?? "empty_result",
          },
        });
      }

      return {
        files: finalFiles,
        album: result.album,
        sources: result.sources,
        errors: finalErrors,
        cleanup,
      };
    } catch (err) {
      await cleanup();
      if (err instanceof JobCancelledError) throw err;
      if (err instanceof MediaQueueFullError) return { files: [], errors: [MEDIA_QUEUE_FULL_MESSAGE], queueFull: true, cleanup };
      const msg = safeErrorText(err);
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

  public async retryAlbum(platform: DownloadPlatform, sources: readonly AlbumSource[],
    current: () => boolean, onQueued: QueueWaitListener): Promise<DownloadOutcome> {
    const jobDir = tempPath(this.tmpRoot, "dl_retry_" + crypto.randomUUID());
    fs.mkdirSync(jobDir, { recursive: true });
    const cleanup = async () => {
      try { fs.rmSync(jobDir, { recursive: true, force: true }); }
      finally { this.tempBudget.close(jobDir); }
    };
    try {
      const { normalized } = await this.queueDownload(jobDir, platform, async () => {
        const job = workspace.getStore()!;
        job.album = true;
        const files: DownloadedMediaFile[] = [];
        for (const item of sources) {
          requireAccess();
          if (!current()) break;
          const filePath = path.join(jobDir, item.sourceIndex + (item.kind === "video" ? ".mp4" : ".jpg"));
          try {
            const ok = await streamHttpDownload({
              url: item.url, destPath: filePath, maxBytes: this.maxMediaBytes, timeoutMs: 15_000,
              headers: item.referer ? { ...DEFAULT_HTTP_HEADERS, Referer: item.referer } : undefined,
            });
            if (ok) files.push({ filePath, kind: item.kind, sourceIndex: item.sourceIndex });
          } catch (error) {
            requireAccess();
            if (error instanceof JobCancelledError) throw error;
            // Expired or inaccessible CDN URLs never trigger another provider lookup.
          }
        }
        return { files };
      }, onQueued);
      return { files: normalized.files, errors: normalized.droppedReasons.map(safeErrorText), cleanup };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }

  public async playSong(params: {
    readonly userId: string;
    readonly query: string;
  }): Promise<
    DownloadOutcome & {
      readonly trackMeta: {
        readonly title: string;
        readonly artist: string;
        readonly duration: string;
      } | null;
    }
  > {
    const jobId = crypto.randomBytes(6).toString("hex");
    const jobDir = tempPath(this.tmpRoot, `dl_play_${jobId}`);
    fs.mkdirSync(jobDir, { recursive: true });
    const cleanup = async (): Promise<void> => {
      try { fs.rmSync(jobDir, { recursive: true, force: true }); }
      finally { this.tempBudget.close(jobDir); }
    };

    try {
      const job = await this.queueDownload(jobDir, "play", () =>
        searchAndDownloadSong({
          query: params.query,
          jobDir,
          maxBytes: this.maxMediaBytes,
          jerexdPool: this.jerexdPool,
          logger: this.logger,
        }),
      );

      if (!job) {
        await cleanup();
        return { files: [], trackMeta: null, errors: ["Antrean pencarian lagu dibatalkan."], cleanup };
      }

      const { result, normalized } = job;
      if (normalized.files.length === 0) {
        await cleanup();
        return {
          files: [],
          trackMeta: null,
          errors: [...result.errors, ...normalized.droppedReasons].map(safeErrorText),
          cleanup,
        };
      }

      return {
        files: normalized.files,
        trackMeta: result.trackMeta,
        errors: [...result.errors, ...normalized.droppedReasons].map(safeErrorText),
        cleanup,
      };
    } catch (err) {
      await cleanup();
      if (err instanceof JobCancelledError) throw err;
      const msg = safeErrorText(err);
      return { files: [], trackMeta: null, errors: [msg], cleanup };
    }
  }

  public async enhanceImageToHd(params: {
    readonly userId: string;
    readonly inputFilePath: string;
    readonly scale?: "2" | "4";
  }): Promise<{
    readonly filePath: string;
    readonly engine: string;
    cleanup(): void;
  }> {
    const token = crypto.randomBytes(6).toString("hex");
    const destFilePath = tempPath(this.tmpRoot, `hd_${token}.png`);
    const startedAt = Date.now();

    const out = await this.queue.add(async () =>
      this.jerexdPool.enhanceImageToHd({
        inputFilePath: params.inputFilePath,
        destFilePath,
        scale: params.scale,
      }),
    );

    if (!out) {
      fs.rmSync(destFilePath, { force: true });
      throw new Error("Antrean pemrosesan HD dibatalkan.");
    }

    this.audit?.record({
      actorId: params.userId,
      action: "DOWNLOAD",
      target: "jerexd.hd",
      status: "ok",
      severity: "info",
      detail: {
        engine: out.engine,
        keySlot: out.meta.keyIndex,
        durationMs: Date.now() - startedAt,
      },
    });

    return {
      filePath: out.filePath,
      engine: out.engine,
      cleanup: () => fs.rmSync(destFilePath, { force: true }),
    };
  }

  public async removeImageBackground(params: {
    readonly userId: string;
    readonly inputFilePath: string;
  }): Promise<{
    readonly filePath: string;
    cleanup(): void;
  }> {
    const token = crypto.randomBytes(6).toString("hex");
    const destPngPath = tempPath(this.tmpRoot, `nobg_${token}.png`);
    const startedAt = Date.now();

    const out = await this.queue.add(async () =>
      this.jerexdPool.removeImageBackground({
        inputFilePath: params.inputFilePath,
        destPngPath,
      }),
    );

    if (!out) {
      fs.rmSync(destPngPath, { force: true });
      throw new Error("Antrean hapus background dibatalkan.");
    }

    this.audit?.record({
      actorId: params.userId,
      action: "DOWNLOAD",
      target: "jerexd.removebg",
      status: "ok",
      severity: "info",
      detail: {
        keySlot: out.meta.keyIndex,
        durationMs: Date.now() - startedAt,
      },
    });

    return {
      filePath: out.filePath,
      cleanup: () => fs.rmSync(destPngPath, { force: true }),
    };
  }
}
