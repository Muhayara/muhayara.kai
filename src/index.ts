import { AdaptiveResourceGuard } from "./services/health/resource-guard.js";
import { QueueMonitor } from "./services/health/queue-monitor.js";
import { PerformanceHistory } from "./services/health/history.js";
import { ResourceMonitor } from "./services/health/resources.js";
import { createPdfApi } from "./services/media/ilovepdf.js";
import { createMediaFireCommand } from "./commands/downloader/mediafire.js";
import { createTeraBoxCommand } from "./commands/downloader/terabox.js";
import { createTtStickerCommand } from "./commands/downloader/ttsticker.js";
import { createTeleStickerCommand } from "./commands/downloader/telesticker.js";
import { createTranscribeCommand } from "./commands/ai/transcribe.js";
import { createImgPromptCommand } from "./commands/ai/imgprompt.js";
import { createYtSummaryCommand } from "./commands/ai/ytsummary.js";
import { groqSpeech } from "./services/ai/transcribe.js";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

// Utamakan IPv4 di Linux untuk mencegah delay 15-30 detik akibat IPv6 blackhole (Gemini API & CDN WA)
dns.setDefaultResultOrder("ipv4first");
if (typeof net.setDefaultAutoSelectFamilyAttemptTimeout === "function") {
  net.setDefaultAutoSelectFamilyAttemptTimeout(300);
}
import { createAiCommand } from "./commands/ai/ai.js";
import { createAiModelCommand } from "./commands/ai/aimodel.js";
import { createCapcutCommand } from "./commands/downloader/capcut.js";
import { createUlangCommand } from "./commands/downloader/ulang.js";
import { createDlCommand } from "./commands/downloader/dl.js";
import { createFbCommand } from "./commands/downloader/fb.js";
import { createIgCommand } from "./commands/downloader/ig.js";
import { createMystatsCommand } from "./commands/downloader/mystats.js";
import { createPinCommand } from "./commands/downloader/pin.js";
import { createPlayCommand } from "./commands/downloader/play.js";
import { createRedditCommand } from "./commands/downloader/reddit.js";
import { createSoundCloudCommand } from "./commands/downloader/soundcloud.js";
import { createSpotifyCommand } from "./commands/downloader/spotify.js";
import { createThreadsCommand } from "./commands/downloader/threads.js";
import { createTikTokCommand } from "./commands/downloader/tt.js";
import { createXCommand } from "./commands/downloader/x.js";
import { createYtCommand } from "./commands/downloader/yt.js";
import { createYtaCommand } from "./commands/downloader/yta.js";
import { createHelpCommand } from "./commands/general/help.js";
import { createInfoCommand } from "./commands/general/info.js";
import { pingCommand } from "./commands/general/ping.js";
import { createAddMemberCommand } from "./commands/group/addmember.js";
import { createAntilinkCommand } from "./commands/group/antilink.js";
import { createDelCommand } from "./commands/group/del.js";
import { createDemoteCommand } from "./commands/group/demote.js";
import { createGoodbyeCommand } from "./commands/group/goodbye.js";
import { createGroupSettingCommand } from "./commands/group/group.js";
import { createGroupInfoCommand } from "./commands/group/groupinfo.js";
import { createHidetagCommand } from "./commands/group/hidetag.js";
import { createKickCommand } from "./commands/group/kick.js";
import { createLinkGrupCommand } from "./commands/group/linkgrup.js";
import { createMuteCommand } from "./commands/group/mute.js";
import { createPromoteCommand } from "./commands/group/promote.js";
import { createRevokeLinkCommand } from "./commands/group/revokelink.js";
import { createTagallCommand } from "./commands/group/tagall.js";
import { createWelcomeCommand } from "./commands/group/welcome.js";
import { createHdCommand } from "./commands/media/hd.js";
import { createQcCommand, createQcTimpaCommand } from "./commands/media/qc.js";
import { createRemoveBgCommand } from "./commands/media/removebg.js";
import { createViewOnceCommand } from "./commands/media/rvo.js";
import { createSmemeCommand } from "./commands/media/smeme.js";
import {
  createSoundStickerCommand,
  createSoundStickerDraftStore,
} from "./commands/media/soundsticker.js";
import { createSoundStickerCropCommand } from "./commands/media/soundstickerc.js";
import { createStickerCommand } from "./commands/media/sticker.js";
import { createCompressCommand } from "./commands/media/compress.js";
import { createBratCommand } from "./commands/media/brat.js";
import { createBratVidCommand } from "./commands/media/bratvid.js";
import { createQrCommand } from "./commands/tools/qr.js";
import { createRedactCommand } from "./commands/tools/redact.js";
import { createReceiptCommand } from "./commands/tools/receipt.js";
import { createScanQrCommand } from "./commands/tools/scanqr.js";
import { createPdfCommand } from "./commands/tools/pdf.js";
import { createMergePdfCommand } from "./commands/tools/mergepdf.js";
import { createCompressPdfCommand } from "./commands/tools/compresspdf.js";
import { PdfBatches } from "./commands/tools/pdf-batch.js";
import { createMediaInfoCommand } from "./commands/media/mediainfo.js";
import { createToImgCommand } from "./commands/media/toimg.js";
import { createToMp3Command } from "./commands/media/tomp3.js";
import { createToVnCommand } from "./commands/media/tovn.js";
import { createTtpCommand } from "./commands/media/ttp.js";
import { createWmCommand } from "./commands/media/wm.js";
import { createAddCommand } from "./commands/owner/add.js";
import { createBackupCommand } from "./commands/owner/backup.js";
import { createBlacklistCommand } from "./commands/owner/blacklist.js";
import { createWrappedCommand } from "./commands/general/wrapped.js";
import { createErrorsCommand } from "./commands/owner/errors.js";
import { runningBuild } from "./services/health/version.js";
import { IncidentJournal } from "./services/health/incidents.js";
import { createHealthCommand } from "./commands/owner/health.js";
import { createLogExportCommand } from "./commands/owner/logexport.js";
import { createLogsCommand } from "./commands/owner/logs.js";
import { createWhitelistCommand } from "./commands/owner/whitelist.js";
import { createAntreanCommand } from "./commands/tools/antrean.js";
import { createBatalCommand } from "./commands/tools/batal.js";
import { createCalcCommand } from "./commands/tools/calc.js";
import { createRemindCommand } from "./commands/tools/remind.js";
import { createTranslateCommand } from "./commands/tools/translate.js";
import { parseEnv } from "./config/env.js";
import { MultiFileAuthProvider } from "./core/auth/multifile-auth-provider.js";
import { SqliteAuthProvider } from "./core/auth/sqlite-auth-provider.js";
import { ConnectionManager, EXIT_CODE_LOGGED_OUT } from "./core/connection.js";
import { IntakeFilter } from "./core/intake.js";
import { CommandRegistry } from "./core/registry.js";
import { CommandRouter } from "./core/router.js";
import { MediaCapacity } from "./services/media-capacity.js";
import { Sender } from "./core/sender.js";
import { AiService } from "./services/ai/ai-service.js";
import { AuditService } from "./services/audit/audit-service.js";
import { BotDatabase } from "./services/db/store.js";
import { DownloaderService } from "./services/downloader/downloader-service.js";
import { HealthService } from "./services/health/health-service.js";
import { ensureSoundStickerProtoPatched } from "./services/media/audio-sticker-proto.js";
import { StickerService } from "./services/media/sticker-service.js";
import { ViewOnceCache } from "./services/media/view-once.js";
import { startGoldBridge } from "./services/gold.js";
import { SchedulerService } from "./services/scheduler/scheduler-service.js";
import { serviceMemory } from "./services/media/resources.js";
import { startRuntimeMonitor, stopRuntimeMonitor } from "./utils/system-info.js";
import { toPnJid } from "./utils/jid.js";
import { createLogger, safeLogText } from "./utils/logger.js";

function resetTempDir(baseDir: string): string {
  const tmpDir = path.resolve(baseDir, "tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const staleCutoffMs = Date.now() - 10 * 60 * 1000;
  try {
    for (const entry of fs.readdirSync(tmpDir)) {
      const full = path.join(tmpDir, entry);
      try {
        const st = fs.statSync(full);
        if (st.mtimeMs < staleCutoffMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // Abaikan file temp yang baru saja dihapus proses lain
      }
    }
  } catch {
    // Abaikan bila folder baru dibuat
  }
  return tmpDir;
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const env = parseEnv();
  const logger = createLogger(env.logLevel);

  const dataRoot = path.dirname(path.resolve(env.dbPath));
  const tmpRoot = resetTempDir(dataRoot);
  fs.mkdirSync(path.resolve(env.cookiesDir), { recursive: true });

  if (env.enableSoundSticker) {
    ensureSoundStickerProtoPatched();
  }

  let connectionRef: ConnectionManager | null = null;
  const store = new BotDatabase(env.dbPath, logger, {
    whitelist: env.accessMode === "whitelist",
    isOwner: jid => connectionRef?.isOwnerPeer(jid) ?? false,
  });
  const audit = new AuditService({ store, logger });
  startRuntimeMonitor();
  store.purgeStaleAiSessions();

  const isSelfMode = env.accessMode === "self";
  const envBlacklistedGroupSet = new Set(env.blacklistedGroups ?? []);
  const intake = new IntakeFilter({
    alternatePeer: jid => jid.endsWith("@lid") ? store.getPnForLid(jid) : store.getLidForPn(jid),
    dmOnly: env.dmOnly,
    selfOnly: isSelfMode,
    botStartedAtMs: startedAtMs,
    isGroupWhitelisted: (groupJid) => store.isGroupWhitelisted(groupJid),
    isGroupBlacklisted: (groupJid) =>
      envBlacklistedGroupSet.has(groupJid) || store.isGroupBlacklisted(groupJid),
    canOwnerBootstrapGroup: (msg) => connectionRef?.isOwnerBootstrapGroupCommand(msg) ?? false,
    canBypassBlacklistedGroup: (msg) => connectionRef?.isSelfBlacklistControlCommand(msg) ?? false,
  });

  const registry = new CommandRegistry({ enabledCommands: env.enabledCommands });
  const guard = isSelfMode ? undefined : new AdaptiveResourceGuard(state => logger.info(state, "Resource Guard berubah"));
  const resources = new ResourceMonitor(env, undefined, guard?.snapshot);
  const mediaCapacity = new MediaCapacity(256 * 1024 * 1024, 6, env.maxMediaMb * 1024 * 1024, guard);
  const history = isSelfMode || env.dbPath === ":memory:" ? undefined : new PerformanceHistory(dataRoot, runningBuild.slice(0,10));
  const incidents = isSelfMode ? undefined : new IncidentJournal(
    env.dbPath === ":memory:" ? ":memory:" : path.join(dataRoot, "diagnostics", "incidents.db"), runningBuild);
  const wrapped = !isSelfMode && (!env.enabledCommands || env.enabledCommands.includes("wrapped"))
    ? store.enableWrapped() : undefined;
  const router = new CommandRouter({
    incidents, history, wrapped,
    mediaCapacity,
    dailyLimits: env.dailyLimits,
    preflight: (name, args, ctx) => resources.check(name, args, ctx.media ?? ctx.quoted?.media ?? undefined),
    prefixes: env.prefixes,
    accessMode: env.accessMode,
    registry,
    store,
    audit,
    logger,
  });

  const authProvider =
    env.authStorage === "sqlite"
      ? new SqliteAuthProvider(env.authDbPath, logger)
      : new MultiFileAuthProvider(env.authDir, logger);
  const chatKey = (chat: string) => store.mediaChatKey(chat);
  const viewOnceCache = new ViewOnceCache({ chatKey });
  let triggerShutdown: ((signal: string, exitCode?: number) => Promise<void>) | null = null;
  const connection = new ConnectionManager(
    {
      env,
      authProvider,
      store,
      intake,
      router,
      logger,
      audit,
      viewOnceCache,
      monitoring: isSelfMode ? undefined : connected => {
        history?.sample(connected);
        return {
          queueEpoch: startedAtMs, build: runningBuild.slice(0,10), historyMissed: history?.missed,
          profile: env.waBrowserProfile, uptime: Math.floor(process.uptime()), rss: process.memoryUsage.rss(),
          limits: env.dailyLimits, providers: downloader.providerSnapshot(), providerRequests: downloader.providerRequests(),
          missed: incidents?.missed,
          categories: Object.fromEntries(registry.listAll().map(c => [c.name, c.category])),
        };
      },
      onFatalLoggedOut: () => {
        if (triggerShutdown) {
          void triggerShutdown("WA_LOGGED_OUT_401", EXIT_CODE_LOGGED_OUT);
        } else {
          process.exit(EXIT_CODE_LOGGED_OUT);
        }
      },
    },
    (getSocket) => new Sender(getSocket, intake, logger, tmpRoot, chatKey, mediaCapacity),
  );
  connectionRef = connection;
  // Retention checks configured Owner identities via the connection.
  audit.startRetention();

  // Sambungkan Auto Security Alert AAA ke WhatsApp Owner utama (dinonaktifkan di mode self agar tidak ada DM otomatis)
  const primaryOwnerJid = toPnJid(env.ownerNumbers[0] ?? "");
  if (primaryOwnerJid && !isSelfMode) {
    audit.setOwnerNotifier(async (alertText) => {
      await connection.sender.reply(primaryOwnerJid, alertText);
    });
  }

  const downloader = new DownloaderService(env, store, logger, audit);
  const stickerService = new StickerService(env, logger, audit);
  const aiService = new AiService(env, store, logger, audit);
  const scheduler = new SchedulerService({
    store,
    logger,
    audit,
    tmpRoot,
    isConnected: () => connection.getConnectionStatus().connected,
    canSendToDm: jid => store.canSendDm(jid),
    canSendToGroup: (jid) => isSelfMode
      ? !envBlacklistedGroupSet.has(jid) && !store.isGroupBlacklisted(jid)
      : store.isGroupWhitelisted(jid),
    sendReminder: params => connection.sender.sendReminder(params),
  });
  const getQueues = () => [
    ...connection.sender.getQueueStats(),
    downloader.getQueueStats(),
    downloader.getMetadataQueueStats(),
    ...stickerService.getQueueStats(),
    aiService.getQueueStats(),
  ];
  const queueMonitor = isSelfMode || env.dbPath === ":memory:" ? undefined :
    new QueueMonitor(dataRoot,startedAtMs,router.jobs,getQueues,guard?.snapshot);
  const healthService = new HealthService({
    resources,
    env,
    store,
    tmpRoot,
    getConnectionStatus: () => connection.getConnectionStatus(),
    getActiveAiModel: () => aiService.getActiveModel(),
    getDeliveryStats: () => connection.sender.getDeliveryStats(),
    downloadBudgetReport: () => downloader.tempBudget.report(),
    getQueues,
  });

  const defaultPrefix = env.prefixes[0] ?? ".";

  // 1. General & Owner Commands
  registry.register(pingCommand);
  registry.register(
    createInfoCommand({
      botName: env.botName,
      prefixes: env.prefixes,
      dmOnly: env.dmOnly,
      accessMode: env.accessMode,
      ownersCount: env.ownerNumbers.length,
      startedAtMs,
      registry,
      store,
      getLoad: () => ({ queues: getQueues(), memory: serviceMemory(), responseP95Ms: router.perf.recentResponseP95Ms() }),
      getConnectionStatus: () => connection.getConnectionStatus(),
    }),
  );
  const lidResolver = (pnJid: string) => connection.resolveLidForPn(pnJid);
  const groupProviders = {
    listParticipatingGroups: () => connection.listParticipatingGroups(),
    getGroupSummary: (groupJid: string) => connection.getGroupSummary(groupJid),
  };
  registry.register(createAddCommand(store, lidResolver, audit, defaultPrefix, groupProviders));
  registry.register(createWhitelistCommand(store, lidResolver, audit, defaultPrefix, groupProviders));
  if (isSelfMode) {
    registry.register(
      createBlacklistCommand({
        store,
        envBlacklistedGroups: env.blacklistedGroups ?? [],
        audit,
        defaultPrefix,
        groupProviders,
      }),
    );
  }
  if (wrapped) registry.register(createWrappedCommand(wrapped));
  if (incidents) registry.register(createErrorsCommand(incidents, tmpRoot, trigger => registry.get(trigger)?.name));
  registry.register(createLogsCommand(audit, defaultPrefix));
  registry.register(createLogExportCommand(audit, tmpRoot, defaultPrefix));
  registry.register(createHealthCommand(healthService, audit, defaultPrefix, router.perf,
    trigger => registry.get(trigger)?.name, () => downloader.providerReport(), () => router.quota.report(),
    incidents && (() => incidents.health())));

  // 2. Multi-Platform Downloader Commands (11 Platforms + Instant Song Play)
  registry.register(createDlCommand(downloader));
  registry.register(createUlangCommand(downloader));
  registry.register(createMediaFireCommand(downloader, defaultPrefix));
  registry.register(createTeraBoxCommand(downloader, defaultPrefix));
  registry.register(createTtStickerCommand(downloader, stickerService, defaultPrefix));
  registry.register(createTeleStickerCommand(downloader, stickerService, env.telegramBotToken, defaultPrefix));
  registry.register(createTikTokCommand(downloader, defaultPrefix));
  registry.register(createIgCommand(downloader));
  registry.register(createYtCommand(downloader, defaultPrefix, mediaCapacity));
  registry.register(createYtaCommand(downloader));
  registry.register(createPlayCommand(downloader));
  registry.register(createXCommand(downloader));
  registry.register(createRedditCommand(downloader));
  registry.register(createFbCommand(downloader));
  registry.register(createThreadsCommand(downloader));
  registry.register(createPinCommand(downloader));
  registry.register(createCapcutCommand(downloader));
  registry.register(createSpotifyCommand(downloader));
  registry.register(createSoundCloudCommand(downloader));
  registry.register(createMystatsCommand(store, env.botName, defaultPrefix));

  // 3. Sticker Maker, WhatsApp Beta Sound Sticker, AI Image Tools & View-Once Commands
  const soundStickerDrafts = createSoundStickerDraftStore();
  registry.register(createStickerCommand(stickerService, defaultPrefix));
  registry.register(createWmCommand(stickerService, defaultPrefix));
  registry.register(createSmemeCommand(stickerService, defaultPrefix));
  registry.register(createTtpCommand(stickerService, defaultPrefix));
  registry.register(createQcCommand(stickerService, defaultPrefix));
  registry.register(createQcTimpaCommand(stickerService, defaultPrefix));
  registry.register(createCompressCommand(stickerService, defaultPrefix, env.cloudConvertApiKey));
  registry.register(createBratCommand(stickerService, defaultPrefix));
  registry.register(createBratVidCommand(stickerService, defaultPrefix));
  registry.register(createQrCommand(stickerService, defaultPrefix));
  registry.register(createScanQrCommand(stickerService, defaultPrefix));
  if (!isSelfMode) registry.register(createRedactCommand(stickerService, defaultPrefix));
  if (!isSelfMode) registry.register(createReceiptCommand(stickerService, aiService, defaultPrefix));
  const pdfApi = createPdfApi(env.ilovePdfPublicKey);
  const pdfBatches = new PdfBatches(stickerService, defaultPrefix, pdfApi);
  registry.register(createPdfCommand(pdfBatches));
  registry.register(createMergePdfCommand(pdfBatches));
  registry.register(createCompressPdfCommand(stickerService, defaultPrefix, pdfApi));
  registry.register(createMediaInfoCommand(stickerService, defaultPrefix));
  registry.register(createToImgCommand(stickerService, defaultPrefix));
  registry.register(createToMp3Command(stickerService, defaultPrefix));
  registry.register(createToVnCommand(stickerService, defaultPrefix));
  registry.register(createBackupCommand({ dbPath: env.dbPath, audit }));
  registry.register(createHdCommand(downloader, stickerService, defaultPrefix));
  registry.register(createRemoveBgCommand(downloader, stickerService, defaultPrefix));
  registry.register(
    createSoundStickerCommand(
      stickerService,
      env.enableSoundSticker,
      defaultPrefix,
      soundStickerDrafts,
    ),
  );
  registry.register(
    createSoundStickerCropCommand(
      stickerService,
      env.enableSoundSticker,
      defaultPrefix,
      soundStickerDrafts,
    ),
  );
  registry.register(
    createViewOnceCommand({
      audit,
      primaryOwnerJid,
      defaultPrefix,
      waBrowserProfile: env.waBrowserProfile,
      wasWebRestrictedStub: (chat, stanzaId) => viewOnceCache.wasWebRestrictedStub(chat, stanzaId),
      // Di mode self-bot, hindari request PDO resend aktif agar jejak jaringan tetap 100% pasif & tidak mencurigakan
      ...(isSelfMode
        ? {}
        : { requestViewOnceResend: (params) => connection.requestViewOnceResend(params) }),
    }),
  );

  // 4. AI Assistant & Vision Commands (Gemini Interactions API)
  const speech = groqSpeech(env.groqApiKey);
  registry.register(createTranscribeCommand(stickerService, speech, defaultPrefix));
  registry.register(createImgPromptCommand(stickerService, aiService, defaultPrefix));
  registry.register(createYtSummaryCommand(stickerService, aiService, speech, defaultPrefix));
  registry.register(createAiCommand(aiService, defaultPrefix));
  registry.register(createAiModelCommand(aiService, defaultPrefix));

  // 5. Personal Productivity & Utility Tools (Slice 4)
  registry.register(createRemindCommand(store, defaultPrefix, scheduler.notifyReminder));
  registry.register(createAntreanCommand(router.jobs, defaultPrefix));
  registry.register(createBatalCommand(router.jobs, defaultPrefix));
  registry.register(createCalcCommand(defaultPrefix));
  registry.register(createTranslateCommand(aiService, defaultPrefix));

  // 6. Group Moderation & Utility Commands (Slice 3 — Whitelisted Groups)
  registry.register(createGroupInfoCommand(store, defaultPrefix));
  registry.register(createAntilinkCommand(store, audit, defaultPrefix));
  registry.register(createWelcomeCommand(store, audit, defaultPrefix));
  registry.register(createGoodbyeCommand(store, audit, defaultPrefix));
  registry.register(createMuteCommand(store, audit, defaultPrefix));
  registry.register(createGroupSettingCommand(audit, defaultPrefix));
  registry.register(createHidetagCommand(audit));
  registry.register(createTagallCommand(audit));
  registry.register(createAddMemberCommand(store, audit, defaultPrefix));
  registry.register(createKickCommand(audit, defaultPrefix));
  registry.register(createLinkGrupCommand(audit));
  registry.register(createRevokeLinkCommand(audit));
  registry.register(createPromoteCommand(audit, defaultPrefix));
  registry.register(createDemoteCommand(audit, defaultPrefix));
  registry.register(createDelCommand(audit, defaultPrefix));

  // 6. Help Command (registered last so all commands appear in menu)
  registry.register(
    createHelpCommand(registry, {
      botName: env.botName,
      defaultPrefix,
    }),
  );

  audit.record({
    actorId: "system",
    actorName: env.botName,
    action: "SYSTEM",
    target: "bot.startup",
    status: "ok",
    severity: "info",
    detail: {
      commandsCount: registry.listAll().length,
      accessMode: env.accessMode,
      dmOnly: env.dmOnly,
      aiModel: aiService.getActiveModel(),
    },
  });

  const gold = !isSelfMode && env.gold && primaryOwnerJid
    ? await startGoldBridge({
        socket: env.gold.socket,
        ownerJid: primaryOwnerJid,
        resolveGroup: () => connection.resolveGoldGroup(),
        store,
        connected: () => connection.getConnectionStatus().connected,
        send: (chatId, text) => connection.sender.sendGoldAlert(chatId, text),
      })
    : undefined;

  let shuttingDown = false;
  const shutdown = async (signal: string, exitCode: number = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal, exitCode }, "Menerima sinyal berhenti, menutup koneksi dan menyimpan WAL SQLite...");
    try {
      const commands = connection.stopAccepting();
      audit.stopRetention();
      guard?.stop();
      stopRuntimeMonitor();
      const reminders = scheduler.stop();
      const goldClosed = gold && new Promise<void>((resolve) => gold.close(() => resolve()));
      audit.record({
        actorId: "system",
        actorName: env.botName,
        action: "SYSTEM",
        target: "bot.shutdown",
        status: "ok",
        severity: "info",
        detail: { signal, exitCode },
      });
      const drained = await connection.sender.drain(12_000, Promise.all([commands, reminders, goldClosed]));
      if (!drained) logger.warn("Tenggat shutdown tercapai. Pengiriman tanpa konfirmasi tidak diulang.");
      await connection.stop();
      queueMonitor?.stop();
      history?.close();
      incidents?.close();
      store.checkpointAndClose();
      logger.info({ exitCode, drained }, "Shutdown selesai.");
      process.exit(exitCode);
    } catch (err) {
      logger.error({ err: String(err) }, "Terjadi error saat shutdown");
      process.exit(exitCode || 1);
    }
  };
  triggerShutdown = shutdown;
  guard?.start();
  queueMonitor?.start();

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info(
    {
      botName: env.botName,
      authStorage: env.authStorage,
      dmOnly: env.dmOnly,
      accessMode: env.accessMode,
      prefixes: env.prefixes,
      ownersCount: env.ownerNumbers.length,
      whitelistedGroupsCount: store.listWhitelistedGroups().length,
      commandsCount: registry.listAll().length,
      aiModel: aiService.getActiveModel(),
      jerexdKeysCount: env.jerexdApiKeys.length,
      soundSticker: env.enableSoundSticker,
    },
    "🚀 Memulai bot WhatsApp (AAA Audit + Health + 11-Platform Downloader + Sound Sticker + Gemini 4 AI + Scheduler)...",
  );

  if (!isSelfMode || registry.get("remind")) {
    scheduler.start();
  }
  await connection.start();
}

main().catch((err: unknown) => {
  const message = safeLogText(err instanceof Error ? err.stack ?? err.message : String(err));
  process.stderr.write(`[FATAL] Gagal menjalankan bot:\n${message}\n`);
  process.exit(1);
});
