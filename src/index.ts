import fs from "node:fs";
import path from "node:path";
import { createDlCommand } from "./commands/downloader/dl.js";
import { createIgCommand } from "./commands/downloader/ig.js";
import { createMystatsCommand } from "./commands/downloader/mystats.js";
import { createRedditCommand } from "./commands/downloader/reddit.js";
import { createXCommand } from "./commands/downloader/x.js";
import { createYtCommand } from "./commands/downloader/yt.js";
import { createYtaCommand } from "./commands/downloader/yta.js";
import { createHelpCommand } from "./commands/general/help.js";
import { createInfoCommand } from "./commands/general/info.js";
import { pingCommand } from "./commands/general/ping.js";
import { createWhitelistCommand } from "./commands/owner/whitelist.js";
import { parseEnv } from "./config/env.js";
import { MultiFileAuthProvider } from "./core/auth/multifile-auth-provider.js";
import { ConnectionManager } from "./core/connection.js";
import { IntakeFilter } from "./core/intake.js";
import { CommandRegistry } from "./core/registry.js";
import { CommandRouter } from "./core/router.js";
import { Sender } from "./core/sender.js";
import { BotDatabase } from "./services/db/store.js";
import { DownloaderService } from "./services/downloader/downloader-service.js";
import { createLogger } from "./utils/logger.js";

function resetTempDir(baseDir: string): void {
  const tmpDir = path.resolve(baseDir, "tmp");
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(tmpDir, { recursive: true });
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const env = parseEnv();
  const logger = createLogger(env.logLevel);

  const dataRoot = path.dirname(path.resolve(env.dbPath));
  resetTempDir(dataRoot);
  fs.mkdirSync(path.resolve(env.cookiesDir), { recursive: true });

  const store = new BotDatabase(env.dbPath, logger);
  const intake = new IntakeFilter({
    dmOnly: env.dmOnly,
    botStartedAtMs: startedAtMs,
  });

  const registry = new CommandRegistry();
  const router = new CommandRouter({
    prefixes: env.prefixes,
    accessMode: env.accessMode,
    registry,
    store,
    logger,
  });

  const authProvider = new MultiFileAuthProvider(env.authDir, logger);
  const connection = new ConnectionManager(
    {
      env,
      authProvider,
      store,
      intake,
      router,
      logger,
    },
    (getSocket) => new Sender(getSocket, intake, logger),
  );

  const downloader = new DownloaderService(env, store, logger);
  const defaultPrefix = env.prefixes[0] ?? ".";

  // General & Owner Commands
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
      getConnectionStatus: () => connection.getConnectionStatus(),
    }),
  );
  registry.register(
    createWhitelistCommand(store, (pnJid) => connection.resolveLidForPn(pnJid)),
  );

  // Multi-Platform Downloader Commands (ported & hardened from muhayara_kai_bot)
  registry.register(createDlCommand(downloader));
  registry.register(createIgCommand(downloader));
  registry.register(createYtCommand(downloader, defaultPrefix));
  registry.register(createYtaCommand(downloader));
  registry.register(createXCommand(downloader));
  registry.register(createRedditCommand(downloader));
  registry.register(createMystatsCommand(store));

  // Help Command (registered last so all commands appear in menu)
  registry.register(
    createHelpCommand(registry, {
      botName: env.botName,
      defaultPrefix,
    }),
  );

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info({ signal }, "Menerima sinyal berhenti, menutup koneksi dan menyimpan WAL SQLite...");
    try {
      await connection.sender.drain(8_000);
      await connection.stop();
      store.checkpointAndClose();
      logger.info("Shutdown bersih selesai.");
      process.exit(0);
    } catch (err) {
      logger.error({ err: String(err) }, "Terjadi error saat shutdown");
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  logger.info(
    {
      botName: env.botName,
      dmOnly: env.dmOnly,
      accessMode: env.accessMode,
      prefixes: env.prefixes,
      ownersCount: env.ownerNumbers.length,
      commandsCount: registry.listAll().length,
    },
    "🚀 Memulai bot WhatsApp (Personal Chat + Multi-Platform Downloader)...",
  );

  await connection.start();
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[FATAL] Gagal menjalankan bot:\n${message}\n`);
  process.exit(1);
});
