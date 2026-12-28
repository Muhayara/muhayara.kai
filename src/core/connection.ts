import { z } from "zod";
import { InFlight } from "../services/in-flight.js";
import { accessRevoked, groupAccess, requireAccess } from "../services/group-access.js";
import fs from "node:fs";
import path from "node:path";
import {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeWASocket,
  USyncQuery,
  USyncUser,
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
import {
  CONTACT_NAME_PRIORITY,
  PROFILE_NAME_PRIORITY,
  USERNAME_PRIORITY,
  type BotDatabase,
} from "../services/db/store.js";
import { extractViewOnceMedia, type ViewOnceCache, type ViewOnceMediaDescriptor } from "../services/media/view-once.js";
import {
  isGroupJid,
  isIgnoredChatJid,
  isLidJid,
  isPnJid,
  jidToDigits,
  normalizeUserJid,
  toPnJid,
} from "../utils/jid.js";
import type { AuthProvider, LoadedAuthState } from "./auth/auth-provider.js";
import { hasEstablishedWaSession } from "./auth/multifile-auth-provider.js";
import { maskPairingNumber, showPairingCode } from "./auth/pairing-code.js";
import {
  formatWelcomeMessage,
  runPassiveGroupHooks,
} from "./hooks/passive-group-hooks.js";
import type { IntakeFilter } from "./intake.js";
import {
  extractMediaFromMessage,
  extractTextFromMessage,
  normalizeInboundMessage,
  unwrapMessageObject,
} from "./normalizer.js";
import type { CommandRouter } from "./router.js";
import type { Sender } from "./sender.js";
import type {
  GroupContextOperations,
  GroupMetadataSnapshot,
  GroupParticipantSummary,
  GroupSettingAction,
  InboundMediaDescriptor,
  QuotedContext,
  RawInboundMessage,
  ResolvedGroupTarget,
} from "./types.js";

const participantResponse = z.tuple([z.object({
  jid: z.string().regex(/^\d+(?::\d+)?@(?:lid|s\.whatsapp\.net|c\.us)$/),
  status: z.string().regex(/^(200|[45]\d{2})$/),
})]);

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

export interface ParticipatingGroupSummary {
  readonly jid: string;
  readonly subject: string;
  readonly participantsCount: number;
}

export const EXIT_CODE_LOGGED_OUT = 42;

export interface ConnectionManagerDeps {
  readonly monitoring?: (connected: boolean) => object;
  readonly env: AppEnv;
  readonly authProvider: AuthProvider;
  readonly store: BotDatabase;
  readonly intake: IntakeFilter;
  readonly router: CommandRouter;
  readonly logger: Logger;
  readonly audit?: AuditService;
  readonly viewOnceCache?: ViewOnceCache;
  readonly onFatalLoggedOut?: () => void;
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
  private readonly inbound = new InFlight();
  private stopping = false;
  private disconnectedSinceMs: number | null = null;
  private botSelfName: string | null = null;
  private contactsSyncAttemptedThisRun = false;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private readonly healthFilePath: string;

  private readonly ownerLids = new Set<string>();
  private readonly msgRetryCounterCache = createLruCacheStore(2_000, 1000 * 60 * 15);
  private readonly usernameLookupCache = new LRUCache<string, string>({
    max: 500,
    ttl: 1000 * 60 * 15,
  });
  private readonly recentSoundStickers = new LRUCache<string, InboundMediaDescriptor>({
    max: 500,
    ttl: 1000 * 60 * 30,
  });
  private readonly groupMetadataCache = new LRUCache<string, GroupMetadata>({
    max: 300,
    ttl: 1000 * 60 * 5,
  });
  private participatingGroupsCache: {
    readonly expiresAtMs: number;
    readonly groups: readonly ParticipatingGroupSummary[];
  } | null = null;

  public readonly sender: Sender;

  constructor(
    private readonly deps: ConnectionManagerDeps,
    createSender: (getSocket: () => WASocket | null) => Sender,
  ) {
    this.sender = createSender(() => this.activeSocket);
    this.healthFilePath = path.join(path.dirname(path.resolve(deps.env.dbPath)), "wa-health.json");
    this.seedKnownOwnerLidsFromStore();
  }

  private writeHealthStatus(state: string, statusCode: number | null = null): void {
    try {
      const dir = path.dirname(this.healthFilePath);
      fs.mkdirSync(dir, { recursive: true });
      let monitoring;
      try { monitoring = this.deps.monitoring?.(this.isConnected); } catch { /* Heartbeat remains independent. */ }
      const payload = JSON.stringify({
        monitoring,
        connected: this.isConnected,
        state,
        statusCode,
        disconnectedSinceMs: this.isConnected ? null : this.disconnectedSinceMs,
        updatedAtMs: Date.now(),
      });
      const tmpPath = `${this.healthFilePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, "utf8");
      fs.renameSync(tmpPath, this.healthFilePath);
    } catch {
      // Best-effort health status file
    }
  }

  private startHealthHeartbeatTimer(): void {
    if (this.healthTimer) return;
    this.healthTimer = setInterval(() => {
      if (!this.stopping) {
        this.writeHealthStatus(this.isConnected ? "open" : "reconnecting", null);
      }
    }, 60_000);
    this.healthTimer.unref();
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

  public isOwnerPeer(jid: string): boolean {
    const self = this.getBotSelfIdentifiers();
    return jid === self.pn || jid === self.lid || this.ownerLids.has(jid) ||
      (isPnJid(jid) && this.deps.env.ownerNumbers.includes(jidToDigits(jid)));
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

  public async listParticipatingGroups(
    forceRefresh: boolean = false,
  ): Promise<readonly ParticipatingGroupSummary[]> {
    const now = Date.now();
    if (!forceRefresh && this.participatingGroupsCache && now < this.participatingGroupsCache.expiresAtMs) {
      return this.participatingGroupsCache.groups;
    }

    const sock = this.activeSocket;
    if (!sock) {
      throw new Error("Koneksi WhatsApp sedang tidak aktif.");
    }

    const allMap = await sock.groupFetchAllParticipating();
    const groups: ParticipatingGroupSummary[] = [];

    for (const meta of Object.values(allMap)) {
      if (!meta?.id || !isGroupJid(meta.id)) continue;
      this.groupMetadataCache.set(meta.id, meta);
      const subject = (meta.subject ?? "").trim() || meta.id;
      this.deps.store.updateWhitelistedGroupName(meta.id, subject);
      groups.push({
        jid: meta.id,
        subject,
        participantsCount: Array.isArray(meta.participants) ? meta.participants.length : 0,
      });
    }

    groups.sort((a, b) => a.subject.localeCompare(b.subject, "id"));
    this.participatingGroupsCache = {
      expiresAtMs: now + 60_000,
      groups,
    };
    return groups;
  }

  public async getGroupSummary(groupJid: string): Promise<ParticipatingGroupSummary | null> {
    if (!isGroupJid(groupJid)) return null;
    const cached = this.groupMetadataCache.get(groupJid);
    if (cached) {
      return {
        jid: cached.id,
        subject: (cached.subject ?? "").trim() || cached.id,
        participantsCount: Array.isArray(cached.participants) ? cached.participants.length : 0,
      };
    }

    const sock = this.activeSocket;
    if (!sock) return null;

    try {
      const meta = await sock.groupMetadata(groupJid);
      this.cacheAndIngestGroupMetadata(meta);
      const subject = (meta.subject ?? "").trim() || groupJid;
      return {
        jid: meta.id,
        subject,
        participantsCount: Array.isArray(meta.participants) ? meta.participants.length : 0,
      };
    } catch {
      return null;
    }
  }

  public async resolveGoldGroup(): Promise<string | null> {
    const gold = this.deps.env.gold;
    const sock = this.activeSocket;
    if (!gold || !this.isConnected || !sock) return null;

    await Promise.all([this.getGroupSummary(gold.groupJid), this.getGroupSummary(gold.communityJid)]);
    if (!this.isConnected || this.activeSocket !== sock) return null;
    const group = this.groupMetadataCache.get(gold.groupJid);
    const parent = this.groupMetadataCache.get(gold.communityJid);
    if (!group || group.isCommunity || group.isCommunityAnnounce || !parent?.isCommunity ||
        group.linkedParent !== parent.id || group.subject?.trim() !== "Info AI" ||
        parent.subject?.trim() !== "Muhayara Corp") return null;
    return group.id;
  }

  // Populate Baileys' own device cache only for the validated referral group.
  // Never make a new alert wait for warmup or skip relay's normal session checks.
  public async warmGoldGroup(): Promise<void> {
    const sock = this.activeSocket;
    const target = await this.resolveGoldGroup();
    if (!sock || !target || sock !== this.activeSocket || !this.isConnected) return;
    const participants = this.groupMetadataCache.get(target)?.participants;
    if (!participants?.length) return;
    try {
      await sock.getUSyncDevices(participants.map(p => p.id), true, false);
    } catch {
      this.deps.logger.debug("Cache perangkat Gold belum siap, pengiriman memakai jalur biasa.");
    }
  }

  private startGoldWarmup(sock: WASocket): void {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const active = () => this.activeSocket === sock && this.isConnected && !this.stopping;
    const refresh = async (): Promise<void> => {
      if (!active()) return;
      await this.warmGoldGroup().catch(() => {
        this.deps.logger.debug("Metadata grup Gold akan diperiksa saat pengiriman.");
      });
      // Both group metadata and the Baileys device cache expire after five minutes.
      if (active()) timer = setTimeout(refresh, 301_000).unref();
    };
    this.socketDisposers.push(() => clearTimeout(timer));
    void refresh();
  }

  private cacheAndIngestGroupMetadata(meta: GroupMetadata): void {
    if (!meta?.id || !isGroupJid(meta.id)) return;
    this.groupMetadataCache.set(meta.id, meta);
    const subject = (meta.subject ?? "").trim();
    if (subject) {
      this.deps.store.updateWhitelistedGroupName(meta.id, subject);
    }

    if (Array.isArray(meta.participants)) {
      for (const p of meta.participants) {
        const rawId = normalizeUserJid(p.id);
        const rawLid = normalizeUserJid(p.lid) ?? (isLidJid(rawId) ? rawId : null);
        const rawPn =
          (p.phoneNumber ? toPnJid(p.phoneNumber) : null) ?? (isPnJid(rawId) ? rawId : null);
        if (rawLid && rawPn) {
          this.deps.store.upsertJidMapping(rawLid, rawPn);
        }
      }
      this.seedKnownOwnerLidsFromStore();
    }
  }

  public async getGroupMetadataSnapshot(
    groupJid: string,
    forceRefresh: boolean = false,
  ): Promise<GroupMetadataSnapshot | null> {
    if (!isGroupJid(groupJid)) return null;

    let meta = !forceRefresh ? this.groupMetadataCache.get(groupJid) : undefined;
    if (!meta) {
      const sock = this.activeSocket;
      if (!sock) return null;
      try {
        meta = await sock.groupMetadata(groupJid);
        this.cacheAndIngestGroupMetadata(meta);
      } catch (err) {
        this.deps.logger.debug(
          { groupJid, err: String(err) },
          "Gagal mengambil metadata grup dari WhatsApp",
        );
        return null;
      }
    }

    const participants: GroupParticipantSummary[] = (meta.participants ?? []).map((p) => {
      const normId = normalizeUserJid(p.id) ?? p.id;
      const lid =
        normalizeUserJid(p.lid) ??
        (isLidJid(normId) ? normId : normId ? this.deps.store.getLidForPn(normId) : null);
      const pn =
        (p.phoneNumber ? toPnJid(p.phoneNumber) : null) ??
        (isPnJid(normId) ? normId : lid ? this.deps.store.getPnForLid(lid) : null);
      const isSuperAdmin = p.admin === "superadmin" || Boolean(p.isSuperAdmin);
      const isAdmin = isSuperAdmin || p.admin === "admin" || Boolean(p.isAdmin);
      return {
        id: normId,
        pn,
        lid,
        isAdmin,
        isSuperAdmin,
      };
    });

    return {
      jid: meta.id,
      subject: (meta.subject ?? "").trim() || meta.id,
      description: (meta.desc ?? "").trim(),
      isAnnounce: Boolean(meta.announce),
      isLocked: Boolean(meta.restrict),
      participants,
    };
  }

  private findParticipantInSnapshot(
    snapshot: GroupMetadataSnapshot,
    identifiers: {
      readonly pn?: string | null;
      readonly lid?: string | null;
      readonly rawJidOrDigits?: string | null;
    },
  ): GroupParticipantSummary | null {
    const candidatePn = identifiers.pn ? toPnJid(identifiers.pn) : null;
    const candidateLid = identifiers.lid ? normalizeUserJid(identifiers.lid) : null;
    const rawClean = (identifiers.rawJidOrDigits ?? "").trim().replace(/^@+/, "");
    const rawNorm = normalizeUserJid(rawClean);
    const rawDigits = jidToDigits(rawClean);

    const targetPns = new Set<string>();
    const targetLids = new Set<string>();
    const targetDigits = new Set<string>();

    if (candidatePn) {
      targetPns.add(candidatePn);
      targetDigits.add(jidToDigits(candidatePn));
      const mappedLid = this.deps.store.getLidForPn(candidatePn);
      if (mappedLid) targetLids.add(mappedLid);
    }
    if (candidateLid && isLidJid(candidateLid)) {
      targetLids.add(candidateLid);
      targetDigits.add(jidToDigits(candidateLid));
      const mappedPn = this.deps.store.getPnForLid(candidateLid);
      if (mappedPn) {
        targetPns.add(mappedPn);
        targetDigits.add(jidToDigits(mappedPn));
      }
    }
    if (rawNorm) {
      if (isLidJid(rawNorm)) {
        targetLids.add(rawNorm);
        const mappedPn = this.deps.store.getPnForLid(rawNorm);
        if (mappedPn) targetPns.add(mappedPn);
      } else if (isPnJid(rawNorm)) {
        targetPns.add(rawNorm);
        const mappedLid = this.deps.store.getLidForPn(rawNorm);
        if (mappedLid) targetLids.add(mappedLid);
      }
    }
    if (rawDigits.length >= 6) {
      targetDigits.add(rawDigits);
      const asPn = toPnJid(rawDigits);
      if (asPn) {
        targetPns.add(asPn);
        const mappedLid = this.deps.store.getLidForPn(asPn);
        if (mappedLid) targetLids.add(mappedLid);
      }
    }

    for (const p of snapshot.participants) {
      if (p.pn && targetPns.has(p.pn)) return p;
      if (p.lid && targetLids.has(p.lid)) return p;
      if (targetPns.has(p.id) || targetLids.has(p.id)) return p;

      const pIdDigits = jidToDigits(p.id);
      const pPnDigits = p.pn ? jidToDigits(p.pn) : "";
      const pLidDigits = p.lid ? jidToDigits(p.lid) : "";
      if (
        (pIdDigits && targetDigits.has(pIdDigits)) ||
        (pPnDigits && targetDigits.has(pPnDigits)) ||
        (pLidDigits && targetDigits.has(pLidDigits))
      ) {
        return p;
      }
    }

    return null;
  }

  private getBotSelfIdentifiers(): { readonly pn: string | null; readonly lid: string | null } {
    const sock = this.activeSocket;
    const rawPn = normalizeUserJid(sock?.user?.id);
    const pn = isPnJid(rawPn) ? rawPn : null;
    const rawLid = normalizeUserJid((sock?.user as { lid?: string } | undefined)?.lid);
    const lid = isLidJid(rawLid) ? rawLid : pn ? this.deps.store.getLidForPn(pn) : null;
    return { pn, lid };
  }

  private createGroupOperationsForMessage(params: {
    readonly groupJid: string;
    readonly senderPn: string | null;
    readonly senderLid: string | null;
    readonly mentions: readonly string[];
    readonly quoted: QuotedContext | null;
  }): GroupContextOperations {
    const { groupJid, senderPn, senderLid, mentions, quoted } = params;

    const getSnapshotWithFallback = async (
      matcher: (snap: GroupMetadataSnapshot) => GroupParticipantSummary | null,
    ): Promise<{
      readonly snapshot: GroupMetadataSnapshot | null;
      readonly matched: GroupParticipantSummary | null;
    }> => {
      let snap = await this.getGroupMetadataSnapshot(groupJid, false);
      let matched = snap ? matcher(snap) : null;
      if (!matched) {
        snap = await this.getGroupMetadataSnapshot(groupJid, true);
        matched = snap ? matcher(snap) : null;
      }
      return { snapshot: snap, matched };
    };

    return {
      getMetadata: (forceRefresh = false) =>
        this.getGroupMetadataSnapshot(groupJid, forceRefresh),

      isSenderAdmin: async (): Promise<boolean> => {
        const { matched } = await getSnapshotWithFallback((snap) =>
          this.findParticipantInSnapshot(snap, { pn: senderPn, lid: senderLid }),
        );
        return Boolean(matched?.isAdmin);
      },

      isBotAdmin: async (): Promise<boolean> => {
        const botSelf = this.getBotSelfIdentifiers();
        const { matched } = await getSnapshotWithFallback((snap) =>
          this.findParticipantInSnapshot(snap, { pn: botSelf.pn, lid: botSelf.lid }),
        );
        return Boolean(matched?.isAdmin);
      },

      isBotMessage: async (
        stanzaId: string | null | undefined,
        targetSenderId?: string | null,
      ): Promise<boolean> => {
        if (stanzaId && this.sender.getCachedSentMessage(stanzaId, groupJid)) {
          return true;
        }
        if (!targetSenderId) return false;
        const normTarget = normalizeUserJid(targetSenderId);
        if (!normTarget) return false;
        const botSelf = this.getBotSelfIdentifiers();
        return normTarget === botSelf.pn || normTarget === botSelf.lid;
      },

      resolveTargetMember: async (rawTarget?: string): Promise<ResolvedGroupTarget | null> => {
        const candidateStr = mentions[0] ?? quoted?.senderId ?? rawTarget?.trim() ?? "";
        if (!candidateStr) return null;

        const { matched } = await getSnapshotWithFallback((snap) =>
          this.findParticipantInSnapshot(snap, { rawJidOrDigits: candidateStr }),
        );
        if (!matched) return null;

        const botSelf = this.getBotSelfIdentifiers();
        const isBotSelf = Boolean(
          (matched.pn && matched.pn === botSelf.pn) ||
            (matched.lid && matched.lid === botSelf.lid) ||
            matched.id === botSelf.pn ||
            matched.id === botSelf.lid,
        );

        const pnDigits = matched.pn ? jidToDigits(matched.pn) : "";
        const isOwner = Boolean(
          (pnDigits && this.deps.env.ownerNumbers.includes(pnDigits)) ||
            (matched.lid && this.ownerLids.has(matched.lid)),
        );

        const tagUserPart = matched.id.split("@")[0] ?? (pnDigits || matched.id);
        return {
          participantId: matched.id,
          mentionTag: `@${tagUserPart}`,
          pn: matched.pn,
          lid: matched.lid,
          isAdmin: matched.isAdmin,
          isSuperAdmin: matched.isSuperAdmin,
          isOwner,
          isBotSelf,
        };
      },

      getInviteCode: async (): Promise<string | null> => {
        const sock = this.activeSocket;
        if (!sock) {
          throw new Error("Koneksi WhatsApp sedang tidak aktif.");
        }
        requireAccess();
        const code = await sock.groupInviteCode(groupJid);
        return typeof code === "string" && code.trim() ? code.trim() : null;
      },

      revokeInviteCode: async (): Promise<string | null> => {
        const sock = this.activeSocket;
        if (!sock) {
          throw new Error("Koneksi WhatsApp sedang tidak aktif.");
        }
        requireAccess();
        const code = await sock.groupRevokeInvite(groupJid);
        return typeof code === "string" && code.trim() ? code.trim() : null;
      },

      updateParticipant: async (participant, action) => {
        const sock = this.activeSocket;
        if (!sock) throw new Error("Koneksi WhatsApp sedang tidak aktif.");
        requireAccess();
        try {
          const results = await sock.groupParticipantsUpdate(groupJid, [participant], action);
          // Baileys can resolve normally even when WhatsApp rejected the participant.
          const parsed = participantResponse.safeParse(results);
          if (!parsed.success) return "unconfirmed";
          const [row] = parsed.data;
          const target = normalizeUserJid(participant);
          const actual = normalizeUserJid(row.jid);
          if (!target || !actual) return "unconfirmed";
          if (target !== actual) {
            const lid = isLidJid(target) ? target : actual;
            const pn = isPnJid(target) ? target : actual;
            if (!isLidJid(lid) || !isPnJid(pn) || this.deps.store.getPnForLid(lid) !== pn)
              return "unconfirmed";
          }
          return row.status;
        } finally {
          this.groupMetadataCache.delete(groupJid);
        }
      },

      updateSettings: async (setting: GroupSettingAction): Promise<void> => {
        const sock = this.activeSocket;
        if (!sock) {
          throw new Error("Koneksi WhatsApp sedang tidak aktif.");
        }
        requireAccess();
        await sock.groupSettingUpdate(groupJid, setting);
        this.groupMetadataCache.delete(groupJid);
      },

      deleteMessage: targetKey => this.sender.deleteMessage(groupJid, targetKey),
    };
  }

  private cacheInboundSoundSticker(rawMsg: RawInboundMessage): void {
    const chatId = rawMsg.key?.remoteJid;
    const id = rawMsg.key?.id;
    if (!chatId || !id) return;

    const media = extractMediaFromMessage(unwrapMessageObject(rawMsg.message));
    if (media?.kind === "sticker" && media.pairedAudioMessage) {
      this.recentSoundStickers.set(`${this.deps.store.mediaChatKey(chatId)}:${id}`, media);
    }
  }

  private isGroupEligibleForViewOnceCache(chatId: string): boolean {
    if (!isGroupJid(chatId)) return true;
    if (this.deps.env.accessMode === "self") {
      const envBlacklisted = this.deps.env.blacklistedGroups?.includes(chatId) ?? false;
      return !envBlacklisted && !this.deps.store.isGroupBlacklisted(chatId);
    }
    return this.deps.store.isGroupWhitelisted(chatId);
  }

  private captureInboundViewOnce(rawMsg: RawInboundMessage): void {
    const cache = this.deps.viewOnceCache;
    if (!cache) return;

    const key = rawMsg.key;
    const chatId = key?.remoteJid ?? null;
    const msgId = key?.id ?? null;
    if (!chatId || !msgId || isIgnoredChatJid(chatId)) return;

    if (!this.isGroupEligibleForViewOnceCache(chatId)) {
      return;
    }

    const keyWithVo = key as { isViewOnce?: boolean } | undefined;
    const msgRecord = rawMsg as unknown as {
      messageStubParameters?: readonly string[];
    };

    if (rawMsg.message) {
      const remembered = cache.remember(chatId, msgId, rawMsg.message);
      if (remembered) {
        this.deps.logger.debug(
          {
            isGroup: isGroupJid(chatId),
            hasDownloadKeys: true,
            browserProfile: this.deps.env.waBrowserProfile,
          },
          "View-Once mediaKey berhasil disimpan ke cache RAM",
        );
        return;
      }

      // Bila wrapper/flag View-Once hadir namun kunci unduhan kosong, tandai sebagai stub terbatas
      const extracted = extractViewOnceMedia(rawMsg.message);
      if (extracted && !extracted.hasDownloadKeys) {
        cache.markWebRestrictedStub(chatId, msgId);
        this.deps.logger.debug(
          {
            isGroup: isGroupJid(chatId),
            kind: extracted.kind,
            hasDownloadKeys: false,
            browserProfile: this.deps.env.waBrowserProfile,
          },
          "Pesan View-Once diterima tanpa mediaKey/directPath",
        );
      }
      return;
    }

    const isAbsentStub =
      Boolean(keyWithVo?.isViewOnce) ||
      Boolean(msgRecord.messageStubParameters?.includes("Message absent from node"));
    if (isAbsentStub) {
      cache.markWebRestrictedStub(chatId, msgId);
      this.deps.logger.debug(
        {
          isGroup: isGroupJid(chatId),
          isViewOnceFlag: Boolean(keyWithVo?.isViewOnce),
          browserProfile: this.deps.env.waBrowserProfile,
        },
        "Stub View-Once diterima tanpa payload (kemungkinan view_once_unavailable_fanout)",
      );
    }
  }

  public async requestViewOnceResend(params: {
    readonly chatId: string;
    readonly stanzaId: string;
    readonly participant?: string | null;
  }): Promise<ViewOnceMediaDescriptor | null> {
    const cache = this.deps.viewOnceCache;
    if (!cache || !params.stanzaId) return null;

    const already = cache.get(params.chatId, params.stanzaId);
    if (already) {
      return { ...already, recoveredFromCache: true };
    }

    const sock = this.activeSocket as
      | (WASocket & {
          requestPlaceholderResend?: (messageKey: {
            remoteJid: string;
            fromMe: boolean;
            id: string;
            participant?: string;
          }) => Promise<string | undefined>;
        })
      | null;
    if (!sock?.requestPlaceholderResend) return null;

    const mePn = normalizeUserJid(sock.user?.id);
    const meLid = normalizeUserJid((sock.user as { lid?: string } | undefined)?.lid);
    const cleanParticipant = normalizeUserJid(params.participant) ?? params.participant ?? undefined;
    const mappedParticipantPn =
      cleanParticipant && isLidJid(cleanParticipant)
        ? this.deps.store.getPnForLid(cleanParticipant)
        : null;
    const fromMe = Boolean(
      cleanParticipant &&
        (cleanParticipant === mePn ||
          cleanParticipant === meLid ||
          (mappedParticipantPn && mappedParticipantPn === mePn)),
    );

    // Baileys messages-recv.js menunggu delay(2000) sebelum mengirim PDO, lalu menunggu respons hingga 8000 ms.
    const abortController = new AbortController();
    const waitPromise = cache.waitFor(params.chatId, params.stanzaId, 10_500, abortController.signal);
    try {
      requireAccess();
      await sock.requestPlaceholderResend({
        remoteJid: params.chatId,
        fromMe,
        id: params.stanzaId,
        ...(isGroupJid(params.chatId) && cleanParticipant ? { participant: cleanParticipant } : {}),
      });
    } catch (err) {
      abortController.abort();
      this.deps.logger.debug(
        { err: String(err), stanzaId: params.stanzaId },
        "Gagal meminta placeholder resend PDO untuk View-Once",
      );
      return cache.get(params.chatId, params.stanzaId) ?? null;
    }

    return waitPromise;
  }

  public isOwnerBootstrapGroupCommand(rawMsg: RawInboundMessage): boolean {
    const key = rawMsg.key;
    if (!isGroupJid(key?.remoteJid)) return false;

    let senderIsOwner = Boolean(key?.fromMe);
    if (!senderIsOwner) {
      const candidates = [key?.participant, key?.participantAlt, key?.senderPn]
        .map((c) => normalizeUserJid(c))
        .filter(Boolean) as string[];

      for (const cand of candidates) {
        if (isPnJid(cand) && this.deps.env.ownerNumbers.includes(jidToDigits(cand))) {
          senderIsOwner = true;
          break;
        }
        if (isLidJid(cand)) {
          if (this.ownerLids.has(cand)) {
            senderIsOwner = true;
            break;
          }
          const mappedPn = this.deps.store.getPnForLid(cand);
          if (mappedPn && this.deps.env.ownerNumbers.includes(jidToDigits(mappedPn))) {
            senderIsOwner = true;
            break;
          }
        }
      }
    }

    if (!senderIsOwner) return false;

    const unwrapped = unwrapMessageObject(rawMsg.message);
    const text = extractTextFromMessage(unwrapped).text.trim();
    if (!text) return false;

    const matchedPrefix = this.deps.env.prefixes.find((p) => text.startsWith(p));
    if (!matchedPrefix) return false;

    return text.slice(matchedPrefix.length).trim().toLowerCase() === "add";
  }

  /**
   * Pada mode self-only, izinkan perintah membuka blacklist (`.bl del` / `.bl off` / `.unbl`)
   * tetap lolos meski grup sedang diblacklist, sedangkan semua perintah lain 100% diblokir senyap.
   */
  public isSelfBlacklistControlCommand(rawMsg: RawInboundMessage): boolean {
    const key = rawMsg.key;
    if (!key?.fromMe || !isGroupJid(key?.remoteJid)) return false;

    const unwrapped = unwrapMessageObject(rawMsg.message);
    const text = extractTextFromMessage(unwrapped).text.trim();
    if (!text) return false;

    const matchedPrefix = this.deps.env.prefixes.find((p) => text.startsWith(p));
    if (!matchedPrefix) return false;

    const tokens = text.slice(matchedPrefix.length).trim().split(/\s+/);
    const cmdWord = (tokens[0] ?? "").toLowerCase();
    const subWord = (tokens[1] ?? "").toLowerCase();

    if (cmdWord === "unbl" || cmdWord === "unblacklist") {
      return true;
    }
    if (cmdWord === "bl" || cmdWord === "blacklist") {
      return ["del", "rm", "remove", "hapus", "off", "unban"].includes(subWord);
    }
    return false;
  }

  private async tryHydrateSenderLid(rawMsg: RawInboundMessage): Promise<void> {
    const key = rawMsg.key;
    const unwrapped = unwrapMessageObject(rawMsg.message);
    const { contextInfo } = extractTextFromMessage(unwrapped);
    const quotedParticipant =
      typeof contextInfo?.participant === "string" ? contextInfo.participant : undefined;
    const candidates = [
      key?.remoteJid,
      key?.remoteJidAlt,
      key?.participant,
      key?.participantAlt,
      quotedParticipant,
    ];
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

  private formatWhatsAppUsername(raw: unknown): string | null {
    if (typeof raw !== "string") return null;
    const clean = raw.trim().replace(/^@+/, "");
    if (!clean || clean.length > 60) return null;
    if (/^\+?\d{7,}$/.test(clean.replace(/[\s-]/g, ""))) return null;
    if (clean.includes("@")) return null;
    return `@${clean}`;
  }

  private rememberMessageProfileName(rawMsg: RawInboundMessage): void {
    const key = rawMsg.key as Record<string, unknown> | undefined;
    const remoteJid = typeof key?.remoteJid === "string" ? key.remoteJid : "";
    const isGroup = remoteJid.endsWith("@g.us");

    // Simpan juga mapping LID <-> PN secara pasif dari pesan masuk (termasuk di mode self)
    const pairCandidates = isGroup
      ? [key?.participant, key?.participantAlt, key?.senderPn]
      : [key?.remoteJid, key?.remoteJidAlt, key?.participant, key?.participantAlt, key?.senderPn];
    const normPairs = pairCandidates
      .filter((v): v is string => typeof v === "string")
      .map((v) => (v.includes("@") ? normalizeUserJid(v) : toPnJid(v)))
      .filter((v): v is string => Boolean(v));
    const foundLid = normPairs.find((v) => isLidJid(v));
    const foundPn = normPairs.find((v) => isPnJid(v));
    if (foundLid && foundPn) {
      this.deps.store.upsertJidMapping(foundLid, foundPn);
    }

    const pushName = typeof rawMsg.pushName === "string" ? rawMsg.pushName.trim() : "";
    if (!pushName) return;

    if (key?.fromMe) {
      this.botSelfName = pushName;
      const self = this.getBotSelfIdentifiers();
      for (const jid of [self.pn, self.lid]) {
        if (jid) {
          this.deps.store.upsertProfileName(jid, pushName, { priority: PROFILE_NAME_PRIORITY });
        }
      }
      return;
    }

    const candidates = isGroup
      ? [key?.participant, key?.participantAlt]
      : [key?.participant, key?.participantAlt, key?.remoteJid, key?.remoteJidAlt];

    for (const c of candidates) {
      if (typeof c === "string" && (c.endsWith("@s.whatsapp.net") || c.endsWith("@lid"))) {
        this.deps.store.upsertProfileName(c, pushName, { priority: PROFILE_NAME_PRIORITY });
      }
    }
  }

  private rememberContactProfileNames(contactsPayload: unknown): void {
    const list = Array.isArray(contactsPayload) ? contactsPayload : [contactsPayload];
    let savedContactBookEntries = 0;

    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;

      // Simpan relasi LID <-> PN bila tersedia pada payload kontak
      const rawId = typeof rec.id === "string" ? normalizeUserJid(rec.id) : null;
      const rawLid =
        (typeof rec.lid === "string" ? normalizeUserJid(rec.lid) : null) ??
        (isLidJid(rawId) ? rawId : null);
      const rawPn =
        (typeof rec.phoneNumber === "string" ? toPnJid(rec.phoneNumber) : null) ??
        (isPnJid(rawId) ? rawId : null);
      if (rawLid && isLidJid(rawLid) && rawPn && isPnJid(rawPn)) {
        this.deps.store.upsertJidMapping(rawLid, rawPn);
      }

      const jids = [rec.id, rec.lid, rec.phoneNumber]
        .filter((v): v is string => typeof v === "string")
        .map((v) => (v.includes("@") ? normalizeUserJid(v) : toPnJid(v)))
        .filter((v): v is string => Boolean(v && (isPnJid(v) || isLidJid(v))));
      if (jids.length === 0) continue;

      // Prioritas 1 (30): Nama profil WA yang disetel sendiri oleh user (`notify` / `verifiedName`)
      const profileName =
        (typeof rec.notify === "string" && rec.notify.trim()) ||
        (typeof rec.verifiedName === "string" && rec.verifiedName.trim()) ||
        "";
      if (profileName) {
        for (const jid of jids) {
          this.deps.store.upsertProfileName(jid, profileName, { priority: PROFILE_NAME_PRIORITY });
        }
      }

      // Prioritas 2 (20): Username WA (`@username`) — fallback utama jika nama profil belum tersedia
      const rawUsername = typeof rec.username === "string" ? rec.username.trim() : "";
      const formattedUsername = this.formatWhatsAppUsername(rawUsername);
      if (formattedUsername) {
        for (const jid of jids) {
          this.deps.store.upsertProfileName(jid, formattedUsername, { priority: USERNAME_PRIORITY });
        }
        savedContactBookEntries += 1;
      }

      // Prioritas 3 (10): Nama kontak tersimpan di HP (`name`) — fallback jika profil & username belum ada
      const contactName = typeof rec.name === "string" ? rec.name.trim() : "";
      if (contactName && contactName !== rawUsername) {
        for (const jid of jids) {
          this.deps.store.upsertProfileName(jid, contactName, { priority: CONTACT_NAME_PRIORITY });
        }
        savedContactBookEntries += 1;
      }
    }

    if (savedContactBookEntries > 0) {
      this.deps.store.setSetting("contacts_appstate_synced_v1", "1");
    }
  }

  private async lookupLiveWhatsAppUsername(targetJid: string): Promise<string | null> {
    const sock = this.activeSocket as
      | (WASocket & {
          executeUSyncQuery?: (
            q: USyncQuery,
          ) => Promise<{ readonly list?: ReadonlyArray<{ readonly id?: string; readonly username?: unknown }> } | undefined>;
        })
      | null;
    if (!sock?.executeUSyncQuery) return null;

    const cleanTarget = normalizeUserJid(targetJid);
    if (!cleanTarget) return null;

    const mappedPn = isLidJid(cleanTarget) ? this.deps.store.getPnForLid(cleanTarget) : null;
    const queryJid = mappedPn ?? cleanTarget;
    const cacheKey = queryJid;
    const cached = this.usernameLookupCache.get(cacheKey);
    if (cached !== undefined) {
      return cached || null;
    }

    try {
      const usyncQuery = new USyncQuery()
        .withUsernameProtocol()
        .withContext("interactive")
        .withUser(new USyncUser().withId(queryJid));

      const result = await Promise.race([
        sock.executeUSyncQuery(usyncQuery),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3_000)),
      ]);

      const match = result?.list?.find((item) => item?.username);
      const formatted = this.formatWhatsAppUsername(match?.username);
      this.usernameLookupCache.set(cacheKey, formatted ?? "");

      if (formatted) {
        this.deps.store.upsertProfileName(cleanTarget, formatted, { priority: USERNAME_PRIORITY });
        if (queryJid !== cleanTarget) {
          this.deps.store.upsertProfileName(queryJid, formatted, { priority: USERNAME_PRIORITY });
        }
      }
      return formatted;
    } catch (err) {
      this.usernameLookupCache.set(cacheKey, "");
      this.deps.logger.debug(
        { targetJid: cleanTarget, err: String(err) },
        "Skip live lookup username WhatsApp (USync)",
      );
      return null;
    }
  }

  public async resolveDisplayName(
    rawTargetJid: string,
    chatId?: string,
  ): Promise<string | null> {
    const targetJid = normalizeUserJid(rawTargetJid);
    if (!targetJid) return null;

    let entry = this.deps.store.getProfileNameEntry(targetJid);
    if (entry && entry.priority >= PROFILE_NAME_PRIORITY) {
      return entry.name;
    }

    // Step A: Jika di grup dan target masih berupa LID tanpa mapping PN, tarik metadata grup (ter-cache 5 menit)
    // agar pemetaan LID <-> PN anggota grup terisi dan cross-lookup ke nama profil / kontak langsung ketemu.
    if (chatId && isGroupJid(chatId) && isLidJid(targetJid) && !this.deps.store.getPnForLid(targetJid)) {
      await this.getGroupMetadataSnapshot(chatId, false).catch(() => null);
      entry = this.deps.store.getProfileNameEntry(targetJid);
      if (entry && entry.priority >= PROFILE_NAME_PRIORITY) {
        return entry.name;
      }
    }

    // Step B: Jika belum punya Nama Profil (30) maupun Username (20), coba live query Username WA (@username)
    if (!entry || entry.priority < USERNAME_PRIORITY) {
      await this.lookupLiveWhatsAppUsername(targetJid);
      entry = this.deps.store.getProfileNameEntry(targetJid);
    }

    return entry?.name ?? null;
  }

  public async isOwnerJid(
    rawTargetJid: string | null | undefined,
    chatId?: string,
  ): Promise<boolean> {
    const targetJid = normalizeUserJid(rawTargetJid);
    if (!targetJid) return false;

    const matchesOwner = (jid: string): boolean => {
      if (isPnJid(jid)) {
        return this.deps.env.ownerNumbers.includes(jidToDigits(jid));
      }
      if (isLidJid(jid)) {
        if (this.ownerLids.has(jid)) return true;
        const mappedPn = this.deps.store.getPnForLid(jid);
        if (mappedPn && this.deps.env.ownerNumbers.includes(jidToDigits(mappedPn))) {
          this.ownerLids.add(jid);
          return true;
        }
      }
      return false;
    };

    if (matchesOwner(targetJid)) return true;

    // Jika target masih LID tanpa mapping PN, coba hidrasi dari metadata grup atau lidMappingStore
    if (isLidJid(targetJid) && !this.deps.store.getPnForLid(targetJid)) {
      if (chatId && isGroupJid(chatId)) {
        await this.getGroupMetadataSnapshot(chatId, false).catch(() => null);
        if (matchesOwner(targetJid)) return true;
      }

      const lidStore = getLidMappingStore(this.activeSocket);
      if (lidStore?.getPNForLID) {
        try {
          const resolvedPn = await Promise.resolve(lidStore.getPNForLID(targetJid));
          const cleanPn = resolvedPn ? toPnJid(resolvedPn) : null;
          if (cleanPn) {
            this.deps.store.upsertJidMapping(targetJid, cleanPn);
            this.seedKnownOwnerLidsFromStore();
            if (matchesOwner(targetJid)) return true;
          }
        } catch {
          // Abaikan error lookup live
        }
      }
    }

    return false;
  }

  private scheduleOneTimeContactAppStateSync(sock: WASocket, generation: number): void {
    if (this.contactsSyncAttemptedThisRun) return;
    if (this.deps.store.getSetting("contacts_appstate_synced_v1") === "1") return;
    const auth = this.loadedAuth;
    if (!auth || !hasEstablishedWaSession(auth.state.creds)) return;

    this.contactsSyncAttemptedThisRun = true;
    const timer = setTimeout(() => {
      void (async () => {
        if (this.stopping || generation !== this.socketGeneration || !this.isConnected) return;
        if (this.deps.store.getSetting("contacts_appstate_synced_v1") === "1") return;
        if (typeof sock.resyncAppState !== "function") return;

        try {
          await auth.state.keys.set({
            "app-state-sync-version": { critical_unblock_low: null },
          });
          await sock.resyncAppState(["critical_unblock_low"], false);
          this.deps.store.setSetting("contacts_appstate_synced_v1", "1");
          this.deps.logger.info(
            "Sinkronisasi satu kali buku kontak & username WhatsApp (critical_unblock_low) selesai.",
          );
        } catch (err) {
          this.deps.logger.debug(
            { err: String(err) },
            "Skip resync satu kali buku kontak (critical_unblock_low)",
          );
        }
      })();
    }, 5_000);
    timer.unref();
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
    this.disconnectedSinceMs ??= Date.now();
    this.writeHealthStatus("reconnecting");
    this.startHealthHeartbeatTimer();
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

      const usePairingCode =
        this.deps.env.waAuthMethod === "pairing" && Boolean(this.deps.env.pairingNumber);

      // Pairing Code WhatsApp menolak companion_platform_id milik Browsers.android, jadi paksa profil web bila pairing code dipakai
      const effectiveBrowserProfile =
        usePairingCode && this.deps.env.waBrowserProfile === "android"
          ? "web"
          : this.deps.env.waBrowserProfile;

      // Gunakan Browsers.android("Chrome") sesuai format Baileys PR #2201 agar DeviceProps.os = "Chrome"
      // (bukan "14"), platformType = ANDROID_PHONE (16), UserAgent.platform = ANDROID (0), tanpa webInfo.
      const browserTuple =
        effectiveBrowserProfile === "android"
          ? Browsers.android("Chrome")
          : effectiveBrowserProfile === "desktop"
            ? Browsers.macOS("Desktop")
            : Browsers.ubuntu("Chrome");

      const sock = makeWASocket({
        ...(waVersion ? { version: waVersion } : {}),
        logger: baileysLogger,
        auth: auth.state,
        browser: browserTuple,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        msgRetryCounterCache: this.msgRetryCounterCache,
        cachedGroupMetadata: async (jid) => this.groupMetadataCache.get(jid),
        getMessage: async (key) => this.sender.getCachedSentMessage(key.id, key.remoteJid),
        shouldSyncHistoryMessage: (msg) => {
          const syncType = Number(msg.syncType ?? -1);
          // 0 = INITIAL_BOOTSTRAP, 4 = PUSH_NAME -> hanya untuk ekstraksi LID mapping awal
          return syncType === 0 || syncType === 4;
        },
      });

      this.activeSocket = sock;
      let pairingRequestedForSocket = false;
      let pairingFinishedForSocket = false;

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
          if (Array.isArray(rec.contacts)) {
            this.rememberContactProfileNames(rec.contacts);
          }
          if (Array.isArray(rec.messages)) {
            for (const m of rec.messages) {
              if (typeof m === "object" && m !== null) {
                const rawMsg = m as RawInboundMessage;
                this.rememberMessageProfileName(rawMsg);
                this.captureInboundViewOnce(rawMsg);
              }
            }
          }
        }
      };
      rawEmitter.on("messaging-history.set", onHistorySet);
      this.socketDisposers.push(() => rawEmitter.off("messaging-history.set", onHistorySet));

      const onContactsEvent = (contactsPayload: unknown) => {
        this.rememberContactProfileNames(contactsPayload);
      };
      rawEmitter.on("contacts.upsert", onContactsEvent);
      rawEmitter.on("contacts.update", onContactsEvent);
      this.socketDisposers.push(() => {
        rawEmitter.off("contacts.upsert", onContactsEvent);
        rawEmitter.off("contacts.update", onContactsEvent);
      });

      const onGroupsUpdate = (updates: BaileysEventMap["groups.update"]): void => {
        this.participatingGroupsCache = null;
        for (const u of updates) {
          if (u.id) {
            this.groupMetadataCache.delete(u.id);
            if (typeof u.subject === "string" && u.subject.trim()) {
              this.deps.store.updateWhitelistedGroupName(u.id, u.subject.trim());
            }
          }
        }
      };
      sock.ev.on("groups.update", onGroupsUpdate);
      this.socketDisposers.push(() => sock.ev.off("groups.update", onGroupsUpdate));

      const onGroupsUpsert = (): void => {
        this.participatingGroupsCache = null;
      };
      sock.ev.on("groups.upsert", onGroupsUpsert);
      this.socketDisposers.push(() => sock.ev.off("groups.upsert", onGroupsUpsert));

      const onGroupParticipantsUpdate = (
        event: BaileysEventMap["group-participants.update"],
      ): void => {
        this.groupMetadataCache.delete(event.id);
        if (this.stopping || this.deps.env.accessMode === "self") {
          return;
        }

        if ((event.action !== "add" && event.action !== "remove") || !isGroupJid(event.id)) {
          return;
        }
        if (!this.deps.store.isGroupWhitelisted(event.id)) return;

        const groupSettings = this.deps.store.getGroupSettings(event.id);
        const isJoin = event.action === "add";
        if (isJoin && !groupSettings.welcome) return;
        if (!isJoin && !groupSettings.goodbye) return;

        void this.inbound.track(groupAccess.run(this.deps.store.grants.capture(event.id), async () => {
          try {
            const rawParticipants = Array.isArray(event.participants) ? event.participants : [];
            const botSelf = this.getBotSelfIdentifiers();
            const affectedJids: string[] = [];

            for (const item of rawParticipants) {
              const rawId =
                typeof item === "string"
                  ? item
                  : typeof item === "object" && item !== null && typeof item.id === "string"
                    ? item.id
                    : "";
              const norm = normalizeUserJid(rawId);
              if (!norm) continue;
              if (norm === botSelf.pn || norm === botSelf.lid) continue;
              affectedJids.push(norm);
            }

            if (affectedJids.length === 0) return;

            // Batasi maksimal 5 sapaan sekaligus untuk mencegah spam saat terjadi mass-join / mass-leave
            const cappedJids = affectedJids.slice(0, 5);
            const summary = await this.getGroupSummary(event.id);
            const groupName = summary?.subject ?? "Grup";
            const mentionTags = cappedJids.map((jid) => `@${jid.split("@")[0] ?? jid}`);
            const template = isJoin ? groupSettings.welcomeText : groupSettings.goodbyeText;
            const renderedText = formatWelcomeMessage(template, {
              mentionTags,
              groupName,
            });

            await this.sender.replyWithMentions(event.id, renderedText, cappedJids);
          } catch (err) {
            this.deps.logger.warn(
              { groupJid: event.id, action: event.action, err: String(err) },
              "Gagal mengirim pesan welcome/goodbye grup",
            );
          }
        }));
      };
      sock.ev.on("group-participants.update", onGroupParticipantsUpdate);
      this.socketDisposers.push(() =>
        sock.ev.off("group-participants.update", onGroupParticipantsUpdate),
      );

      const onConnectionUpdate = (update: BaileysEventMap["connection.update"]): void => {
        void (async () => {
          if (generation !== this.socketGeneration || this.stopping) return;

          const { connection, lastDisconnect, qr } = update;
          if (connection === "open" || connection === "close") pairingFinishedForSocket = true;

          if (qr) {
            if (
              usePairingCode &&
              this.deps.env.pairingNumber &&
              !hasEstablishedWaSession(auth.state.creds)
            ) {
              if (!pairingRequestedForSocket && !pairingFinishedForSocket) {
                pairingRequestedForSocket = true;
                await showPairingCode({
                  number: this.deps.env.pairingNumber,
                  logger: this.deps.logger,
                  requestCode: (number) => sock.requestPairingCode(number),
                  isLinking: () => !pairingFinishedForSocket &&
                    !this.stopping &&
                    generation === this.socketGeneration &&
                    !auth.state.creds.account &&
                    !auth.state.creds.registered,
                });
              }
            } else {
              try {
                const terminalQr = await qrToString(qr, { type: "terminal", small: true });
                process.stdout.write(
                  `\n📱 Scan QR WhatsApp berikut dari menu Perangkat Tertaut di HP bot:\n${terminalQr}\n`,
                );
              } catch (err) {
                this.deps.logger.error({ err: String(err) }, "Gagal merender QR ke terminal");
              }
            }
          }

          if (connection === "open") {
            this.isConnected = true;
            this.disconnectedSinceMs = null;
            this.retryAttempt = 0;
            this.writeHealthStatus("open", null);
            const meJid = sock.user?.id ?? "unknown";
            const meLid = (sock.user as { lid?: string } | undefined)?.lid ?? null;
            const meName = (sock.user as { name?: string } | undefined)?.name?.trim() || null;
            if (meLid && meJid !== "unknown") {
              this.deps.store.upsertJidMapping(meLid, meJid);
            }
            if (meName) {
              this.botSelfName = meName;
              const normMePn = normalizeUserJid(meJid);
              const normMeLid = normalizeUserJid(meLid);
              if (normMePn) {
                this.deps.store.upsertProfileName(normMePn, meName, { priority: PROFILE_NAME_PRIORITY });
              }
              if (normMeLid) {
                this.deps.store.upsertProfileName(normMeLid, meName, { priority: PROFILE_NAME_PRIORITY });
              }
            }

            const botUser = maskPairingNumber(jidToDigits(meJid));
            this.deps.logger.info(
              {
                botUser,
                authMethod: this.deps.env.waAuthMethod,
                browserProfile: effectiveBrowserProfile,
                browserTuple,
                dmOnly: this.deps.env.dmOnly,
                accessMode: this.deps.env.accessMode,
              },
              this.deps.env.accessMode === "self"
                ? "✅ Terhubung ke WhatsApp! Mode Self-Only aktif (siap melayani akun sendiri di semua DM & Grup)."
                : "✅ Terhubung ke WhatsApp! Bot siap melayani DM & Grup Whitelist.",
            );

            this.deps.audit?.record({
              actorId: "system",
              actorName: "ConnectionManager",
              action: "SYSTEM",
              target: "wa.connection.open",
              status: "ok",
              severity: "info",
              detail: { botUser, reconnects: this.totalReconnects },
            });

            if (this.deps.env.accessMode !== "self") {
              void this.warmupOwnerAndWhitelistLids();
              const gold = this.deps.env.gold;
              if (gold) {
                this.groupMetadataCache.delete(gold.groupJid);
                this.groupMetadataCache.delete(gold.communityJid);
                this.startGoldWarmup(sock);
              }
            }
            this.scheduleOneTimeContactAppStateSync(sock, generation);
          }

          if (connection === "close") {
            this.isConnected = false;
            const statusCode = extractDisconnectStatusCode(lastDisconnect?.error);

            if (statusCode === DisconnectReason.loggedOut) {
              const wasRegistered = hasEstablishedWaSession(auth.state.creds);
              this.deps.audit?.record({
                actorId: "system",
                actorName: "ConnectionManager",
                action: "SYSTEM",
                target: "wa.connection.logged_out",
                status: "blocked",
                severity: "alert",
                detail: { statusCode: 401, wasRegistered },
              });

              if (!wasRegistered) {
                this.loadedAuth = null;
                this.deps.logger.warn(
                  { statusCode },
                  "Percobaan taut perangkat kedaluwarsa (401 saat sesi belum tertaut). Menyiapkan QR baru...",
                );
                this.scheduleReconnect(1_500);
                return;
              }

              this.disconnectedSinceMs ??= Date.now();
              this.writeHealthStatus("logged_out_401", 401);
              this.deps.logger.fatal(
                { statusCode, exitCode: EXIT_CODE_LOGGED_OUT },
                "Sesi WhatsApp dilepas dari HP (401 Logged Out). Menghentikan bot dengan kode 42 agar tidak restart-loop; hapus sesi auth jika ingin scan QR ulang.",
              );
              this.deps.onFatalLoggedOut?.();
              return;
            }

            if (statusCode === DisconnectReason.connectionReplaced) {
              this.disconnectedSinceMs ??= Date.now();
              this.writeHealthStatus("replaced_440", 440);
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
                { statusCode, exitCode: EXIT_CODE_LOGGED_OUT },
                "Koneksi digantikan oleh sesi lain (440). Menghentikan bot dengan kode 42 agar tidak menjadi proses zombie.",
              );
              this.deps.onFatalLoggedOut?.();
              return;
            }

            if (statusCode === DisconnectReason.restartRequired) {
              this.disconnectedSinceMs ??= Date.now();
              this.writeHealthStatus("reconnecting", 515);
              this.deps.logger.info("WhatsApp meminta restart koneksi (515), menyambung ulang...");
              this.scheduleReconnect(250);
              return;
            }

            this.disconnectedSinceMs ??= Date.now();
            this.writeHealthStatus("reconnecting", statusCode ?? null);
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

      const onMessagesUpdate = (updates: BaileysEventMap["messages.update"]): void => {
        for (const item of updates) {
          if (item.update?.message) {
            this.captureInboundViewOnce({
              key: item.key,
              message: item.update.message as unknown as Record<string, unknown>,
            });
          }
        }
      };
      sock.ev.on("messages.update", onMessagesUpdate);
      this.socketDisposers.push(() => sock.ev.off("messages.update", onMessagesUpdate));

      const onMessagesUpsert = (upsert: BaileysEventMap["messages.upsert"]): void => {
        if (this.stopping) return;
        const receivedAtMonotonicMs = performance.now();
        void this.inbound.track((async () => {
          if (generation !== this.socketGeneration || this.stopping) return;

          // Simpan metadata View-Once ke RAM pada tipe "notify" maupun "append" (offline sync / PDO resend)
          // sebelum filter command berjalan, agar mediaKey tidak pernah hilang saat reconnect atau PDO.
          const chats = new Map<string, RawInboundMessage[]>();
          for (const rawItem of upsert.messages) {
            const rawMsg = rawItem as unknown as RawInboundMessage;
            this.rememberMessageProfileName(rawMsg);
            this.captureInboundViewOnce(rawMsg);
            if (upsert.type !== "notify") continue;
            const chatId = rawMsg.key?.remoteJid ?? "";
            const batch = chats.get(chatId);
            if (batch) batch.push(rawMsg);
            else chats.set(chatId, [rawMsg]);
          }

          if (!chats.size) return;

          const handleMessage = async (rawMsg: RawInboundMessage): Promise<void> => {
            if (generation !== this.socketGeneration || this.stopping) return;
            const decision = this.deps.intake.accept({
              upsertType: upsert.type,
              msg: rawMsg,
            });
            if (!decision.ok) {
              this.deps.logger.debug(
                { reason: decision.reason, remoteJid: rawMsg.key?.remoteJid, msgId: rawMsg.key?.id },
                "Pesan masuk dilewati oleh IntakeFilter",
              );
              return;
            }

            if (accessRevoked()) return;
            this.cacheInboundSoundSticker(rawMsg);
            await this.tryHydrateSenderLid(rawMsg);
            if (accessRevoked()) return;

            const botSelf = this.getBotSelfIdentifiers();
            const ctx = normalizeInboundMessage({
              receivedAtMonotonicMs,
              msg: rawMsg,
              ownerNumbers: this.deps.env.ownerNumbers,
              ownerLids: this.ownerLids,
              botSelfJid: botSelf.pn,
              botSelfLid: botSelf.lid,
              botSelfName: this.botSelfName,
              store: this.deps.store,
              viewOnceCache: this.deps.viewOnceCache,
              responder: this.sender,
              resolveDisplayName: (targetJid, chatId) => this.resolveDisplayName(targetJid, chatId),
              isOwnerJid: (targetJid, chatId) => this.isOwnerJid(targetJid, chatId),
              getRecentSoundSticker: (chatId, id) => this.recentSoundStickers.get(`${this.deps.store.mediaChatKey(chatId)}:${id}`),
              createGroupOperations: (groupParams) =>
                this.createGroupOperationsForMessage(groupParams),
            });

            if (!ctx) return;

            if (this.deps.env.accessMode !== "self") {
              const hookOutcome = await runPassiveGroupHooks({
                ctx,
                store: this.deps.store,
                audit: this.deps.audit,
                logger: this.deps.logger,
              });
              if (hookOutcome.halted) return;
            }

            await this.deps.router.dispatch(ctx);
          };

          // Keep order within a batch for drafts and group settings. Other chats
          // can enter the shared queues while a long command is still running.
          await Promise.all(Array.from(chats, async ([chat, messages]) => {
            const grant = isGroupJid(chat) && (this.deps.env.accessMode === "self" || this.deps.store.isGroupWhitelisted(chat))
              ? this.deps.store.grants.capture(chat) : undefined;
            for (const message of messages) {
              await groupAccess.run(grant, handleMessage, message).catch((err: unknown) => {
                this.deps.logger.error({ err: String(err) }, "Gagal memproses pesan masuk");
              });
            }
          }));
        })()).catch((err: unknown) => {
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

  public stopAccepting(): Promise<void> {
    this.stopping = true;
    return this.inbound.idle();
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    this.socketGeneration += 1;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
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
