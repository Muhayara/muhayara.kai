import type { DeliveryStatus } from "./delivery.js";
import type { ViewOnceMediaDescriptor } from "../services/media/view-once.js";

export const DEFAULT_MAX_INBOUND_MEDIA_BYTES = 35 * 1024 * 1024;

export type Permission = "everyone" | "whitelist" | "admin" | "owner";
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
  readonly senderName?: string | null;
  readonly isOwner?: boolean;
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

export interface GroupParticipantSummary {
  readonly id: string;
  readonly pn: string | null;
  readonly lid: string | null;
  readonly isAdmin: boolean;
  readonly isSuperAdmin: boolean;
}

export interface GroupMetadataSnapshot {
  readonly jid: string;
  readonly subject: string;
  readonly description: string;
  readonly isAnnounce: boolean;
  readonly isLocked: boolean;
  readonly participants: readonly GroupParticipantSummary[];
}

export type GroupParticipantsAction = "add" | "remove" | "promote" | "demote";
export type GroupSettingAction = "announcement" | "not_announcement" | "locked" | "unlocked";

export interface ResolvedGroupTarget {
  readonly participantId: string;
  readonly mentionTag: string;
  readonly pn: string | null;
  readonly lid: string | null;
  readonly isAdmin: boolean;
  readonly isSuperAdmin: boolean;
  readonly isOwner: boolean;
  readonly isBotSelf: boolean;
}

export interface GroupContextOperations {
  getMetadata(forceRefresh?: boolean): Promise<GroupMetadataSnapshot | null>;
  isSenderAdmin(): Promise<boolean>;
  isBotAdmin(): Promise<boolean>;
  isBotMessage(stanzaId: string | null | undefined, senderId?: string | null): Promise<boolean>;
  resolveTargetMember(rawTarget?: string): Promise<ResolvedGroupTarget | null>;
  getInviteCode?(): Promise<string | null>;
  revokeInviteCode?(): Promise<string | null>;
  updateParticipant(participant: string, action: GroupParticipantsAction): Promise<string>;
  updateSettings(setting: GroupSettingAction): Promise<void>;
  deleteMessage(targetKey: RawMessageKey): Promise<DeliveryStatus>;
}

export interface MessageResponder {
  reply(chatId: string, text: string, quotedRaw?: RawInboundMessage, options?: { linkPreview: false }): Promise<string | undefined>;
  replyWithMentions?(
    chatId: string,
    text: string,
    mentions: readonly string[],
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined>;
  react(chatId: string, key: RawMessageKey, emoji: string): Promise<void>;
  deleteMessage?(chatId: string, key: RawMessageKey): Promise<DeliveryStatus>;
  sendMedia?(
    chatId: string,
    media: OutboundMediaPayload,
    quotedRaw?: RawInboundMessage,
    options?: { requireAck: boolean },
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
  getProfilePictureUrl?(jid: string): Promise<string | null>;
  getCachedSentMessage?(id: string | undefined | null, chatId: string): unknown;
}

/**
 * Clean context passed to commands — never exposes raw WASocket directly.
 */
export interface BotContext {
  /** Waktu event messages.upsert menurut performance.now(). */
  readonly receivedAtMonotonicMs?: number;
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
  readonly group?: GroupContextOperations;
  reply(text: string, options?: { linkPreview: false }): Promise<string | undefined>;
  replyWithMentions?(
    text: string,
    mentions: readonly string[],
    options?: { readonly quoted?: boolean },
  ): Promise<string | undefined>;
  react(emoji: string): Promise<void>;
  sendMedia(media: OutboundMediaPayload, options?: { requireAck: boolean }): Promise<string | undefined>;
  sendMediaTo?(targetChatId: string, media: OutboundMediaPayload, options?: { requireAck: boolean }): Promise<string | undefined>;
  downloadMedia?(
    target: InboundMediaDescriptor,
    maxBytes?: number,
  ): Promise<DownloadedInboundMedia>;
  sendSoundSticker?(payload: SoundStickerOutboundPayload): Promise<string | undefined>;
  getProfilePictureUrl?(jid: string): Promise<string | null>;
  resolveDisplayName?(targetJid: string, chatId?: string): Promise<string | null>;
  isOwnerJid?(targetJid: string, chatId?: string): Promise<boolean>;
}

export interface DraftGuard {
  readonly signal?: AbortSignal;
  readonly current?: () => boolean;
}

export interface Command {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly category: Category;
  readonly description: string;
  readonly usage?: string;
  readonly permission?: Permission;
  readonly groupOnly?: boolean;
  readonly cooldownMs?: number;
  // Called synchronously before preflight. A queued operation belongs to this draft only.
  captureDraft?(ctx: BotContext, args: readonly string[]): DraftGuard | string | undefined;
  run(ctx: BotContext, args: readonly string[], rawArgs: string): Promise<void>;
}
