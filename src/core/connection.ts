import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeWASocket,
  type BaileysEventMap,
  type CacheStore,
  type GroupMetadata,
  type WASocket,
} from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";
import type { Logger } from "pino";
import * as QRCodeNamespace from "qrcode";
import type { AppEnv } from "../config/env.js";
import type { AuditService } from "../services/audit/audit-service.js";
import type { BotDatabase } from "../services/db/store.js";
import type { ViewOnceCache } from "../services/media/view-once.js";
import { isLidJid, isPnJid, normalizeUserJid, toPnJid } from "../utils/jid.js";
import type { AuthProvider, LoadedAuthState } from "./auth/auth-provider.js";
import type { IntakeFilter } from "./intake.js";
import { normalizeInboundMessage } from "./normalizer.js";
import type { CommandRouter } from "./router.js";
import type { Sender } from "./sender.js";
import type { RawInboundMessage } from "./types.js";

const qrToString: typeof QRCodeNamespace.toString =
  (QRCodeNamespace as unknown as { default?: typeof QRCodeNamespace }).default?.toString ??
  QRCodeNamespace.toString;

interface LidMappingRepositoryLike {
  getPNForLID?: (lid: string) => Promise<string | null | undefined> | string | null | undefined;
  getLIDsForPNs?: (pns: string[]) => Promise<unknown> | unknown;
}

function getLidMappingStore(sock: WASocket | null): LidMappingRepositoryLike | undefined {
  if (!sock) return undefined;
  return (sock as unknown as { signalRepository?: { lidMapping?: LidMappingRepositoryLike } })
    .signalRepository?.lidMapping;
}

function createLruCacheStore(max: number, ttlMs: number): CacheStore {
  const cache = new LRUCache<string, { value: unknown }>({ max, ttl: ttlMs });
  return {
    get<T>(key: string): T | undefined {
      const hit = cache.get(key);
      return hit ? (hit.value as T) : undefined;
    },
    set<T>(key: string, value: T): void {
      cache.set(key, { value });
    },
    del(key: string): void {
      cache.delete(key);
    },
    flushAll(): void {
      cache.clear();
    },
  };
}

function extractDisconnectStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const errRecord = error as Record<string, unknown>;
  const output = errRecord.output;
  if (typeof output === "object" && output !== null) {
    const code = (output as Record<string, unknown>).statusCode;
    if (typeof code === "number") return code;
  }
  if (typeof errRecord.statusCode === "number") {
    return errRecord.statusCode;
  }
  return undefined;
}

export interface ConnectionManagerDeps {
  readonly env: AppEnv;
  readonly authProvider: AuthProvider;
  readonly store: BotDatabase;
  readonly intake: IntakeFilter;
  readonly router: CommandRouter;
  readonly logger: Logger;
  readonly audit?: AuditService;
  readonly viewOnceCache?: ViewOnceCache;
}

export class ConnectionManager {
  private activeSocket: WASocket | null = null;
  private loadedAuth: LoadedAuthState | null = null;
  private socketDisposers: Array<() => void> = [];
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectInFlight = false;
  private retryAttempt = 0;
  private totalReconnects = 0;
  private isConnected = false;
  private socketGeneration = 0;
  private stopping = false;

  private readonly ownerLids = new Set<string>();
  private readonly msgRetryCounterCache = createLruCacheStore(2_000, 1000 * 60 * 15);
  private readonly groupMetadataCache = new LRUCache<string, GroupMetadata>({
    max: 300,
    ttl: 1000 * 60 * 5,
  });

  public readonly sender: Sender;

  constructor(
    private readonly deps: ConnectionManagerDeps,
    createSender: (getSocket: () => WASocket | null) => Sender,
  ) {
    this.sender = createSender(() => this.activeSocket);
    this.seedKnownOwnerLidsFromStore();
  }

  private seedKnownOwnerLidsFromStore(): void {
    for (const digits of this.deps.env.ownerNumbers) {
      const pnJid = toPnJid(digits);
      if (!pnJid) continue;
      const lid = this.deps.store.getLidForPn(pnJid);
      if (lid) {
        this.ownerLids.add(lid);
      }
    }
  }

  public getActiveSocket(): WASocket | null {
    return this.activeSocket;
  }

  public getConnectionStatus(): {
    readonly connected: boolean;
    readonly botUserJid: string | null;
    readonly reconnectCount: number;
  } {
    return {
      connected: this.isConnected,
      botUserJid: this.activeSocket?.user?.id ?? null,
      reconnectCount: this.totalReconnects,
    };
  }

  public async resolveLidForPn(pnJid: string): Promise<string | null> {
    const normalizedPn = toPnJid(pnJid);
    if (!normalizedPn) return null;

    const cached = this.deps.store.getLidForPn(normalizedPn);
    if (cached) return cached;

    const lidStore = getLidMappingStore(this.activeSocket);
    if (!lidStore?.getLIDsForPNs) return null;

    try {
      const result = await Promise.resolve(lidStore.getLIDsForPNs([normalizedPn]));
      this.ingestLidMappings(result);
      return this.deps.store.getLidForPn(normalizedPn);
    } catch (err) {
      this.deps.logger.debug({ pnJid: normalizedPn, err: String(err) }, "Gagal resolve LID untuk PN");
      return null;
    }
  }

  private async tryHydrateSenderLid(rawMsg: RawInboundMessage): Promise<void> {
    const key = rawMsg.key;
    const candidates = [key?.remoteJid, key?.remoteJidAlt, key?.participant, key?.participantAlt];
    for (const raw of candidates) {
      const normalized = normalizeUserJid(raw);
      if (!normalized || !isLidJid(normalized)) continue;
      if (this.deps.store.getPnForLid(normalized)) continue;

      const lidStore = getLidMappingStore(this.activeSocket);
      if (!lidStore?.getPNForLID) continue;

      try {
        const resolvedPn = await Promise.resolve(lidStore.getPNForLID(normalized));
        const cleanPn = resolvedPn ? toPnJid(resolvedPn) : null;
        if (cleanPn) {
          this.deps.store.upsertJidMapping(normalized, cleanPn);
          this.seedKnownOwnerLidsFromStore();
        }
      } catch {
        // Ignore live lookup errors; store fallback will still run
      }
    }
  }

  private ingestLidMappings(payload: unknown): void {
    if (!payload) return;

    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;

      // Shape 1: { lid, pn } or { lidJid, pnJid } or { id, phoneNumber }
      const rawLid =
        (typeof rec.lid === "string" && rec.lid) ||
        (typeof rec.lidJid === "string" && rec.lidJid) ||
        (typeof rec.id === "string" && rec.id.endsWith("@lid") ? rec.id : "");
      const rawPn =
        (typeof rec.pn === "string" && rec.pn) ||
        (typeof rec.pnJid === "string" && rec.pnJid) ||
        (typeof rec.phoneNumber === "string" && rec.phoneNumber) ||
        "";

      if (rawLid && rawPn) {
        const cleanLid = normalizeUserJid(rawLid);
        const cleanPn = toPnJid(rawPn);
        if (cleanLid && isLidJid(cleanLid) && cleanPn && isPnJid(cleanPn)) {
          this.deps.store.upsertJidMapping(cleanLid, cleanPn);
        }
        continue;
      }

      // Shape 2: Record<pn, lid> or Record<lid, pn>
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v !== "string") continue;
        const nk = normalizeUserJid(k) ?? toPnJid(k);
        const nv = normalizeUserJid(v) ?? toPnJid(v);
        if (isLidJid(nk) && isPnJid(nv)) {
          this.deps.store.upsertJidMapping(nk, nv);
        } else if (isPnJid(nk) && isLidJid(nv)) {
          this.deps.store.upsertJidMapping(nv, nk);
        }
      }
    }

    this.seedKnownOwnerLidsFromStore();
  }

  private async warmupOwnerAndWhitelistLids(): Promise<void> {
    const lidStore = getLidMappingStore(this.activeSocket);
    if (!lidStore?.getLIDsForPNs) return;

    const pns = new Set<string>();
    for (const digits of this.deps.env.ownerNumbers) {
      const pn = toPnJid(digits);
      if (pn) pns.add(pn);
    }
    for (const row of this.deps.store.listWhitelistedUsers()) {
      if (!row.lid) {
        pns.add(row.pn);
      }
    }

    if (pns.size === 0) return;

    try {
      const resolved = await Promise.resolve(lidStore.getLIDsForPNs([...pns]));
      this.ingestLidMappings(resolved);
    } catch (err) {
      this.deps.logger.debug({ err: String(err) }, "Skip warmup getLIDsForPNs saat koneksi terbuka");
    }
  }

  public async start(): Promise<void> {
    this.stopping = false;
    await this.connectSocket();
  }

  private detachActiveListeners(): void {
    const disposers = this.socketDisposers.splice(0);
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore listener cleanup errors
      }
    }
  }

  private async connectSocket(): Promise<void> {
    if (this.stopping || this.reconnectInFlight) return;
    this.reconnectInFlight = true;

    try {
      this.detachActiveListeners();

      if (!this.loadedAuth) {
        this.loadedAuth = await this.deps.authProvider.load();
      }
      const auth = this.loadedAuth;
      const generation = ++this.socketGeneration;

      let waVersion: [number, number, number] | undefined;
      try {
        const latest = await fetchLatestBaileysVersion();
        waVersion = latest.version;
      } catch (err) {
        this.deps.logger.warn(
          { err: String(err) },
          "Gagal cek versi terbaru WA Web, memakai versi bawaan Baileys.",
        );
      }

      const baileysLogger = this.deps.logger.child({ module: "baileys" }, { level: "warn" });

      const sock = makeWASocket({
        ...(waVersion ? { version: waVersion } : {}),
        logger: baileysLogger,
        auth: auth.state,
        browser: Browsers.ubuntu("Chrome"),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        msgRetryCounterCache: this.msgRetryCounterCache,
        cachedGroupMetadata: async (jid) => this.groupMetadataCache.get(jid),
        getMessage: async (key) => this.sender.getCachedSentMessage(key.id),
        shouldSyncHistoryMessage: (msg) => {
          const syncType = Number(msg.syncType ?? -1);
          // 0 = INITIAL_BOOTSTRAP, 4 = PUSH_NAME -> hanya untuk ekstraksi LID mapping awal
          return syncType === 0 || syncType === 4;
        },
      });

      this.activeSocket = sock;
      let pairingRequestedForSocket = false;

      const onCredsUpdate = () => {
        void auth.saveCreds().catch((err: unknown) => {
          this.deps.logger.error({ err: String(err) }, "Gagal menyimpan kredensial sesi Baileys");
        });
      };
      sock.ev.on("creds.update", onCredsUpdate);
      this.socketDisposers.push(() => sock.ev.off("creds.update", onCredsUpdate));

      const rawEmitter = sock.ev as unknown as {
        on(event: string, listener: (arg: unknown) => void): void;
        off(event: string, listener: (arg: unknown) => void): void;
      };
      const onLidMappingUpdate = (payload: unknown) => {
        this.ingestLidMappings(payload);
      };
      rawEmitter.on("lid-mapping.update", onLidMappingUpdate);
      this.socketDisposers.push(() => rawEmitter.off("lid-mapping.update", onLidMappingUpdate));

      const onHistorySet = (historyPayload: unknown) => {
        if (typeof historyPayload === "object" && historyPayload !== null) {
          const rec = historyPayload as Record<string, unknown>;
          if (rec.lidPnMappings) {
            this.ingestLidMappings(rec.lidPnMappings);
          }
          if (rec.phoneNumberToLidMappings) {
            this.ingestLidMappings(rec.phoneNumberToLidMappings);
          }
        }
      };
      rawEmitter.on("messaging-history.set", onHistorySet);
      this.socketDisposers.push(() => rawEmitter.off("messaging-history.set", onHistorySet));

      const onGroupsUpdate = (updates: BaileysEventMap["groups.update"]): void => {
        for (const u of updates) {
          if (u.id) this.groupMetadataCache.delete(u.id);
        }
      };
      sock.ev.on("groups.update", onGroupsUpdate);
      this.socketDisposers.push(() => sock.ev.off("groups.update", onGroupsUpdate));

      const onGroupParticipantsUpdate = (
        event: BaileysEventMap["group-participants.update"],
      ): void => {
        this.groupMetadataCache.delete(event.id);
      };
      sock.ev.on("group-participants.update", onGroupParticipantsUpdate);
      this.socketDisposers.push(() =>
        sock.ev.off("group-participants.update", onGroupParticipantsUpdate),
      );

      const onConnectionUpdate = (update: BaileysEventMap["connection.update"]): void => {
        void (async () => {
          if (generation !== this.socketGeneration || this.stopping) return;

          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            if (this.deps.env.pairingNumber && !auth.state.creds.registered) {
              if (!pairingRequestedForSocket) {
                pairingRequestedForSocket = true;
                try {
                  const code = await sock.requestPairingCode(this.deps.env.pairingNumber);
                  const formatted = code.match(/.{1,4}/g)?.join("-") ?? code;
                  this.deps.logger.info(
                    { pairingNumber: this.deps.env.pairingNumber, pairingCode: formatted },
                    `🔑 Kode Pairing WhatsApp Anda: ${formatted}`,
                  );
                } catch (err) {
                  this.deps.logger.error({ err: String(err) }, "Gagal meminta Pairing Code");
                }
              }
            } else if (!this.deps.env.pairingNumber) {
              try {
                const terminalQr = await qrToString(qr, { type: "terminal", small: true });
                process.stdout.write(
                  `\n📱 Scan QR WhatsApp berikut (gunakan nomor cadangan khusus bot):\n${terminalQr}\n`,
                );
              } catch (err) {
                this.deps.logger.error({ err: String(err) }, "Gagal merender QR ke terminal");
              }
            }
          }

          if (connection === "open") {
            this.isConnected = true;
            this.retryAttempt = 0;
            const meJid = sock.user?.id ?? "unknown";
            const meLid = (sock.user as { lid?: string } | undefined)?.lid ?? null;
            if (meLid && meJid !== "unknown") {
              this.deps.store.upsertJidMapping(meLid, meJid);
            }

            this.deps.logger.info(
              {
                botUser: meJid,
                dmOnly: this.deps.env.dmOnly,
                accessMode: this.deps.env.accessMode,
              },
              "✅ Terhubung ke WhatsApp! Bot siap menerima pesan personal (DM).",
            );

            this.deps.audit?.record({
              actorId: "system",
              actorName: "ConnectionManager",
              action: "SYSTEM",
              target: "wa.connection.open",
              status: "ok",
              severity: "info",
              detail: { botUser: meJid, reconnects: this.totalReconnects },
            });

            void this.warmupOwnerAndWhitelistLids();
          }

          if (connection === "close") {
            this.isConnected = false;
            const statusCode = extractDisconnectStatusCode(lastDisconnect?.error);

            if (statusCode === DisconnectReason.loggedOut) {
              this.deps.audit?.record({
                actorId: "system",
                actorName: "ConnectionManager",
                action: "SYSTEM",
                target: "wa.connection.logged_out",
                status: "blocked",
                severity: "alert",
                detail: { statusCode: 401 },
              });
              this.deps.logger.fatal(
                { statusCode },
                "Sesi WhatsApp logout (401). Hapus isi folder AUTH_DIR jika ingin scan ulang.",
              );
              return;
            }

            if (statusCode === DisconnectReason.connectionReplaced) {
              this.deps.audit?.record({
                actorId: "system",
                actorName: "ConnectionManager",
                action: "SYSTEM",
                target: "wa.connection.replaced",
                status: "blocked",
                severity: "alert",
                detail: { statusCode: 440 },
              });
              this.deps.logger.fatal(
                { statusCode },
                "Koneksi digantikan oleh sesi lain (440). Menghentikan reconnect otomatis demi mencegah loop.",
              );
              return;
            }

            if (statusCode === DisconnectReason.restartRequired) {
              this.deps.logger.info("WhatsApp meminta restart koneksi (515), menyambung ulang...");
              this.scheduleReconnect(250);
              return;
            }

            this.retryAttempt += 1;
            const delayMs = Math.min(3_000 * 2 ** (this.retryAttempt - 1), 60_000);
            this.deps.logger.warn(
              { statusCode, attempt: this.retryAttempt, delayMs },
              "Koneksi WhatsApp terputus, menjadwalkan reconnect...",
            );
            this.scheduleReconnect(delayMs);
          }
        })().catch((err: unknown) => {
          this.deps.logger.error({ err: String(err) }, "Error pada handler connection.update");
        });
      };
      sock.ev.on("connection.update", onConnectionUpdate);
      this.socketDisposers.push(() => sock.ev.off("connection.update", onConnectionUpdate));

      const onMessagesUpsert = (upsert: BaileysEventMap["messages.upsert"]): void => {
        void (async () => {
          if (generation !== this.socketGeneration || this.stopping) return;
          if (upsert.type !== "notify") return;

          for (const rawItem of upsert.messages) {
            const rawMsg = rawItem as unknown as RawInboundMessage;
            const decision = this.deps.intake.accept({
              upsertType: upsert.type,
              msg: rawMsg,
            });
            if (!decision.ok) {
              this.deps.logger.debug(
                { reason: decision.reason, remoteJid: rawMsg.key?.remoteJid, msgId: rawMsg.key?.id },
                "Pesan masuk dilewati oleh IntakeFilter",
              );
              continue;
            }

            this.deps.viewOnceCache?.remember(rawMsg.key?.id, rawMsg.message);
            await this.tryHydrateSenderLid(rawMsg);

            const ctx = normalizeInboundMessage({
              msg: rawMsg,
              ownerNumbers: this.deps.env.ownerNumbers,
              ownerLids: this.ownerLids,
              store: this.deps.store,
              viewOnceCache: this.deps.viewOnceCache,
              responder: this.sender,
            });

            if (!ctx) continue;

            await this.deps.router.dispatch(ctx);
          }
        })().catch((err: unknown) => {
          this.deps.logger.error({ err: String(err) }, "Error pada handler messages.upsert");
        });
      };
      sock.ev.on("messages.upsert", onMessagesUpsert);
      this.socketDisposers.push(() => sock.ev.off("messages.upsert", onMessagesUpsert));
    } finally {
      this.reconnectInFlight = false;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopping) return;
    this.totalReconnects += 1;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSocket().catch((err: unknown) => {
        this.deps.logger.error({ err: String(err) }, "Gagal melakukan reconnect WhatsApp");
        this.retryAttempt += 1;
        this.scheduleReconnect(Math.min(3_000 * 2 ** (this.retryAttempt - 1), 60_000));
      });
    }, delayMs);
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.socketGeneration += 1;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    this.detachActiveListeners();

    const sock = this.activeSocket;
    this.activeSocket = null;
    if (sock) {
      try {
        sock.end(undefined);
      } catch {
        // Ignore close error on shutdown
      }
    }

    if (this.loadedAuth) {
      await this.loadedAuth.close().catch(() => {});
      this.loadedAuth = null;
    }
  }
}
