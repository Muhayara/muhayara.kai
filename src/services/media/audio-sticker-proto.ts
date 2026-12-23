import crypto from "node:crypto";
import { prepareWAMessageMedia, proto, type WASocket } from "@whiskeysockets/baileys";
import type { Logger } from "pino";

/**
 * WhatsApp Beta Sound Sticker Wire Format:
 * - On `proto.Message.StickerMessage`:
 *   - field 24 (wire type 0 => tag 192): `premium` (uint32, default 0)
 *   - field 25 (wire type 2 => tag 202): `emojis` (string, default "🔊")
 *   - field 26 (wire type 2 => tag 210): embedded `AudioMessage` (`audio/ogg; codecs=opus`, `ptt: false`)
 * - On `proto.Message`:
 *   - field 134 (wire type 2 => tag 1074): `audioStickerMessage` (`FutureProofMessage`
 *     wrapping `{ message: { stickerMessage } }`).
 *
 * Patching is strictly opt-in (`ensureSoundStickerProtoPatched()`) and is a byte-for-byte no-op
 * on every regular message that does not carry `audioStickerMessage`.
 */

const STICKER_PREMIUM_FIELD_NUMBER = 24;
const STICKER_PREMIUM_WIRE_TAG = (STICKER_PREMIUM_FIELD_NUMBER << 3) | 0; // 192

const STICKER_EMOJIS_FIELD_NUMBER = 25;
const STICKER_EMOJIS_WIRE_TAG = (STICKER_EMOJIS_FIELD_NUMBER << 3) | 2; // 202

const STICKER_AUDIO_FIELD_NUMBER = 26;
const STICKER_AUDIO_WIRE_TAG = (STICKER_AUDIO_FIELD_NUMBER << 3) | 2; // 210

const MESSAGE_AUDIO_STICKER_FIELD_NUMBER = 134;
const MESSAGE_AUDIO_STICKER_WIRE_TAG = (MESSAGE_AUDIO_STICKER_FIELD_NUMBER << 3) | 2; // 1074

interface ProtoWriterLike {
  uint32(value: number): ProtoWriterLike;
  string(value: string): ProtoWriterLike;
  fork(): ProtoWriterLike;
  ldelim(): ProtoWriterLike;
  finish(): Uint8Array;
}

interface ProtoReaderLike {
  buf: Uint8Array;
  pos: number;
  len: number;
}

export interface StickerMessageWithAudio extends proto.Message.IStickerMessage {
  premium?: number | null;
  emojis?: string | null;
  audioMessage?: proto.Message.IAudioMessage | null;
}

export interface MessageWithAudioSticker extends proto.IMessage {
  audioStickerMessage?: proto.Message.IFutureProofMessage | null;
}

const PATCHED_FLAG = Symbol.for("muhayara.kai.audioStickerPatched");

function extractRawReaderSlice(
  readerOrBuf: ProtoReaderLike | Uint8Array,
  length?: number,
): Uint8Array | null {
  if (readerOrBuf instanceof Uint8Array) {
    return length !== undefined ? readerOrBuf.subarray(0, length) : readerOrBuf;
  }
  if (readerOrBuf && typeof readerOrBuf === "object" && "buf" in readerOrBuf) {
    const endPos =
      length === undefined
        ? readerOrBuf.len
        : Math.min(readerOrBuf.len, readerOrBuf.pos + length);
    return readerOrBuf.buf.subarray(readerOrBuf.pos, endPos);
  }
  return null;
}

export function ensureSoundStickerProtoPatched(protoRoot: typeof proto = proto): void {
  const M = protoRoot.Message as typeof proto.Message & {
    [PATCHED_FLAG]?: boolean;
  };
  if (!M || M[PATCHED_FLAG]) return;

  // 1. Patch StickerMessage.encode & StickerMessage.decode for fields 24 (premium), 25 (emojis), 26 (audioMessage)
  const StickerCodec = M.StickerMessage as unknown as {
    encode(message: StickerMessageWithAudio, writer?: ProtoWriterLike, depth?: number): ProtoWriterLike;
    decode(
      reader: ProtoReaderLike | Uint8Array,
      length?: number,
      endTag?: number,
      depth?: number,
    ): StickerMessageWithAudio;
  };

  const origStickerEncode = StickerCodec.encode;
  StickerCodec.encode = function (
    message: StickerMessageWithAudio,
    writer?: ProtoWriterLike,
    depth?: number,
  ): ProtoWriterLike {
    const hasEmbeddedAudio =
      Boolean(message?.audioMessage) &&
      Object.prototype.hasOwnProperty.call(message, "audioMessage");
    const hasCustomPremium =
      message != null && Object.prototype.hasOwnProperty.call(message, "premium");
    const hasCustomEmojis =
      message != null && Object.prototype.hasOwnProperty.call(message, "emojis");

    const embeddedAudio = hasEmbeddedAudio ? message.audioMessage : null;
    const savedPremium = hasCustomPremium ? message.premium : undefined;
    const savedEmojis = hasCustomEmojis ? message.emojis : undefined;

    if (hasEmbeddedAudio) delete message.audioMessage;
    if (hasCustomPremium) delete message.premium;
    if (hasCustomEmojis) delete message.emojis;

    const w = origStickerEncode.call(this, message, writer, depth);

    if (hasCustomPremium) message.premium = savedPremium;
    if (hasCustomEmojis) message.emojis = savedEmojis;
    if (embeddedAudio) message.audioMessage = embeddedAudio;

    if (embeddedAudio) {
      const premiumVal = typeof savedPremium === "number" ? savedPremium : 0;
      const emojisVal =
        typeof savedEmojis === "string" && savedEmojis.length > 0 ? savedEmojis : "🔊";

      w.uint32(STICKER_PREMIUM_WIRE_TAG).uint32(premiumVal >>> 0);
      w.uint32(STICKER_EMOJIS_WIRE_TAG).string(emojisVal);

      const AudioCodec = M.AudioMessage as unknown as {
        encode(
          msg: proto.Message.IAudioMessage,
          w: ProtoWriterLike,
          d?: number,
        ): ProtoWriterLike;
      };
      AudioCodec.encode(
        embeddedAudio,
        w.uint32(STICKER_AUDIO_WIRE_TAG).fork(),
        (depth ?? 0) + 1,
      ).ldelim();
    }

    return w;
  };

  const origStickerDecode = StickerCodec.decode;
  StickerCodec.decode = function (
    readerOrBuf: ProtoReaderLike | Uint8Array,
    length?: number,
    endTag?: number,
    depth?: number,
  ): StickerMessageWithAudio {
    const rawSlice = extractRawReaderSlice(readerOrBuf, length);
    const decoded = origStickerDecode.call(this, readerOrBuf, length, endTag, depth);

    if (rawSlice && rawSlice.length > 2) {
      try {
        const premiumVal = scanVarintField(rawSlice, STICKER_PREMIUM_FIELD_NUMBER);
        if (premiumVal !== null) {
          decoded.premium = premiumVal;
        }
        const emojisBytes = scanLengthDelimitedField(rawSlice, STICKER_EMOJIS_FIELD_NUMBER);
        if (emojisBytes) {
          decoded.emojis = Buffer.from(emojisBytes).toString("utf8");
        }
        const embeddedAudioBytes = scanLengthDelimitedField(rawSlice, STICKER_AUDIO_FIELD_NUMBER);
        if (embeddedAudioBytes) {
          decoded.audioMessage = M.AudioMessage.decode(embeddedAudioBytes);
        }
      } catch {
        // Ignore malformed unknown fields cleanly
      }
    }

    return decoded;
  };

  // 2. Patch Message.encode & Message.decode for field 134 (audioStickerMessage: FutureProofMessage)
  const MessageCodec = M as unknown as {
    encode(message: MessageWithAudioSticker, writer?: ProtoWriterLike, depth?: number): ProtoWriterLike;
    decode(
      reader: ProtoReaderLike | Uint8Array,
      length?: number,
      endTag?: number,
      depth?: number,
    ): MessageWithAudioSticker;
  };

  const origMsgEncode = MessageCodec.encode;
  MessageCodec.encode = function (
    message: MessageWithAudioSticker,
    writer?: ProtoWriterLike,
    depth?: number,
  ): ProtoWriterLike {
    const hasAsm =
      Boolean(message?.audioStickerMessage) &&
      Object.prototype.hasOwnProperty.call(message, "audioStickerMessage");
    const asm = hasAsm ? message.audioStickerMessage : null;

    if (!asm) {
      return origMsgEncode.call(this, message, writer, depth);
    }

    const hadTopSticker = Object.prototype.hasOwnProperty.call(message, "stickerMessage");
    const savedTopSticker = hadTopSticker ? message.stickerMessage : undefined;

    if (hadTopSticker) {
      delete message.stickerMessage;
    }
    delete message.audioStickerMessage;

    const w = origMsgEncode.call(this, message, writer, depth);

    message.audioStickerMessage = asm;
    if (hadTopSticker && savedTopSticker !== undefined) {
      message.stickerMessage = savedTopSticker;
    }

    const FpmCodec = M.FutureProofMessage as unknown as {
      encode(
        msg: proto.Message.IFutureProofMessage,
        w: ProtoWriterLike,
        d?: number,
      ): ProtoWriterLike;
    };
    FpmCodec.encode(
      asm,
      w.uint32(MESSAGE_AUDIO_STICKER_WIRE_TAG).fork(),
      (depth ?? 0) + 1,
    ).ldelim();
    return w;
  };

  const origMsgDecode = MessageCodec.decode;
  MessageCodec.decode = function (
    readerOrBuf: ProtoReaderLike | Uint8Array,
    length?: number,
    endTag?: number,
    depth?: number,
  ): MessageWithAudioSticker {
    const rawSlice = extractRawReaderSlice(readerOrBuf, length);
    const decoded = origMsgDecode.call(this, readerOrBuf, length, endTag, depth);

    if (rawSlice && rawSlice.length > 4) {
      try {
        const fpmBytes = scanLengthDelimitedField(rawSlice, MESSAGE_AUDIO_STICKER_FIELD_NUMBER);
        if (fpmBytes) {
          const fpm = M.FutureProofMessage.decode(fpmBytes);
          if (fpm?.message) {
            decoded.audioStickerMessage = fpm;
            if (fpm.message.stickerMessage && !decoded.stickerMessage) {
              decoded.stickerMessage = fpm.message.stickerMessage;
            }
          }
        }
      } catch {
        // Ignore malformed custom fields
      }
    }

    return decoded;
  };

  M[PATCHED_FLAG] = true;
}

function readVarint32(buf: Uint8Array, startPos: number): { value: number; nextPos: number } | null {
  let result = 0;
  let shift = 0;
  let pos = startPos;

  while (pos < buf.length && shift < 35) {
    const byte = buf[pos]!;
    pos += 1;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return { value: result, nextPos: pos };
    }
    shift += 7;
  }
  return null;
}

function skipVarint64(buf: Uint8Array, startPos: number): number | null {
  let pos = startPos;
  // Protobuf varints (including uint64 timestamps & 10-byte negative int64s) are at most 10 bytes
  for (let i = 0; i < 10 && pos < buf.length; i++) {
    const byte = buf[pos]!;
    pos += 1;
    if ((byte & 0x80) === 0) {
      return pos;
    }
  }
  return null;
}

function skipWireValue(buf: Uint8Array, pos: number, wireType: number): number | null {
  switch (wireType) {
    case 0:
      return skipVarint64(buf, pos);
    case 1:
      return pos + 8 <= buf.length ? pos + 8 : null;
    case 2: {
      const len = readVarint32(buf, pos);
      if (!len) return null;
      const end = len.nextPos + len.value;
      return end <= buf.length ? end : null;
    }
    case 5:
      return pos + 4 <= buf.length ? pos + 4 : null;
    default:
      return null;
  }
}

export function scanVarintField(buf: Uint8Array, targetFieldNumber: number): number | null {
  let pos = 0;
  while (pos < buf.length) {
    const tagVar = readVarint32(buf, pos);
    if (!tagVar) return null;
    const tag = tagVar.value;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    pos = tagVar.nextPos;

    if (fieldNo === targetFieldNumber && wireType === 0) {
      const valVar = readVarint32(buf, pos);
      return valVar ? valVar.value : null;
    }

    const skipped = skipWireValue(buf, pos, wireType);
    if (skipped === null) return null;
    pos = skipped;
  }
  return null;
}

export function scanLengthDelimitedField(
  buf: Uint8Array,
  targetFieldNumber: number,
): Uint8Array | null {
  let pos = 0;
  while (pos < buf.length) {
    const tagVar = readVarint32(buf, pos);
    if (!tagVar) return null;
    const tag = tagVar.value;
    const fieldNo = Math.floor(tag / 8);
    const wireType = tag & 7;
    pos = tagVar.nextPos;

    if (fieldNo === targetFieldNumber && wireType === 2) {
      const lenVar = readVarint32(buf, pos);
      if (!lenVar) return null;
      const start = lenVar.nextPos;
      const end = start + lenVar.value;
      if (end > buf.length) return null;
      return buf.subarray(start, end);
    }

    const skipped = skipWireValue(buf, pos, wireType);
    if (skipped === null) return null;
    pos = skipped;
  }
  return null;
}

export function buildSoundStickerMessageProto(params: {
  readonly stickerMessage: proto.Message.IStickerMessage;
  readonly audioMessage: proto.Message.IAudioMessage;
  readonly contextInfo?: proto.IContextInfo | null;
  readonly premium?: number;
  readonly emojis?: string;
}): MessageWithAudioSticker {
  ensureSoundStickerProtoPatched();

  const stickerClone = proto.Message.StickerMessage.create({
    ...params.stickerMessage,
    width: params.stickerMessage.width || 512,
    height: params.stickerMessage.height || 512,
    mimetype: params.stickerMessage.mimetype || "image/webp",
    isAnimated: true,
    stickerSentTs: params.stickerMessage.stickerSentTs || Date.now(),
    ...(params.contextInfo ? { contextInfo: params.contextInfo } : {}),
  }) as StickerMessageWithAudio;

  const audioClone = proto.Message.AudioMessage.create({
    ...params.audioMessage,
    mimetype: params.audioMessage.mimetype || "audio/ogg; codecs=opus",
    ptt: false,
  });

  stickerClone.premium = params.premium ?? 0;
  stickerClone.emojis = params.emojis && params.emojis.length > 0 ? params.emojis : "🔊";
  stickerClone.audioMessage = audioClone;

  const innerMessage = proto.Message.create({
    stickerMessage: stickerClone,
  });

  const wrapper = proto.Message.FutureProofMessage.create({
    message: innerMessage,
  });

  // Sertakan `stickerMessage` pada objek JS (otomatis di-strip dari wire oleh encoder field 134 di atas)
  // agar `getMediaType()` & `getMessageType()` internal Baileys v7 mengirim `<message type="media">`
  // dan `<enc mediatype="sticker">` + `deviceSentMessage` secara instan tanpa memicu retry dekripsi.
  const rootMsg = proto.Message.create({
    stickerMessage: stickerClone,
    messageContextInfo: {
      messageSecret: crypto.randomBytes(32),
    },
  }) as MessageWithAudioSticker;
  rootMsg.audioStickerMessage = wrapper;
  return rootMsg;
}

export async function uploadAndBuildSoundSticker(params: {
  readonly sock: WASocket;
  readonly stickerFilePath: string;
  readonly audioFilePath: string;
  readonly audioSeconds?: number;
  readonly isAnimated?: boolean;
  readonly contextInfo?: proto.IContextInfo | null;
  readonly logger: Logger;
}): Promise<MessageWithAudioSticker> {
  ensureSoundStickerProtoPatched();
  const baileysLogger = params.logger.child({ module: "sound-sticker" }, { level: "warn" });

  // Keep the same duration range as the encoder, including clips longer than 10 s.
  const seconds = params.audioSeconds && Number.isFinite(params.audioSeconds)
    ? Math.min(30, Math.max(1, Math.round(params.audioSeconds)))
    : undefined;
  const [stickerMedia, audioMedia] = await Promise.all([
    prepareWAMessageMedia(
      {
        sticker: { url: params.stickerFilePath },
        width: 512,
        height: 512,
        mimetype: "image/webp",
        isAnimated: true,
      },
      {
        upload: params.sock.waUploadToServer,
        logger: baileysLogger as never,
      },
    ),
    prepareWAMessageMedia(
      {
        audio: { url: params.audioFilePath },
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        ...(seconds ? { seconds } : {}),
      },
      {
        upload: params.sock.waUploadToServer,
        logger: baileysLogger as never,
      },
    ),
  ]);

  if (!stickerMedia.stickerMessage) {
    throw new Error("Gagal menyiapkan upload media WebP untuk Sound Sticker.");
  }
  if (!audioMedia.audioMessage) {
    throw new Error("Gagal menyiapkan upload media Opus untuk Sound Sticker.");
  }

  if (seconds) audioMedia.audioMessage.seconds = seconds;
  else if ((audioMedia.audioMessage.seconds ?? 0) > 30) audioMedia.audioMessage.seconds = 30;

  return buildSoundStickerMessageProto({
    stickerMessage: stickerMedia.stickerMessage,
    audioMessage: audioMedia.audioMessage,
    contextInfo: params.contextInfo,
  });
}
