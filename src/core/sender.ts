import { DeliveryError, type DeliveryStatus } from "./delivery.js";
import { replyGuard } from "../services/command-jobs.js";
import { MediaCapacity } from "../services/media-capacity.js";
import { InFlight, withinDeadline } from "../services/in-flight.js";
import { queueNotice } from "../services/media-job-queue.js";
import { measure, markCommandFailure, markFirstResponse, measuringResult, recordResultAck, queuedTask } from "../services/health/command-perf.js";
import type { ReminderDelivery, ReminderResult } from "../services/scheduler/scheduler-service.js";
import { tempPath } from "../services/active-temp.js";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { downloadSignal, accessRevoked, requireAccess, withGroupSignal } from "../services/group-access.js";
import fs from "node:fs";
import path from "node:path";
import {
  DEF_TAG_PREFIX,
  downloadContentFromMessage,
  generateMessageIDV2,
  type AnyMessageContent,
  type BinaryNode,
  type DownloadableMessage,
  type MediaType,
  type proto,
  type WAMessage,
  type WASocket,
} from "@whiskeysockets/baileys";
import { LRUCache } from "lru-cache";
import { ChatQueue } from "../services/chat-queue.js";
import type { Logger } from "pino";
import type { QueueSnapshot } from "../services/health/health-service.js";
import { uploadAndBuildSoundSticker } from "../services/media/audio-sticker-proto.js";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES } from "./types.js";
import type { IntakeFilter } from "./intake.js";
import type {
  DownloadedInboundMedia,
  InboundMediaDescriptor,
  MessageResponder,
  OutboundMediaPayload,
  RawInboundMessage,
  RawMessageKey,
  SoundStickerOutboundPayload,
} from "./types.js";

const TEXT_MESSAGE_PRIORITY = 1;
const MAX_TEXT_CHUNK = 3_800;

// Subscribe before sending. Media starts its ACK timer only after upload.
type MessageAck = Exclude<ReminderResult, "skipped">;

// Share disconnect listeners across simultaneous ACKs on the same socket.
const disconnects = new WeakMap<WASocket, { listeners: Set<() => void>; stop: () => void }>();
function watchMessageAck(sock: WASocket, id: string) {
  let group = disconnects.get(sock);
  if (!group) {
    const listeners = new Set<() => void>();
    const stop = () => { for (const listener of listeners) listener(); };
    group = { listeners, stop };
    sock.ws.on("close", stop);
    sock.ws.on("error", stop);
    disconnects.set(sock, group);
  }
  const { listeners, stop } = group;
  const event = DEF_TAG_PREFIX + id;
  let timer: NodeJS.Timeout | undefined;
  let resolve!: (outcome: MessageAck) => void;
  const result = new Promise<MessageAck>(done => { resolve = done; });
  function finish(outcome: MessageAck) {
    clearTimeout(timer);
    sock.ws.off(event, receive);
    if (listeners.delete(fail) && !listeners.size) {
      sock.ws.off("close", stop);
      sock.ws.off("error", stop);
      disconnects.delete(sock);
    }
    resolve(outcome);
  }
  function receive(node: BinaryNode) {
    if (node.tag !== "ack" || node.attrs.class !== "message" || node.attrs.id !== id) return;
    finish(node.attrs.error ? "rejected" : "accepted");
  }
  function fail() { finish("unconfirmed"); }
  sock.ws.on(event, receive);
  listeners.add(fail);
  return {
    fail,
    wait(passive = false) {
      timer = setTimeout(fail, 10_000);
      if (passive) timer.unref?.();
      return result.finally(() => clearTimeout(timer));
    },
  };
}

// Bound submission independently from the ACK window. An interrupted upload
// may still finish on the old socket, so never retry an uncertain result.
async function submit<T>(sock: WASocket, timeoutMs: number, task: (signal: AbortSignal) => Promise<T>) {
  const closed = () => sock.ws?.isOpen === false;
  if (accessRevoked() || closed()) { markCommandFailure(); return undefined; }
  const controller = new AbortController();
  let stop!: () => void;
  const interrupted = new Promise<undefined>(resolve => {
    stop = () => { controller.abort(); resolve(undefined); };
  });
  sock.ws?.on?.("close", stop);
  sock.ws?.on?.("error", stop);
  const timer = setTimeout(stop, timeoutMs);
  try {
    const result = await Promise.race([task(controller.signal), interrupted]);
    if (controller.signal.aborted) { markCommandFailure(); return undefined; }
    return result;
  } catch (error) {
    if (controller.signal.aborted || closed()) { markCommandFailure(); return undefined; }
    throw error;
  } finally {
    clearTimeout(timer);
    sock.ws?.off?.("close", stop);
    sock.ws?.off?.("error", stop);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    case "sticker":
      return {
        sticker: { url: media.filePath },
        isAnimated: Boolean(media.isAnimated),
      };
  }
}

function inferInboundExtension(media: InboundMediaDescriptor): string {
  const mime = media.mimetype.toLowerCase();
  if (media.kind === "sticker" || mime.includes("webp")) return ".webp";
  if (mime.includes("png")) return ".png";
  if (mime.includes("gif")) return ".gif";
  if (mime.includes("jpeg") || mime.includes("jpg")) return ".jpg";
  if (mime.includes("mp4")) return media.kind === "audio" ? ".m4a" : ".mp4";
  if (mime.includes("webm")) return ".webm";
  if (mime.includes("ogg") || mime.includes("opus")) return ".ogg";
  if (mime.includes("mpeg") || mime.includes("mp3")) return ".mp3";
  if (mime.includes("wav")) return ".wav";
  if (media.fileName) {
    const ext = path.extname(media.fileName);
    if (ext && ext.length <= 6) return ext;
  }
  return ".bin";
}

function toBaileysMediaType(kind: InboundMediaDescriptor["kind"]): MediaType {
  switch (kind) {
    case "image":
      return "image";
    case "video":
      return "video";
    case "sticker":
      return "sticker";
    case "audio":
      return "audio";
    case "document":
      return "document";
  }
}

function buildQuotedContextInfo(
  chatId: string,
  quotedRaw?: RawInboundMessage,
): proto.IContextInfo | null {
  const qKey = quotedRaw?.key;
  if (!qKey?.id || !quotedRaw?.message) return null;
  const participant = qKey.participant ?? (qKey.fromMe ? undefined : (qKey.remoteJid ?? chatId));
  return {
    stanzaId: qKey.id,
    ...(participant ? { participant } : {}),
    quotedMessage: quotedRaw.message as proto.IMessage,
  };
}

export class Sender implements MessageResponder {
  private readonly deliveries = new InFlight();
  private nextNoticeAt = 0;
  private pendingAcks = 0;

  public getDeliveryStats() {
    return {
      pendingAcks: this.pendingAcks,
      waitingBytes: this.mediaCapacity.waitingBytes,
      ...this.mediaCapacity.snapshot(),
    };
  }

  private countAck<T>(ack: Promise<T>) {
    this.pendingAcks++;
    return ack.finally(() => { this.pendingAcks--; });
  }

  // Subscribe before submission to catch synchronous ACKs. Only commands that
  // explicitly require confirmation keep waiting after leaving the send queue.
  private async submitResult(
    sock: WASocket, id: string, timeout: number,
    send: () => Promise<WAMessage | undefined>, requireAck = false,
  ) {
    const observe = measuringResult() && typeof sock.ws?.on === "function";
    const ack = requireAck || observe ? watchMessageAck(sock, id) : undefined;
    try {
      const sent = await submit(sock, timeout, send);
      if (!ack || sent?.key?.id !== id) {
        ack?.fail();
        return { sent: requireAck ? undefined : sent };
      }
      const accepted = this.countAck(ack.wait(!requireAck));
      recordResultAck(accepted.then(result => result === "accepted"));
      return { sent, accepted: requireAck ? accepted : undefined };
    } catch (err) {
      ack?.fail();
      if (requireAck) throw new DeliveryError("unconfirmed");
      throw err;
    }
  }
  private readonly textQueue = new ChatQueue({
    concurrency: 1,
    interval: 1_000,
    intervalCap: 3,
  });

  private readonly mediaQueue = new ChatQueue({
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
    private readonly tmpRoot: string = path.resolve("./data/tmp"),
    private readonly chatKey: (chat: string) => string = chat => chat,
    readonly mediaCapacity = new MediaCapacity(),
  ) {
    fs.mkdirSync(this.tmpRoot, { recursive: true });
  }

  public getQueueStats(): readonly QueueSnapshot[] {
    return [
      {
        name: "Text",
        running: this.textQueue.pending,
        queued: this.textQueue.size, oldestMs: this.textQueue.oldestMs,
      },
      {
        name: "Media",
        running: this.mediaQueue.pending,
        queued: this.mediaQueue.size, oldestMs: this.mediaQueue.oldestMs,
      },
    ];
  }

  private sentKey(chatId: string, id: string) {
    return JSON.stringify([this.chatKey(chatId), id]);
  }

  public getCachedSentMessage(id: string | undefined | null, chatId: string | undefined | null): proto.IMessage | undefined {
    if (!id || !chatId) return undefined;
    return this.sentProtoCache.get(this.sentKey(chatId, id));
  }

  public async downloadMedia(
    media: InboundMediaDescriptor,
    maxBytes: number = DEFAULT_MAX_INBOUND_MEDIA_BYTES,
  ): Promise<DownloadedInboundMedia> {
    if (media.fileLengthBytes !== null && media.fileLengthBytes > maxBytes) {
      throw new Error(
        `Ukuran media masuk (${(media.fileLengthBytes / (1024 * 1024)).toFixed(1)} MB) melebihi batas ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`,
      );
    }

    requireAccess();
    const sock = this.getSocket();
    if (sock?.ws?.isOpen === false) throw new Error("Koneksi WhatsApp terputus.");
    const downloadable = media.rawMediaMessage as unknown as DownloadableMessage;
    const mediaType = toBaileysMediaType(media.kind);
    const token = crypto.randomBytes(12).toString("hex");
    const filePath = tempPath(this.tmpRoot, `in_${media.kind}_${token}${inferInboundExtension(media)}`);
    const controller = new AbortController();
    const signal = withGroupSignal(controller.signal);
    const disconnect = () => controller.abort(new Error("Koneksi WhatsApp terputus."));
    const timeout = () => controller.abort(new Error("Waktu unduh media habis."));
    const idle = setTimeout(timeout, 30_000);
    const deadline = setTimeout(timeout, 180_000);
    sock?.ws?.on?.("close", disconnect);
    sock?.ws?.on?.("error", disconnect);

    let output: fs.WriteStream | undefined;
    let onAbort: (() => void) | undefined;
    let written = 0;
    try {
      const options = { options: { signal } };
      const opening = sock?.downloadContentFromMessage
        ? sock.downloadContentFromMessage(downloadable, mediaType, options)
        : downloadContentFromMessage(downloadable, mediaType, options);
      // Some transports ignore cancellation until the response headers arrive.
      const interrupted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) reject(signal.reason);
      });
      const input = await Promise.race([opening.then(stream => {
        if (signal.aborted) stream.destroy();
        return stream;
      }), interrupted]);
      signal.throwIfAborted();
      idle.refresh();
      const limit = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          idle.refresh();
          written += chunk.length;
          if (written > maxBytes) return done(new Error(`Stream media masuk melebihi batas ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`));
          done(null, chunk);
        },
      });
      output = fs.createWriteStream(filePath, { flags: "wx", mode: 0o600 });
      await pipeline(input, limit, output, { signal });
      if (!written) throw new Error("Media masuk kosong.");
    } catch (err) {
      controller.abort();
      if (output) {
        const sink = output;
        if (!sink.closed) await new Promise<void>(done => {
          sink.once("close", done);
          sink.destroy();
        });
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") await fs.promises.rm(filePath, { force: true });
      }
      throw err;
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
      clearTimeout(idle);
      clearTimeout(deadline);
      sock?.ws?.off?.("close", disconnect);
      sock?.ws?.off?.("error", disconnect);
    }

    return {
      filePath,
      cleanup: () => {
        fs.rmSync(filePath, { force: true });
      },
    };
  }

  // Release the text slot while Gold waits for the server acknowledgment.
  public sendGoldAlert(chatId: string, text: string): Promise<boolean> {
    return this.deliveries.track(this.deliverGold(chatId, text));
  }

  private async deliverGold(chatId: string, text: string): Promise<boolean> {
    const queuedAt = performance.now();
    const result = await this.textQueue.add(async () => {
      const startedAt = performance.now();
      const sock = this.getSocket();
      if (!sock?.ws.isOpen) return undefined;

      const messageId = generateMessageIDV2(sock.user?.id);
      this.intake.markBotSent(messageId, chatId);
      const accepted = sock.waitForMessage<{ tag: string; attrs: Record<string, string> }>(
        messageId, 10_000,
      ).then((node) => node.tag === "ack" && node.attrs.class === "message" &&
        node.attrs.id === messageId && !node.attrs.error).catch(() => false);

      const sent = await submit(sock, 10_000, () => sock.sendMessage(chatId, { text, linkPreview: null }, { messageId }));
      if (sent?.key?.id !== messageId) return undefined;
      if (sent.message) this.sentProtoCache.set(this.sentKey(chatId, messageId), sent.message);
      return { accepted, startedAt, submittedAt: performance.now() };
    }, { chatId, priority: TEXT_MESSAGE_PRIORITY + 1 });
    if (!result) return false;
    const accepted = await this.countAck(result.accepted);
    const finishedAt = performance.now();
    this.logger.info({
      queueMs: Math.round(result.startedAt - queuedAt),
      sendMs: Math.round(result.submittedAt - result.startedAt),
      ackWaitMs: Math.round(finishedAt - result.submittedAt),
      totalMs: Math.round(finishedAt - queuedAt),
      accepted,
    }, "Durasi pengiriman Gold");
    return accepted;
  }

  public async reply(
    chatId: string,
    text: string,
    quotedRaw?: RawInboundMessage,
    options?: { linkPreview: false },
  ): Promise<string | undefined> {
    const notice = queueNotice.getStore();
    if (notice) {
      // A brief wait often ends during the current upload. Avoid sending a
      // stale ticket or using a rate-limited slot for an already running job.
      await sleep(350);
      // Leave room in the three-per-second text budget for interactive replies.
      while (notice.waiting && this.nextNoticeAt > performance.now()) {
        await sleep(Math.ceil(this.nextNoticeAt - performance.now()));
      }
      if (!notice.waiting || accessRevoked()) return undefined;
      this.nextNoticeAt = performance.now() + 1_050;
    }
    const chunks = splitLongText(text);
    let lastSentId: string | undefined;

    for (const [index, chunk] of chunks.entries()) {
      const sentId = await this.textQueue.add(queuedTask(async () => {
        if ((notice && !notice.waiting) || replyGuard.getStore()?.() === false) return undefined;
        const sock = this.getSocket();
        if (!sock) {
          markCommandFailure();
          this.logger.warn("Tidak dapat mengirim balasan: socket belum aktif.");
          return undefined;
        }

        const msgId = generateMessageIDV2(sock.user?.id);
        this.intake.markBotSent(msgId, chatId);
        const { sent } = await this.submitResult(sock, msgId, 15_000, () => sock.sendMessage(
          chatId,
          { text: chunk, ...(options?.linkPreview === false ? { linkPreview: null } : {}) },
          {
            messageId: msgId,
            ...(index === 0 && quotedRaw ? { quoted: quotedRaw as unknown as WAMessage } : {}),
          },
        ));
        if (!sent?.key?.id) { markCommandFailure(); return undefined; }
        const id = sent.key.id;
        if (id) {
          this.intake.markBotSent(id, chatId);
          if (sent?.message) {
            this.sentProtoCache.set(this.sentKey(chatId, id), sent.message);
          }
        }
        return id;
      }, "send"), { chatId, priority: notice ? 0 : TEXT_MESSAGE_PRIORITY });

      if (typeof sentId === "string") {
        markFirstResponse();
        lastSentId = sentId;
      } else return undefined;
    }

    return lastSentId;
  }

  // Reminder bodies are capped at 500 characters, so one ACK covers the whole reminder.
  public sendReminder(reminder: ReminderDelivery): Promise<ReminderResult> {
    return this.deliveries.track(this.deliverReminder(reminder));
  }

  private async deliverReminder({ chatId, text, mentions, claim }: ReminderDelivery): Promise<ReminderResult> {
    const submitted = await this.textQueue.add(async () => {
      const sock = this.getSocket();
      if (!sock?.ws?.isOpen) return;
      const messageId = generateMessageIDV2(sock.user?.id);
      if (!claim()) return;
      this.intake.markBotSent(messageId, chatId);
      const ack = watchMessageAck(sock, messageId);
      const outcome = this.countAck(ack.wait());
      const submit = async () => {
        const sent = await sock.sendMessage(chatId, {
          text, ...(mentions?.length ? { mentions: [...mentions] } : {}),
        }, { messageId });
        if (sent?.key?.id === messageId && sent.message) this.sentProtoCache.set(this.sentKey(chatId, messageId), sent.message);
      };
      // A disconnect can leave sendMessage unresolved. Bound the queue slot too.
      // Only an explicit negative ACK proves the server rejected the submission.
      await Promise.race([submit().catch(ack.fail), outcome]);
      return { outcome };
    }, { chatId, priority: TEXT_MESSAGE_PRIORITY });
    // Release the text slot before waiting for the server.
    return submitted ? submitted.outcome : "skipped";
  }

  public async replyWithMentions(
    chatId: string,
    text: string,
    mentions: readonly string[],
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined> {
    const chunks = splitLongText(text);
    const uniqueMentions = [...new Set(mentions.filter(Boolean))];
    let lastSentId: string | undefined;

    for (const [index, chunk] of chunks.entries()) {
      const sentId = await this.textQueue.add(queuedTask(async () => {
        const sock = this.getSocket();
        if (!sock) {
          markCommandFailure();
          this.logger.warn("Tidak dapat mengirim balasan mention: socket belum aktif.");
          return undefined;
        }

        const msgId = generateMessageIDV2(sock.user?.id);
        this.intake.markBotSent(msgId, chatId);
        const { sent } = await this.submitResult(sock, msgId, 15_000, () => sock.sendMessage(
          chatId,
          {
            text: chunk,
            ...(uniqueMentions.length ? { mentions: uniqueMentions } : {}),
          },
          {
            messageId: msgId,
            ...(index === 0 && quotedRaw ? { quoted: quotedRaw as unknown as WAMessage } : {}),
          },
        ));
        if (!sent?.key?.id) { markCommandFailure(); return undefined; }
        const id = sent.key.id;
        if (id) {
          this.intake.markBotSent(id, chatId);
          if (sent?.message) {
            this.sentProtoCache.set(this.sentKey(chatId, id), sent.message);
          }
        }
        return id;
      }, "send"), { chatId, priority: TEXT_MESSAGE_PRIORITY });

      if (typeof sentId === "string") {
        markFirstResponse();
        lastSentId = sentId;
      } else return undefined;
    }

    return lastSentId;
  }

  public deleteMessage(chatId: string, key: RawMessageKey): Promise<DeliveryStatus> {
    return this.deliveries.track(this.deleteAndConfirm(chatId, key));
  }

  private async deleteAndConfirm(chatId: string, key: RawMessageKey): Promise<DeliveryStatus> {
    const submitted = await this.textQueue.add(queuedTask(async () => {
      const sock = this.getSocket();
      if (!sock?.ws?.isOpen || !key.id || accessRevoked()) return;
      const id = generateMessageIDV2(sock.user?.id);
      this.intake.markBotSent(id, chatId);
      return this.submitResult(sock, id, 15_000, () => sock.sendMessage(chatId, {
        delete: {
          id: key.id,
          remoteJid: key.remoteJid ?? chatId,
          fromMe: Boolean(key.fromMe),
          ...(key.participant ? { participant: key.participant } : {}),
        },
      }, { messageId: id }), true);
    }, "send"), { chatId, priority: TEXT_MESSAGE_PRIORITY }).catch(() => undefined);
    // Wait outside the text queue, just like reminders.
    return submitted?.accepted ?? "unconfirmed";
  }

  public sendMedia(
    chatId: string,
    media: OutboundMediaPayload,
    quotedRaw?: RawInboundMessage,
    options?: { requireAck: boolean },
  ): Promise<string | undefined> {
    return this.deliveries.track(this.mediaCapacity.upload([media.filePath],
      start => this.deliverMedia(start, chatId, media, quotedRaw, options)));
  }

  private async deliverMedia(
    startUpload: () => void,
    chatId: string,
    media: OutboundMediaPayload,
    quotedRaw?: RawInboundMessage,
    options?: { requireAck: boolean },
  ): Promise<string | undefined> {
    const submitted = await this.mediaQueue.add(queuedTask(async () => {
      downloadSignal.getStore()?.throwIfAborted();
      startUpload();
      if (accessRevoked()) return undefined;
      const sock = this.getSocket();
      if (!sock || (options?.requireAck && !sock.ws?.isOpen)) {
        markCommandFailure();
        this.logger.warn({ kind: media.kind }, "Tidak dapat mengirim media: socket belum aktif.");
        return undefined;
      }

      const content = toBaileysMediaContent(media);
      const msgId = generateMessageIDV2(sock.user?.id);
      this.intake.markBotSent(msgId, chatId);
      const { sent, accepted } = await this.submitResult(sock, msgId, 120_000, () => sock.sendMessage(chatId, content, {
        messageId: msgId,
        ...(quotedRaw ? { quoted: quotedRaw as unknown as WAMessage } : {}),
      }), options?.requireAck);
      const id = sent?.key?.id;
      if (!id) return undefined;
      this.intake.markBotSent(id, chatId);
      if (sent.message) this.sentProtoCache.set(this.sentKey(chatId, id), sent.message);
      return { id, accepted };
    }, "send"), { chatId });

    return this.confirmMedia(submitted);
  }

  private async confirmMedia(submitted: { id: string; accepted?: Promise<MessageAck> } | void) {
    if (submitted) markFirstResponse();
    const result = submitted?.accepted ? await measure("ack", () => submitted.accepted!) : undefined;
    if (!submitted || (result && result !== "accepted")) {
      if (result === "rejected") throw new DeliveryError("rejected");
      markCommandFailure(new DeliveryError("unconfirmed"));
      return undefined;
    }
    return submitted.id;
  }

  public sendSoundSticker(
    chatId: string,
    payload: SoundStickerOutboundPayload,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined> {
    return this.deliveries.track(this.mediaCapacity.upload([payload.stickerFilePath, payload.audioFilePath],
      start => this.deliverSoundSticker(start, chatId, payload, quotedRaw)));
  }

  private async deliverSoundSticker(
    startUpload: () => void,
    chatId: string,
    payload: SoundStickerOutboundPayload,
    quotedRaw?: RawInboundMessage,
  ): Promise<string | undefined> {
    const submitted = await this.mediaQueue.add(queuedTask(async () => {
      startUpload();
      const sock = this.getSocket();
      if (!sock?.ws?.isOpen) {
        markCommandFailure();
        this.logger.warn("Tidak dapat mengirim Sound Sticker: socket belum aktif.");
        return undefined;
      }

      return submit(sock, 120_000, async signal => {
        const contextInfo = buildQuotedContextInfo(chatId, quotedRaw);
        const messageProto = await uploadAndBuildSoundSticker({
          sock,
          stickerFilePath: payload.stickerFilePath,
          audioFilePath: payload.audioFilePath,
          audioSeconds: payload.audioSeconds,
          isAnimated: payload.isAnimated,
          contextInfo,
          logger: this.logger,
        });

        if (accessRevoked() || signal.aborted || sock !== this.getSocket()) return undefined;
        const msgId = generateMessageIDV2(sock.user?.id);
        this.intake.markBotSent(msgId, chatId);

        const ack = watchMessageAck(sock, msgId);
        signal.addEventListener("abort", ack.fail, { once: true });
        try {
          await sock.relayMessage(chatId, messageProto, { messageId: msgId });
        } catch {
          ack.fail();
          throw new DeliveryError("unconfirmed");
        } finally {
          signal.removeEventListener("abort", ack.fail);
        }
        if (accessRevoked() || signal.aborted || sock !== this.getSocket()) {
          ack.fail();
          return undefined;
        }
        this.sentProtoCache.set(this.sentKey(chatId, msgId), messageProto);
        const accepted = this.countAck(ack.wait());
        recordResultAck(accepted.then(result => result === "accepted"));
        return { id: msgId, accepted };
      });
    }, "send"), { chatId });

    return this.confirmMedia(submitted);
  }

  public async getProfilePictureUrl(jid: string): Promise<string | null> {
    const sock = this.getSocket();
    if (!sock || !jid.trim()) return null;
    try {
      const url = await sock.profilePictureUrl(jid, "image");
      return typeof url === "string" && url.trim().length > 0 ? url : null;
    } catch {
      return null;
    }
  }

  public async react(chatId: string, key: RawMessageKey, emoji: string): Promise<void> {
    // Let text submitted in this turn claim an idle slot first. All reactions
    // yield once, preserving their FIFO order within the same chat.
    await Promise.resolve();
    await this.textQueue.add(AsyncLocalStorage.bind(async () => {
      const sock = this.getSocket();
      if (!sock || !key.id || accessRevoked()) return;
      const sent = await submit(sock, 10_000, () => sock.sendMessage(chatId, {
        react: {
          text: emoji,
          key: {
            id: key.id,
            remoteJid: key.remoteJid ?? chatId,
            fromMe: Boolean(key.fromMe),
            participant: key.participant ?? undefined,
          },
        },
      }));
      if (sent?.key?.id) {
        this.intake.markBotSent(sent.key.id, chatId);
      }
    }), { chatId });
  }

  public async drain(timeoutMs = 12_000, producers: Promise<unknown> = Promise.resolve()): Promise<boolean> {
    // Wait for producers first. They may still enqueue results or update stats after an ACK.
    const idle = producers.then(async () => {
      await this.deliveries.idle();
      await Promise.all([this.textQueue.onIdle(), this.mediaQueue.onIdle()]);
    });
    return withinDeadline(idle, timeoutMs);
  }
}
