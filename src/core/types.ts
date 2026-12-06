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
  readonly messageTimestamp?: number | string | { low: number; high?: number; unsigned?: boolean; toNumber?: () => number } | null;
  readonly message?: Record<string, unknown> | null;
}

export interface QuotedContext {
  readonly stanzaId: string | null;
  readonly senderId: string | null;
  readonly text: string;
  readonly rawMessage: Record<string, unknown>;
}

export interface MessageResponder {
  reply(chatId: string, text: string, quotedRaw?: RawInboundMessage): Promise<string | undefined>;
  react(chatId: string, key: RawMessageKey, emoji: string): Promise<void>;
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
  readonly isOwner: boolean;
  readonly isWhitelisted: boolean;
  readonly text: string;
  readonly quoted: QuotedContext | null;
  readonly mentions: readonly string[];
  reply(text: string): Promise<string | undefined>;
  react(emoji: string): Promise<void>;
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
