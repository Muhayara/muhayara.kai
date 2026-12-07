import { LRUCache } from "lru-cache";
import { isGroupJid, isIgnoredChatJid } from "../utils/jid.js";
import type { RawInboundMessage } from "./types.js";

export type IntakeRejectReason =
  | "not_notify"
  | "missing_key"
  | "empty_message"
  | "ignored_chat"
  | "group_disabled"
  | "group_not_whitelisted"
  | "self_echo"
  | "duplicate"
  | "stale";

export type IntakeDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: IntakeRejectReason };

export interface IntakeFilterOptions {
  readonly dmOnly: boolean;
  readonly botStartedAtMs?: number;
  readonly clockSkewGraceMs?: number;
  readonly isGroupWhitelisted?: (groupJid: string) => boolean;
  readonly canOwnerBootstrapGroup?: (msg: RawInboundMessage) => boolean;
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
  private readonly dmOnly: boolean;
  private readonly botStartedAtMs: number;
  private readonly clockSkewGraceMs: number;
  private readonly isGroupWhitelisted?: (groupJid: string) => boolean;
  private readonly canOwnerBootstrapGroup?: (msg: RawInboundMessage) => boolean;
  private readonly seenMsgIds = new LRUCache<string, true>({ max: 2_000, ttl: 1000 * 60 * 15 });
  private readonly botSentIds = new LRUCache<string, true>({ max: 1_000, ttl: 1000 * 60 * 15 });

  constructor(options: IntakeFilterOptions) {
    this.dmOnly = options.dmOnly;
    this.botStartedAtMs = options.botStartedAtMs ?? Date.now();
    this.clockSkewGraceMs = options.clockSkewGraceMs ?? 60_000;
    this.isGroupWhitelisted = options.isGroupWhitelisted;
    this.canOwnerBootstrapGroup = options.canOwnerBootstrapGroup;
  }

  public markBotSent(msgId: string | undefined | null): void {
    if (msgId) {
      this.botSentIds.set(msgId, true);
    }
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

    if (isGroupJid(chatId)) {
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

    if (this.botSentIds.has(msgId)) {
      return { ok: false, reason: "self_echo" };
    }

    if (this.seenMsgIds.has(msgId)) {
      return { ok: false, reason: "duplicate" };
    }

    const msgTsMs = parseTimestampMs(params.msg.messageTimestamp);
    if (msgTsMs !== null && msgTsMs < this.botStartedAtMs - this.clockSkewGraceMs) {
      return { ok: false, reason: "stale" };
    }

    this.seenMsgIds.set(msgId, true);
    return { ok: true };
  }
}
