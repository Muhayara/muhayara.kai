import type { ViewOnceMediaDescriptor } from "../services/media/view-once.js";

export type Permission = "everyone" | "whitelist" | "owner";
export type Category = "general" | "owner" | "tools" | "ai" | "media" | "downloader" | "group";

export interface RawMessageKey {
  readonly id?: string | null;
  readonly remoteJid?: string | null;
  readonly remoteJidAlt?: string | null;
  readonly participant?: string | null;
  readonly participantAlt?: string | null;
  readonly senderPn?: string | null;
  readonly fromMe?: boolean | null;
}

export interface RawInboundMessage {
  readonly key?: RawMessageKey | null;
  readonly pushName?: string | null;
  readonly messageTimestamp?:
    | number
    | string
    | { low: number; high?: number; unsigned?: boolean; toNumber?: () => number }
    | null;
  readonly message?: Record<string, unknown> | null;
}

export type InboundMediaKind = "image" | "video" | "sticker" | "audio" | "document";

export interface InboundMediaDescriptor {
  readonly kind: InboundMediaKind;
  readonly mimetype: string;
  readonly fileName: string | null;
  readonly fileLengthBytes: number | null;
  readonly seconds: number | null;
  readonly isAnimated: boolean;
  readonly rawMediaMessage: Record<string, unknown>;
  readonly pairedAudioMessage?: Record<string, unknown> | null;
}

export interface QuotedContext {
  readonly stanzaId: string | null;
  readonly senderId: string | null;
  readonly text: string;
  readonly rawMessage: Record<string, unknown>;
  readonly media?: InboundMediaDescriptor | null;
  readonly viewOnceMedia?: ViewOnceMediaDescriptor | null;
}

export type OutboundMediaPayload =
  | {
      readonly kind: "image";
      readonly filePath: string;
      readonly caption?: string;
      readonly mimetype?: string;
    }
  | {
      readonly kind: "video";
      readonly filePath: string;
      readonly caption?: string;
      readonly mimetype?: string;
      readonly gifPlayback?: boolean;
    }
  | {
      readonly kind: "audio";
      readonly filePath: string;
      readonly mimetype?: string;
      readonly fileName?: string;
      readonly ptt?: boolean;
    }
  | {
      readonly kind: "document";
      readonly filePath: string;
      readonly fileName: string;
      readonly mimetype: string;
      readonly caption?: string;
    }
  | {
      readonly kind: "sticker";
      readonly filePath: string;
      readonly isAnimated?: boolean;
    };

export interface SoundStickerOutboundPayload {
  readonly stickerFilePath: string;
  readonly audioFilePath: string;
  readonly audioSeconds?: number;
  readonly isAnimated?: boolean;
}

export interface DownloadedInboundMedia {
  readonly filePath: string;
  cleanup(): void;
}

export interface MessageResponder {
  reply(chatId: string, text: string, quotedRaw?: RawInboundMessage): Promise<string | undefined>;
  react(chatId: string, key: RawMessageKey, emoji: string): Promise<void>;
  sendMedia?(
    chatId: string,
    media: OutboundMediaPayload,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined>;
  downloadMedia?(
    media: InboundMediaDescriptor,
    maxBytes?: number,
  ): Promise<DownloadedInboundMedia>;
  sendSoundSticker?(
    chatId: string,
    payload: SoundStickerOutboundPayload,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined>;
  getCachedSentMessage?(id: string | undefined | null): unknown;
}

/**
 * Clean context passed to commands — never exposes raw WASocket directly.
 */
export interface BotContext {
  readonly raw: RawInboundMessage;
  readonly msgId: string;
  readonly chatId: string;
  readonly senderId: string;
  readonly senderPn: string | null;
  readonly senderLid: string | null;
  readonly pushName: string;
  readonly isGroup: boolean;
  readonly isWhitelistedGroup?: boolean;
  readonly isOwner: boolean;
  readonly isWhitelisted: boolean;
  readonly text: string;
  readonly media?: InboundMediaDescriptor | null;
  readonly viewOnceMedia?: ViewOnceMediaDescriptor | null;
  readonly quoted: QuotedContext | null;
  readonly mentions: readonly string[];
  reply(text: string): Promise<string | undefined>;
  react(emoji: string): Promise<void>;
  sendMedia(media: OutboundMediaPayload): Promise<string | undefined>;
  sendMediaTo?(targetChatId: string, media: OutboundMediaPayload): Promise<string | undefined>;
  downloadMedia?(
    target: InboundMediaDescriptor,
    maxBytes?: number,
  ): Promise<DownloadedInboundMedia>;
  sendSoundSticker?(payload: SoundStickerOutboundPayload): Promise<string | undefined>;
}

export interface Command {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly category: Category;
  readonly description: string;
  readonly usage?: string;
  readonly permission?: Permission;
  readonly cooldownMs?: number;
  run(ctx: BotContext, args: readonly string[], rawArgs: string): Promise<void>;
}
