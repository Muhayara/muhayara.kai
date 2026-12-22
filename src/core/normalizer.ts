import { measure } from "../services/health/command-perf.js";
import type { BotDatabase } from "../services/db/store.js";
import {
  extractViewOnceMedia,
  resolveQuotedViewOnceMedia,
  type ViewOnceCache,
} from "../services/media/view-once.js";
import {
  isGroupJid,
  isLidJid,
  isPnJid,
  jidToDigits,
  normalizeUserJid,
  toPnJid,
} from "../utils/jid.js";
import type {
  BotContext,
  GroupContextOperations,
  InboundMediaDescriptor,
  MessageResponder,
  QuotedContext,
  RawInboundMessage,
} from "./types.js";

const WRAPPER_KEYS = [
  "deviceSentMessage",
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "editedMessage",
  "groupMentionedMessage",
  "audioStickerMessage",
  "associatedChildMessage",
  "limitSharingMessage",
  "botForwardedMessage",
  "groupStatusMessage",
  "groupStatusMessageV2",
  "protocolMessage",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function toSafeNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  if (typeof value === "object" && value !== null) {
    const rec = value as { toNumber?: () => number; low?: number };
    if (typeof rec.toNumber === "function") return rec.toNumber();
    if (typeof rec.low === "number") return rec.low;
  }
  return null;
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

export function extractMediaFromMessage(
  unwrapped: Record<string, unknown> | null,
): InboundMediaDescriptor | null {
  if (!unwrapped) return null;

  const img = asRecord(unwrapped.imageMessage);
  if (img && (img.mediaKey || img.directPath || img.url)) {
    return {
      kind: "image",
      mimetype: typeof img.mimetype === "string" && img.mimetype ? img.mimetype : "image/jpeg",
      fileName: null,
      fileLengthBytes: toSafeNumber(img.fileLength),
      seconds: null,
      isAnimated: false,
      rawMediaMessage: img,
    };
  }

  const vid = asRecord(unwrapped.videoMessage) ?? asRecord(unwrapped.ptvMessage);
  if (vid && (vid.mediaKey || vid.directPath || vid.url)) {
    return {
      kind: "video",
      mimetype: typeof vid.mimetype === "string" && vid.mimetype ? vid.mimetype : "video/mp4",
      fileName: null,
      fileLengthBytes: toSafeNumber(vid.fileLength),
      seconds: toSafeNumber(vid.seconds),
      isAnimated: true,
      rawMediaMessage: vid,
    };
  }

  const stk = asRecord(unwrapped.stickerMessage);
  if (stk && (stk.mediaKey || stk.directPath || stk.url)) {
    const audio = asRecord(stk.audioMessage) ?? asRecord(unwrapped.audioMessage);
    const pairedAudio = audio && (audio.mediaKey || audio.directPath || audio.url) ? audio : null;
    return {
      kind: "sticker",
      mimetype: typeof stk.mimetype === "string" && stk.mimetype ? stk.mimetype : "image/webp",
      fileName: null,
      fileLengthBytes: toSafeNumber(stk.fileLength),
      seconds: pairedAudio ? toSafeNumber(pairedAudio.seconds) : null,
      isAnimated: Boolean(stk.isAnimated),
      rawMediaMessage: stk,
      pairedAudioMessage: pairedAudio,
    };
  }

  const aud = asRecord(unwrapped.audioMessage);
  if (aud && (aud.mediaKey || aud.directPath || aud.url)) {
    return {
      kind: "audio",
      mimetype: typeof aud.mimetype === "string" && aud.mimetype ? aud.mimetype : "audio/ogg; codecs=opus",
      fileName: null,
      fileLengthBytes: toSafeNumber(aud.fileLength),
      seconds: toSafeNumber(aud.seconds),
      isAnimated: false,
      rawMediaMessage: aud,
    };
  }

  const doc = asRecord(unwrapped.documentMessage);
  if (doc && (doc.mediaKey || doc.directPath || doc.url)) {
    return {
      kind: "document",
      mimetype:
        typeof doc.mimetype === "string" && doc.mimetype
          ? doc.mimetype
          : "application/octet-stream",
      fileName: typeof doc.fileName === "string" ? doc.fileName : null,
      fileLengthBytes: toSafeNumber(doc.fileLength),
      seconds: null,
      isAnimated: false,
      rawMediaMessage: doc,
    };
  }

  return null;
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

  for (const mediaKey of ["imageMessage", "videoMessage", "documentMessage", "stickerMessage", "audioMessage"] as const) {
    const media = asRecord(unwrapped[mediaKey]);
    if (media) {
      const caption = typeof media.caption === "string" ? media.caption : "";
      return { text: caption, contextInfo: asRecord(media.contextInfo) };
    }
  }

  return { text: "", contextInfo: null };
}

export interface NormalizeMessageParams {
  /** Waktu event messages.upsert menurut performance.now(). */
  readonly receivedAtMonotonicMs?: number;
  readonly msg: RawInboundMessage;
  readonly ownerNumbers: readonly string[];
  readonly ownerLids?: ReadonlySet<string>;
  readonly botSelfJid?: string | null;
  readonly botSelfLid?: string | null;
  readonly botSelfName?: string | null;
  readonly store: BotDatabase;
  readonly viewOnceCache?: ViewOnceCache;
  readonly lidToPnLookup?: (lid: string) => string | null | undefined;
  readonly responder: MessageResponder;
  readonly resolveDisplayName?: (targetJid: string, chatId?: string) => Promise<string | null>;
  readonly isOwnerJid?: (targetJid: string, chatId?: string) => Promise<boolean>;
  readonly getRecentSoundSticker?: (chatId: string, id: string) => InboundMediaDescriptor | undefined;
  readonly createGroupOperations?: (params: {
    readonly groupJid: string;
    readonly senderPn: string | null;
    readonly senderLid: string | null;
    readonly mentions: readonly string[];
    readonly quoted: QuotedContext | null;
  }) => GroupContextOperations;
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
  const inboundMedia = extractMediaFromMessage(unwrapped);
  const directViewOnce = extractViewOnceMedia(params.msg.message);

  const isFromMe = Boolean(key?.fromMe);

  // Collect candidate identifiers for sender (supporting Baileys v7 alt fields + LID mappings).
  // Pada DM (1-on-1), key.remoteJid adalah JID lawan chat, BUKAN pengirim;
  // saat fromMe === true gunakan identitas akun bot sendiri agar tidak tertukar dengan lawan chat.
  const rawPrimary = isFromMe
    ? (params.botSelfJid ?? params.botSelfLid ?? (isGroup ? key?.participant : undefined))
    : (isGroup ? key?.participant : key?.remoteJid);
  const rawAlt = isFromMe
    ? (params.botSelfLid ?? params.botSelfJid ?? (isGroup ? key?.participantAlt : undefined))
    : (isGroup ? key?.participantAlt : key?.remoteJidAlt);
  const rawCandidates = isFromMe
    ? [
        params.botSelfJid,
        params.botSelfLid,
        isGroup ? key?.participant : undefined,
        isGroup ? key?.participantAlt : undefined,
      ]
    : [rawPrimary, rawAlt, key?.senderPn];
  const candidates = rawCandidates.map((c) => normalizeUserJid(c)).filter(Boolean) as string[];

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

  const isOwnerByPn = senderDigits.length > 0 && params.ownerNumbers.includes(senderDigits);
  const isOwnerByLid = Boolean(senderLid && params.ownerLids?.has(senderLid));
  const isOwner = isFromMe || isOwnerByPn || isOwnerByLid;
  const isWhitelistedGroup = isGroup && params.store.isGroupWhitelisted(chatId);
  const isWhitelisted =
    isOwner ||
    isWhitelistedGroup ||
    params.store.isUserWhitelisted({ pn: senderPn, lid: senderLid });

  const mentionedRaw = Array.isArray(contextInfo?.mentionedJid) ? contextInfo.mentionedJid : [];
  const mentions = mentionedRaw
    .filter((item): item is string => typeof item === "string")
    .map((jid) => normalizeUserJid(jid) ?? jid);

  let quoted: QuotedContext | null = null;
  const rawQuotedOriginal = asRecord(contextInfo?.quotedMessage);
  const rawQuoted = unwrapMessageObject(rawQuotedOriginal);
  const stanzaId = typeof contextInfo?.stanzaId === "string" ? contextInfo.stanzaId : null;
  const quotedViewOnce = resolveQuotedViewOnceMedia({
    chatId,
    rawQuotedMessage: rawQuotedOriginal,
    stanzaId,
    cache: params.viewOnceCache,
  });

  if (rawQuoted || quotedViewOnce) {
    const quotedExtracted = extractTextFromMessage(rawQuoted);
    let quotedMedia = extractMediaFromMessage(rawQuoted);
    if (
      stanzaId &&
      asRecord(rawQuoted?.stickerMessage) &&
      (!quotedMedia?.pairedAudioMessage?.mediaKey || !quotedMedia.rawMediaMessage.mediaKey)
    ) {
      const cachedSent = unwrapMessageObject(
        asRecord(params.responder.getCachedSentMessage?.(stanzaId, chatId)),
      );
      const cachedMedia = params.getRecentSoundSticker?.(chatId, stanzaId) ?? extractMediaFromMessage(cachedSent);
      if (cachedMedia?.kind === "sticker" && cachedMedia.pairedAudioMessage) {
        // The quote can omit both field 26 and the sticker's download fields.
        quotedMedia = cachedMedia;
      }
    }
    const qParticipant =
      typeof contextInfo?.participant === "string" ? normalizeUserJid(contextInfo.participant) : null;
    let qResolvedSenderId = qParticipant;
    if (qParticipant && isLidJid(qParticipant)) {
      const fromStore = params.store.getPnForLid(qParticipant);
      const fromLive = !fromStore ? params.lidToPnLookup?.(qParticipant) : null;
      const mappedPn = fromStore ?? (fromLive ? toPnJid(fromLive) : null);
      if (mappedPn) {
        if (!fromStore) {
          params.store.upsertJidMapping(qParticipant, mappedPn);
        }
        qResolvedSenderId = mappedPn;
      }
    }
    const qProfileName = qParticipant
      ? (params.store.getProfileName(qParticipant) ??
          (qResolvedSenderId && qResolvedSenderId !== qParticipant
            ? params.store.getProfileName(qResolvedSenderId)
            : null))
      : null;
    const qDigits =
      qResolvedSenderId && isPnJid(qResolvedSenderId) ? jidToDigits(qResolvedSenderId) : "";
    const qIsOwnerByPn = qDigits.length > 0 && params.ownerNumbers.includes(qDigits);
    const qIsOwnerByLid = Boolean(
      (qParticipant && isLidJid(qParticipant) && params.ownerLids?.has(qParticipant)) ||
        (qResolvedSenderId &&
          isLidJid(qResolvedSenderId) &&
          params.ownerLids?.has(qResolvedSenderId)),
    );
    quoted = {
      stanzaId,
      senderId: qResolvedSenderId,
      senderName: qProfileName,
      isOwner: qIsOwnerByPn || qIsOwnerByLid,
      text: quotedExtracted.text,
      rawMessage: rawQuoted ?? {},
      media: quotedMedia,
      viewOnceMedia: quotedViewOnce,
    };
  }

  const isNumericOnlyName = (val: string): boolean => /^\+?\d{7,}$/.test(val.replace(/[\s-]/g, ""));
  const cleanMsgPushName = (params.msg.pushName ?? "").trim();
  const cleanSelfName = isFromMe ? (params.botSelfName ?? "").trim() : "";
  const storedSenderName =
    params.store.getProfileName(senderId) ??
    (senderLid ? params.store.getProfileName(senderLid) : null) ??
    "";
  const pushName =
    (cleanMsgPushName && !isNumericOnlyName(cleanMsgPushName) ? cleanMsgPushName : "") ||
    (cleanSelfName && !isNumericOnlyName(cleanSelfName) ? cleanSelfName : "") ||
    (storedSenderName && !isNumericOnlyName(storedSenderName) ? storedSenderName : "") ||
    "Pengguna";
  const groupOps =
    isGroup && params.createGroupOperations
      ? params.createGroupOperations({
          groupJid: chatId,
          senderPn,
          senderLid,
          mentions,
          quoted,
        })
      : undefined;

  return {
    raw: params.msg,
    msgId,
    receivedAtMonotonicMs: params.receivedAtMonotonicMs,
    chatId,
    senderId,
    senderPn,
    senderLid,
    pushName,
    isGroup,
    isWhitelistedGroup,
    isOwner,
    isWhitelisted,
    text: text.trim(),
    media: inboundMedia,
    viewOnceMedia: directViewOnce,
    quoted,
    mentions,
    ...(groupOps ? { group: groupOps } : {}),
    reply: (replyText, options) => options
      ? params.responder.reply(chatId, replyText, params.msg, options)
      : params.responder.reply(chatId, replyText, params.msg),
    replyWithMentions: (replyText, mentionJids, options) => {
      const quotedMsg = options?.quoted === false ? undefined : params.msg;
      if (params.responder.replyWithMentions) {
        return params.responder.replyWithMentions(chatId, replyText, mentionJids, quotedMsg);
      }
      return params.responder.reply(chatId, replyText, quotedMsg);
    },
    react: (emoji: string) => params.responder.react(chatId, key ?? { id: msgId, remoteJid: chatId }, emoji),
    sendMedia: (media, options) =>
      params.responder.sendMedia
        ? params.responder.sendMedia(chatId, media, params.msg, options)
        : Promise.resolve(undefined),
    sendMediaTo: (targetChatId, media, options) =>
      params.responder.sendMedia
        ? params.responder.sendMedia(targetChatId, media, undefined, options)
        : Promise.resolve(undefined),
    downloadMedia: (target, maxBytes) => {
      if (!params.responder.downloadMedia) {
        return Promise.reject(new Error("Fitur unduh media masuk belum tersedia di responder."));
      }
      return measure("transfer", () => params.responder.downloadMedia!(target, maxBytes));
    },
    sendSoundSticker: (payload) => {
      if (!params.responder.sendSoundSticker) {
        return Promise.reject(new Error("Fitur Sound Sticker belum diaktifkan."));
      }
      return params.responder.sendSoundSticker(chatId, payload, params.msg);
    },
    getProfilePictureUrl: (jid) =>
      params.responder.getProfilePictureUrl
        ? params.responder.getProfilePictureUrl(jid)
        : Promise.resolve(null),
    ...(params.resolveDisplayName
      ? {
          resolveDisplayName: (targetJid: string, targetChatId?: string) =>
            params.resolveDisplayName!(targetJid, targetChatId ?? chatId),
        }
      : {}),
    ...(params.isOwnerJid
      ? {
          isOwnerJid: (targetJid: string, targetChatId?: string) =>
            params.isOwnerJid!(targetJid, targetChatId ?? chatId),
        }
      : {}),
  };
}
