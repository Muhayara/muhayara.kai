import { LRUCache } from "lru-cache";
import { isGroupJid, isIgnoredChatJid, isLidJid, isPnJid, normalizeUserJid } from "../utils/jid.js";
import type { RawInboundMessage } from "./types.js";

export type IntakeRejectReason =
  | "not_notify"
  | "missing_key"
  | "empty_message"
  | "ignored_chat"
  | "not_self"
  | "group_disabled"
  | "group_not_whitelisted"
  | "group_blacklisted"
  | "self_echo"
  | "duplicate"
  | "stale";

export type IntakeDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: IntakeRejectReason };

export interface IntakeFilterOptions {
  readonly alternatePeer?: (jid: string) => string | null;
  readonly dmOnly: boolean;
  readonly selfOnly?: boolean;
  readonly botStartedAtMs?: number;
  readonly clockSkewGraceMs?: number;
  readonly isGroupWhitelisted?: (groupJid: string) => boolean;
  readonly isGroupBlacklisted?: (groupJid: string) => boolean;
  readonly canOwnerBootstrapGroup?: (msg: RawInboundMessage) => boolean;
  readonly canBypassBlacklistedGroup?: (msg: RawInboundMessage) => boolean;
}

const DUAL_UPLOAD_ASSOCIATION_TYPES = new Set<number | string>([
  5, // HD_VIDEO_DUAL_UPLOAD
  10, // HD_IMAGE_DUAL_UPLOAD
  12, // MOTION_PHOTO
  19, // HEVC_VIDEO_DUAL_UPLOAD
  "HD_VIDEO_DUAL_UPLOAD",
  "HD_IMAGE_DUAL_UPLOAD",
  "MOTION_PHOTO",
  "HEVC_VIDEO_DUAL_UPLOAD",
]);

function asObj(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/**
 * Saat user mengirim Foto HD atau Video HD di WhatsApp Android, klien WA mengirim 2 pesan terpisah:
 * 1) Pesan utama (SD preview) dengan `key.id` pertama + caption command (mis. `.ssound`).
 * 2) ~5-10 detik kemudian: pesan kedua (`associatedChildMessage` / `HD_VIDEO_DUAL_UPLOAD` / `HEVC_VIDEO_DUAL_UPLOAD` /
 *    `HD_IMAGE_DUAL_UPLOAD`) dengan `key.id` berbeda yang juga membawa ulang caption yang sama!
 * Fungsi ini mendeteksi stanza anak dual-upload tersebut agar command hanya dieksekusi TEPAT 1x.
 */
export function detectDualUploadChildMessage(
  rawMessage: Record<string, unknown> | null | undefined,
): { readonly isDualChild: boolean; readonly parentMsgId: string | null } {
  let current = asObj(rawMessage);
  let sawAssociatedChildWrapper = false;
  let associationType: unknown = undefined;
  let parentMsgId: string | null = null;

  for (let depth = 0; depth < 6 && current; depth++) {
    const mci = asObj(current.messageContextInfo);
    const assoc = asObj(mci?.messageAssociation);
    if (assoc) {
      if (assoc.associationType !== undefined && assoc.associationType !== null) {
        associationType = assoc.associationType;
      }
      const parentKey = asObj(assoc.parentMessageKey);
      if (typeof parentKey?.id === "string" && parentKey.id.length > 0) {
        parentMsgId = parentKey.id;
      }
    }

    if (current.associatedChildMessage != null) {
      sawAssociatedChildWrapper = true;
      const wrapper = asObj(current.associatedChildMessage);
      const inner = asObj(wrapper?.message) ?? wrapper;
      if (inner && inner !== current) {
        current = inner;
        continue;
      }
    }

    let descended = false;
    for (const key of ["deviceSentMessage", "ephemeralMessage", "groupMentionedMessage"] as const) {
      const wrapper = asObj(current[key]);
      const inner = asObj(wrapper?.message);
      if (inner && inner !== current) {
        current = inner;
        descended = true;
        break;
      }
    }
    if (!descended) break;
  }

  if (
    (typeof associationType === "number" || typeof associationType === "string") &&
    DUAL_UPLOAD_ASSOCIATION_TYPES.has(associationType)
  ) {
    return { isDualChild: true, parentMsgId };
  }

  // Jika dibungkus `associatedChildMessage` dan BUKAN `MEDIA_ALBUM` (1), maka itu child stream (mis. HD upload / motion photo)
  if (
    sawAssociatedChildWrapper &&
    associationType !== 1 &&
    associationType !== "MEDIA_ALBUM"
  ) {
    return { isDualChild: true, parentMsgId };
  }

  return { isDualChild: false, parentMsgId };
}

function parseTimestampMs(raw: RawInboundMessage["messageTimestamp"]): number | null {
  if (raw == null) return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string") {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num > 1e12 ? num : num * 1000;
    }
    return null;
  }
  if (typeof raw === "object") {
    if (typeof raw.toNumber === "function") {
      const num = raw.toNumber();
      return Number.isFinite(num) && num > 0 ? (num > 1e12 ? num : num * 1000) : null;
    }
    if (typeof raw.low === "number") {
      const high = typeof raw.high === "number" ? raw.high : 0;
      const combined = high * 4_294_967_296 + (raw.low >>> 0);
      return combined > 0 ? (combined > 1e12 ? combined : combined * 1000) : null;
    }
  }
  return null;
}

export class IntakeFilter {
  private readonly alternatePeer: IntakeFilterOptions["alternatePeer"];
  private readonly dmOnly: boolean;
  private readonly selfOnly: boolean;
  private readonly botStartedAtMs: number;
  private readonly clockSkewGraceMs: number;
  private readonly isGroupWhitelisted?: (groupJid: string) => boolean;
  private readonly isGroupBlacklisted?: (groupJid: string) => boolean;
  private readonly canOwnerBootstrapGroup?: (msg: RawInboundMessage) => boolean;
  private readonly canBypassBlacklistedGroup?: (msg: RawInboundMessage) => boolean;
  private readonly seenMsgIds = new LRUCache<string, true>({ max: 2_000, ttl: 1000 * 60 * 15 });
  private readonly seenNonAlbumParentIds = new LRUCache<string, true>({
    max: 2_000,
    ttl: 1000 * 60 * 15,
  });
  private readonly botSentIds = new LRUCache<string, true>({ max: 1_000, ttl: 1000 * 60 * 15 });

  constructor(options: IntakeFilterOptions) {
    this.alternatePeer = options.alternatePeer;
    this.dmOnly = options.dmOnly;
    this.selfOnly = Boolean(options.selfOnly);
    this.botStartedAtMs = options.botStartedAtMs ?? Date.now();
    this.clockSkewGraceMs = options.clockSkewGraceMs ?? 60_000;
    this.isGroupWhitelisted = options.isGroupWhitelisted;
    this.isGroupBlacklisted = options.isGroupBlacklisted;
    this.canOwnerBootstrapGroup = options.canOwnerBootstrapGroup;
    this.canBypassBlacklistedGroup = options.canBypassBlacklistedGroup;
  }

  // Retain both DM aliases so a mapping learned after first delivery can still match.
  private peers(chat: string, alt?: string | null): string[] {
    const peer = normalizeUserJid(chat) ?? chat;
    if (isGroupJid(peer)) return [peer];
    const alternate = normalizeUserJid(alt);
    const other = alternate && ((isLidJid(peer) && isPnJid(alternate)) || (isPnJid(peer) && isLidJid(alternate)))
      ? alternate : this.alternatePeer?.(peer);
    if ((isLidJid(peer) && isPnJid(other)) || (isPnJid(peer) && isLidJid(other))) return [peer, other];
    return [peer];
  }

  public markBotSent(msgId: string | undefined | null, chatId: string): void {
    if (msgId) for (const peer of this.peers(chatId)) this.botSentIds.set(JSON.stringify([peer, msgId]), true);
  }

  public accept(params: { upsertType: string; msg: RawInboundMessage }): IntakeDecision {
    if (params.upsertType !== "notify") {
      return { ok: false, reason: "not_notify" };
    }

    const key = params.msg.key;
    const chatId = key?.remoteJid ?? null;
    const msgId = key?.id ?? null;

    if (!chatId || !msgId) {
      return { ok: false, reason: "missing_key" };
    }

    if (!params.msg.message) {
      return { ok: false, reason: "empty_message" };
    }

    // Note: On Baileys proto.Message instances, `protocolMessage` exists on the prototype as `null`.
    // Check `!= null` instead of `"protocolMessage" in msg.message`!
    const protoField = params.msg.message.protocolMessage;
    if (protoField != null) {
      const hasEditedInner =
        typeof protoField === "object" &&
        (protoField as Record<string, unknown>).editedMessage != null;
      if (!hasEditedInner) {
        return { ok: false, reason: "empty_message" };
      }
    }

    if (isIgnoredChatJid(chatId)) {
      return { ok: false, reason: "ignored_chat" };
    }

    if (this.selfOnly) {
      // Mode Self-Only: hanya proses pesan yang dikirim oleh akun sendiri (fromMe === true) di chat mana pun.
      // Semua pesan orang lain diabaikan 100% secara senyap tanpa whitelist/grup.
      if (!key?.fromMe) {
        return { ok: false, reason: "not_self" };
      }
      if (
        isGroupJid(chatId) &&
        Boolean(this.isGroupBlacklisted?.(chatId)) &&
        !Boolean(this.canBypassBlacklistedGroup?.(params.msg))
      ) {
        return { ok: false, reason: "group_blacklisted" };
      }
    } else if (isGroupJid(chatId)) {
      const allowedGroup =
        Boolean(this.isGroupWhitelisted?.(chatId)) ||
        Boolean(this.canOwnerBootstrapGroup?.(params.msg));
      if (!allowedGroup) {
        return {
          ok: false,
          reason: this.dmOnly ? "group_disabled" : "group_not_whitelisted",
        };
      }
    }

    const peers = this.peers(chatId, key?.remoteJidAlt);
    const keys = peers.map(peer => JSON.stringify([peer, msgId]));
    if (keys.some(id => this.botSentIds.has(id))) {
      return { ok: false, reason: "self_echo" };
    }

    if (keys.some(id => this.seenMsgIds.has(id))) {
      return { ok: false, reason: "duplicate" };
    }

    const dualCheck = detectDualUploadChildMessage(params.msg.message);
    if (
      dualCheck.isDualChild ||
      (dualCheck.parentMsgId !== null && peers.some(peer => this.seenNonAlbumParentIds.has(JSON.stringify([peer, dualCheck.parentMsgId]))))
    ) {
      for (const id of keys) this.seenMsgIds.set(id, true);
      return { ok: false, reason: "duplicate" };
    }

    const msgTsMs = parseTimestampMs(params.msg.messageTimestamp);
    if (msgTsMs !== null && msgTsMs < this.botStartedAtMs - this.clockSkewGraceMs) {
      return { ok: false, reason: "stale" };
    }

    for (const id of keys) this.seenMsgIds.set(id, true);
    if (params.msg.message.albumMessage == null) {
      for (const id of keys) this.seenNonAlbumParentIds.set(id, true);
    }
    return { ok: true };
  }
}
