import type { AnyMessageContent, proto, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";
import PQueue from "p-queue";
import type { Logger } from "pino";
import type { IntakeFilter } from "./intake.js";
import type {
  MessageResponder,
  OutboundMediaPayload,
  RawInboundMessage,
  RawMessageKey,
} from "./types.js";

const MAX_TEXT_CHUNK = 3_800;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomJitter(minMs: number, maxMs: number): number {
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

export function splitLongText(text: string, maxLen: number = MAX_TEXT_CHUNK): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf("\n", maxLen);
    if (splitAt < maxLen * 0.5) {
      splitAt = remaining.lastIndexOf(" ", maxLen);
    }
    if (splitAt < maxLen * 0.5) {
      splitAt = maxLen;
    }
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

function toBaileysMediaContent(media: OutboundMediaPayload): AnyMessageContent {
  switch (media.kind) {
    case "image":
      return {
        image: { url: media.filePath },
        ...(media.caption ? { caption: media.caption } : {}),
        ...(media.mimetype ? { mimetype: media.mimetype } : {}),
      };
    case "video":
      return {
        video: { url: media.filePath },
        mimetype: media.mimetype ?? "video/mp4",
        ...(media.caption ? { caption: media.caption } : {}),
        ...(media.gifPlayback ? { gifPlayback: true } : {}),
      };
    case "audio":
      return {
        audio: { url: media.filePath },
        mimetype: media.mimetype ?? "audio/mpeg",
        ptt: Boolean(media.ptt),
        ...(media.fileName ? { fileName: media.fileName } : {}),
      };
    case "document":
      return {
        document: { url: media.filePath },
        fileName: media.fileName,
        mimetype: media.mimetype,
        ...(media.caption ? { caption: media.caption } : {}),
      };
  }
}

export class Sender implements MessageResponder {
  private readonly textQueue = new PQueue({
    concurrency: 1,
    interval: 1_000,
    intervalCap: 3,
  });

  private readonly mediaQueue = new PQueue({
    concurrency: 1,
    interval: 1_500,
    intervalCap: 2,
  });

  private readonly sentProtoCache = new LRUCache<string, proto.IMessage>({
    max: 1_000,
    ttl: 1000 * 60 * 30,
  });

  constructor(
    private readonly getSocket: () => WASocket | null,
    private readonly intake: IntakeFilter,
    private readonly logger: Logger,
  ) {}

  public getCachedSentMessage(id: string | undefined | null): proto.IMessage | undefined {
    if (!id) return undefined;
    return this.sentProtoCache.get(id);
  }

  public async reply(
    chatId: string,
    text: string,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined> {
    const chunks = splitLongText(text);
    let lastSentId: string | undefined;

    for (const [index, chunk] of chunks.entries()) {
      const sentId = await this.textQueue.add(async () => {
        const sock = this.getSocket();
        if (!sock) {
          this.logger.warn({ chatId }, "Tidak dapat mengirim balasan: socket belum aktif.");
          return undefined;
        }

        if (chunk.length > 60) {
          await sock.sendPresenceUpdate("composing", chatId).catch(() => {});
          await sleep(randomJitter(250, 650));
        } else {
          await sleep(randomJitter(120, 300));
        }

        const sent = await sock.sendMessage(
          chatId,
          { text: chunk },
          index === 0 && quotedRaw ? { quoted: quotedRaw as unknown as WAMessage } : undefined,
        );

        await sock.sendPresenceUpdate("paused", chatId).catch(() => {});

        const id = sent?.key?.id ?? undefined;
        if (id) {
          this.intake.markBotSent(id);
          if (sent?.message) {
            this.sentProtoCache.set(id, sent.message);
          }
        }
        return id;
      });

      if (typeof sentId === "string") {
        lastSentId = sentId;
      }
    }

    return lastSentId;
  }

  public async sendMedia(
    chatId: string,
    media: OutboundMediaPayload,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined> {
    const sentId = await this.mediaQueue.add(async () => {
      const sock = this.getSocket();
      if (!sock) {
        this.logger.warn({ chatId, kind: media.kind }, "Tidak dapat mengirim media: socket belum aktif.");
        return undefined;
      }

      await sleep(randomJitter(200, 500));
      const content = toBaileysMediaContent(media);
      const sent = await sock.sendMessage(
        chatId,
        content,
        quotedRaw ? { quoted: quotedRaw as unknown as WAMessage } : undefined,
      );

      const id = sent?.key?.id ?? undefined;
      if (id) {
        this.intake.markBotSent(id);
        if (sent?.message) {
          this.sentProtoCache.set(id, sent.message);
        }
      }
      return id;
    });

    return typeof sentId === "string" ? sentId : undefined;
  }

  public async react(chatId: string, key: RawMessageKey, emoji: string): Promise<void> {
    await this.textQueue.add(async () => {
      const sock = this.getSocket();
      if (!sock || !key.id) return;
      const sent = await sock.sendMessage(chatId, {
        react: {
          text: emoji,
          key: {
            id: key.id,
            remoteJid: key.remoteJid ?? chatId,
            fromMe: Boolean(key.fromMe),
            participant: key.participant ?? undefined,
          },
        },
      });
      if (sent?.key?.id) {
        this.intake.markBotSent(sent.key.id);
      }
    });
  }

  public async drain(timeoutMs: number = 8_000): Promise<void> {
    await Promise.race([
      Promise.all([this.textQueue.onIdle(), this.mediaQueue.onIdle()]),
      sleep(timeoutMs),
    ]);
  }
}
