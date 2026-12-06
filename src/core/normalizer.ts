import type { BotDatabase } from "../services/db/store.js";
import {
  isGroupJid,
  isLidJid,
  isPnJid,
  jidToDigits,
  normalizeUserJid,
  toPnJid,
} from "../utils/jid.js";
import type { BotContext, MessageResponder, QuotedContext, RawInboundMessage } from "./types.js";

const WRAPPER_KEYS = [
  "deviceSentMessage",
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
  "protocolMessage",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export function unwrapMessageObject(raw: Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  let current = asRecord(raw);
  for (let depth = 0; depth < 6 && current; depth++) {
    let advanced = false;
    for (const key of WRAPPER_KEYS) {
      const wrapper = asRecord(current[key]);
      if (!wrapper) continue;
      const inner =
        asRecord(wrapper.message) ??
        asRecord(wrapper.editedMessage) ??
        (key === "protocolMessage" ? null : wrapper);
      if (inner && inner !== current) {
        current = inner;
        advanced = true;
        break;
      }
    }
    if (!advanced) break;
  }
  return current;
}

export function extractTextFromMessage(unwrapped: Record<string, unknown> | null): {
  text: string;
  contextInfo: Record<string, unknown> | null;
} {
  if (!unwrapped) {
    return { text: "", contextInfo: null };
  }

  // Note: On Baileys proto.Message instances, `conversation` defaults to `""` on the prototype!
  // Only return early when `conversation` is non-empty so `extendedTextMessage` is not shadowed.
  if (typeof unwrapped.conversation === "string" && unwrapped.conversation.length > 0) {
    return { text: unwrapped.conversation, contextInfo: null };
  }

  const ext = asRecord(unwrapped.extendedTextMessage);
  if (ext && typeof ext.text === "string" && ext.text.length > 0) {
    return { text: ext.text, contextInfo: asRecord(ext.contextInfo) };
  }

  for (const mediaKey of ["imageMessage", "videoMessage", "documentMessage"] as const) {
    const media = asRecord(unwrapped[mediaKey]);
    if (media) {
      const caption = typeof media.caption === "string" ? media.caption : "";
      return { text: caption, contextInfo: asRecord(media.contextInfo) };
    }
  }

  return { text: "", contextInfo: null };
}

export interface NormalizeMessageParams {
  readonly msg: RawInboundMessage;
  readonly ownerNumbers: readonly string[];
  readonly ownerLids?: ReadonlySet<string>;
  readonly store: BotDatabase;
  readonly lidToPnLookup?: (lid: string) => string | null | undefined;
  readonly responder: MessageResponder;
}

export function normalizeInboundMessage(params: NormalizeMessageParams): BotContext | null {
  const key = params.msg.key;
  const rawChatId = key?.remoteJid ?? null;
  const msgId = key?.id ?? null;
  if (!rawChatId || !msgId) return null;

  const isGroup = isGroupJid(rawChatId);
  const chatId = isGroup ? rawChatId : (normalizeUserJid(rawChatId) ?? rawChatId);

  const unwrapped = unwrapMessageObject(params.msg.message);
  if (!unwrapped) return null;

  const { text, contextInfo } = extractTextFromMessage(unwrapped);

  // Collect candidate identifiers for sender (supporting Baileys v7 alt fields + LID mappings)
  const rawPrimary = isGroup ? key?.participant : key?.remoteJid;
  const rawAlt = isGroup ? key?.participantAlt : key?.remoteJidAlt;
  const candidates = [rawPrimary, rawAlt, key?.senderPn].map((c) => normalizeUserJid(c)).filter(Boolean) as string[];

  let senderPn: string | null = candidates.find((c) => isPnJid(c)) ?? null;
  let senderLid: string | null = candidates.find((c) => isLidJid(c)) ?? null;

  if (senderLid && !senderPn) {
    const fromLive = params.lidToPnLookup?.(senderLid);
    const normalizedLive = fromLive ? toPnJid(fromLive) : null;
    if (normalizedLive) {
      senderPn = normalizedLive;
      params.store.upsertJidMapping(senderLid, normalizedLive);
    } else {
      senderPn = params.store.getPnForLid(senderLid);
    }
  } else if (senderLid && senderPn) {
    params.store.upsertJidMapping(senderLid, senderPn);
  } else if (senderPn && !senderLid) {
    senderLid = params.store.getLidForPn(senderPn);
  }

  const senderId = senderPn ?? senderLid ?? (normalizeUserJid(rawPrimary) ?? chatId);
  const senderDigits = senderPn ? jidToDigits(senderPn) : "";

  const isFromMe = Boolean(key?.fromMe);
  const isOwnerByPn = senderDigits.length > 0 && params.ownerNumbers.includes(senderDigits);
  const isOwnerByLid = Boolean(senderLid && params.ownerLids?.has(senderLid));
  const isOwner = isFromMe || isOwnerByPn || isOwnerByLid;
  const isWhitelisted = isOwner || params.store.isUserWhitelisted({ pn: senderPn, lid: senderLid });

  const mentionedRaw = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
  const mentions = mentionedRaw
    .filter((item): item is string => typeof item === "string")
    .map((jid) => normalizeUserJid(jid) ?? jid);

  let quoted: QuotedContext | null = null;
  const rawQuoted = unwrapMessageObject(asRecord(contextInfo?.quotedMessage));
  if (rawQuoted) {
    const quotedExtracted = extractTextFromMessage(rawQuoted);
    const stanzaId = typeof contextInfo?.stanzaId === "string" ? contextInfo.stanzaId : null;
    const qParticipant =
      typeof contextInfo?.participant === "string" ? normalizeUserJid(contextInfo.participant) : null;
    quoted = {
      stanzaId,
      senderId: qParticipant,
      text: quotedExtracted.text,
      rawMessage: rawQuoted,
    };
  }

  const pushName = (params.msg.pushName ?? "").trim() || (senderDigits || "User");

  return {
    raw: params.msg,
    msgId,
    chatId,
    senderId,
    senderPn,
    senderLid,
    pushName,
    isGroup,
    isOwner,
    isWhitelisted,
    text: text.trim(),
    quoted,
    mentions,
    reply: (replyText: string) => params.responder.reply(chatId, replyText, params.msg),
    react: (emoji: string) => params.responder.react(chatId, key ?? { id: msgId, remoteJid: chatId }, emoji),
    sendMedia: (media) =>
      params.responder.sendMedia
        ? params.responder.sendMedia(chatId, media, params.msg)
        : Promise.resolve(undefined),
  };
}
