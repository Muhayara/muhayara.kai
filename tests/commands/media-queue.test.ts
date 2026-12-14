import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createSoundStickerCropCommand } from "../../src/commands/media/soundstickerc.js";
import { createSoundStickerDraftStore } from "../../src/commands/media/soundsticker.js";
import { createToImgCommand } from "../../src/commands/media/toimg.js";
import { parseEnv } from "../../src/config/env.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { Sender } from "../../src/core/sender.js";
import type { BotContext, InboundMediaDescriptor } from "../../src/core/types.js";
import { commandChat, MediaJobQueue, MediaQueueFullError } from "../../src/services/media-job-queue.js";
import { StickerService } from "../../src/services/media/sticker-service.js";

function makeCtx(kind: "sticker" | "video" | "audio") {
  const media: InboundMediaDescriptor = {
    kind,
    mimetype: kind === "sticker" ? "image/webp" : kind === "video" ? "video/mp4" : "audio/ogg",
    fileName: null,
    fileLengthBytes: null,
    seconds: null,
    isAnimated: false,
    rawMediaMessage: {},
  };
  const senderId = "tester@s.whatsapp.net";
  return {
    raw: { key: { id: "command", remoteJid: senderId } },
    msgId: "command",
    chatId: senderId,
    senderId,
    senderPn: senderId,
    senderLid: null,
    pushName: "Tester",
    isGroup: false,
    isOwner: true,
    isWhitelisted: true,
    mentions: [],
    text: kind === "sticker" ? ".toimg" : ".sac",
    quoted: { stanzaId: "media", senderId, text: "", rawMessage: {}, media },
    reply: vi.fn(async () => "reply"),
    react: vi.fn(async () => {}),
    downloadMedia: vi.fn(async () => ({ filePath: "fixture", cleanup() {} })),
    sendMedia: vi.fn(async () => "media"),
    sendSoundSticker: vi.fn(async () => "sound-sticker"),
  } satisfies BotContext;
}

describe("Media queue admission", () => {
  it("sends a waiting text reply ahead of pending reactions from either group", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-sender-"));
    let finishActive!: () => void;
    const active = new Promise<void>((resolve) => { finishActive = resolve; });
    const order: string[] = [];
    const socket = {
      async sendMessage(chatId: string, content: { text?: string; react?: { text: string } }) {
        order.push(`${chatId} ${content.text ?? content.react?.text}`);
        if (order.length === 1) await active;
      },
    } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), tmp);
    try {
      const a = "1@g.us";
      const b = "2@g.us";
      const first = sender.react(a, { id: "first" }, "start");
      const second = sender.react(a, { id: "first" }, "finish");
      const reply = sender.reply(b, "Pong!");
      finishActive();
      await Promise.all([first, second, reply]);
      expect(order).toEqual([`${a} start`, `${b} Pong!`, `${a} finish`]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("alternates queued text replies across chats while preserving order within one group", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-replies-"));
    const order: string[] = [];
    const socket = {
      async sendMessage(_chatId: string, content: { text: string }) {
        order.push(content.text);
      },
    } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), tmp);
    try {
      await Promise.all([
        sender.reply("1@g.us", "A1"),
        sender.reply("1@g.us", "A2"),
        sender.reply("2@g.us", "B1"),
      ]);
      expect(order).toEqual(["A1", "B1", "A2"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("renders a static photo while the heavy sticker slot is still in use", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-sticker-lanes-"));
    const service = new StickerService(
      parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(tmp, "test.db") }),
      pino({ level: "silent" }),
    );
    const heavyQueue = (service as unknown as { heavyQueue: MediaJobQueue }).heavyQueue;
    let finishHeavy!: () => void;
    const heavy = heavyQueue.add(() => new Promise<void>((resolve) => { finishHeavy = resolve; }));
    try {
      const inputPath = path.join(tmp, "test.png");
      await sharp({ create: { width: 64, height: 64, channels: 3, background: "green" } }).png().toFile(inputPath);
      const sticker = await service.createSticker({ actorId: "tester", inputPath });
      expect(sticker.isAnimated).toBe(false);
      expect(heavyQueue.pending).toBe(1);
      sticker.cleanup();
    } finally {
      finishHeavy();
      await heavy;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rotates group and DM commands in FIFO order per chat, even after a job fails", async () => {
    const store = new BotDatabase(":memory:");
    const registry = new CommandRegistry();
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
    const queue = new MediaJobQueue(1);
    const order: string[] = [];
    const positions = new Map<string, number>();
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    registry.register({
      name: "test",
      category: "media",
      description: "Test chat rotation",
      async run(ctx) {
        await Promise.resolve();
        await queue.add(async () => {
          order.push(ctx.msgId);
          if (ctx.msgId === "A1") await blocker;
          if (ctx.msgId === "B1") throw new Error("test failure");
        }, (ahead) => positions.set(ctx.msgId, ahead));
      },
    });
    const submit = (chatId: string, msgId: string) => router.dispatch({
      ...makeCtx("video"), text: ".test", chatId, msgId, isGroup: chatId.endsWith("@g.us"),
    });
    const a = "1@g.us";
    const b = "2@g.us";
    const dm = "tester@s.whatsapp.net";
    const jobs = [submit(a, "A1"), submit(a, "A2"), submit(a, "A3"),
      submit(b, "B1"), submit(b, "B2"), submit(dm, "DM1")];
    try {
      await vi.waitFor(() => expect(positions.size).toBe(5));
      expect(order).toEqual(["A1"]);
      expect(positions.get("B1")).toBe(1);
      expect(positions.get("DM1")).toBe(2);
      expect(queue.isFull).toBe(true);
    } finally {
      release();
      await Promise.all(jobs);
      store.close();
    }
    expect(order).toEqual(["A1", "B1", "DM1", "A2", "B2", "A3"]);
    expect(queue.pending).toBe(0);
    expect(queue.size).toBe(0);
  });

  it("reserves one waiting place for a different chat under the global cap", async () => {
    const queue = new MediaJobQueue(1);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const order: string[] = [];
    const submit = (chatId: string) => commandChat.run(chatId, () => queue.add(async () => {
      order.push(chatId);
      await blocker;
    }));
    const jobs = Array.from({ length: 5 }, () => submit("A"));
    try {
      await expect(submit("A")).rejects.toBeInstanceOf(MediaQueueFullError);
      jobs.push(submit("B"));
      expect(queue.size).toBe(5);
      await expect(submit("C")).rejects.toBeInstanceOf(MediaQueueFullError);
    } finally {
      release();
      await Promise.all(jobs);
    }
    expect(order).toEqual(["A", "B", "A", "A", "A", "A"]);
  });

  it("counts running and waiting jobs, admits up to the wait limit, and recovers capacity", async () => {
    const queue = new MediaJobQueue(2, 2);
    let release!: () => void;
    const blocker = new Promise<void>((resolve) => { release = resolve; });
    const notify = vi.fn();
    const jobs = [
      queue.add(() => blocker, notify),
      queue.add(() => blocker, notify),
      queue.add(async () => 3, notify),
      queue.add(async () => 4, notify),
    ];
    try {
      expect(queue.pending).toBe(2);
      expect(queue.size).toBe(2);
      const overflow = vi.fn(async () => 5);
      await expect(queue.add(overflow, notify)).rejects.toBeInstanceOf(MediaQueueFullError);
      expect(notify.mock.calls).toEqual([[2], [3]]);
      expect(overflow).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.all(jobs);
    }
    await expect(queue.add(async () => 6, notify)).resolves.toBe(6);
  });

  it("passes the wait count from the service to .toimg and .sac, and rejects a full queue before download", async () => {
    const soundResult = { stickerFilePath: "sticker", audioFilePath: "audio", cleanup() {} };
    const sticker = {
      isQueueFull: false,
      defaultPackMeta: { packName: "test", publisher: "test" },
      hasAudioStream: async () => true,
      convertStickerMedia: async ({ onQueued }: { onQueued: (n: number) => unknown }) => {
        onQueued(2);
        return { kind: "png", filePath: "image", cleanup() {} };
      },
      createSoundStickerFromVideo: async ({ onQueued }: { onQueued: (n: number) => unknown }) => {
        onQueued(3);
        return soundResult;
      },
    };
    const service = sticker as unknown as StickerService;
    const cases = [
      { kind: "sticker", ahead: 2, command: createToImgCommand(service) },
      { kind: "video", ahead: 3, command: createSoundStickerCropCommand(service, true) },
    ] as const;

    for (const { kind, ahead, command } of cases) {
      sticker.isQueueFull = false;
      const queued = makeCtx(kind);
      await command.run(queued, [], "");
      expect(queued.reply).toHaveBeenCalledWith(expect.stringContaining(`${ahead} pekerjaan di depan`));

      sticker.isQueueFull = true;
      const full = makeCtx(kind);
      await command.run(full, [], "");
      expect(full.reply).toHaveBeenCalledWith(expect.stringContaining("Antrean penuh"));
      expect(full.downloadMedia).not.toHaveBeenCalled();
    }
  });

  it("keeps the Sound Sticker draft if capacity runs out during download", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-queued-draft-"));
    const drafts = createSoundStickerDraftStore();
    try {
      const ctx = makeCtx("audio");
      const filePath = path.join(tmp, "visual.webp");
      fs.writeFileSync(filePath, "fixture");
      drafts.set(ctx.senderId, { storedKind: "visual", visualKind: "sticker", filePath });
      const sticker = {
        isQueueFull: false,
        defaultPackMeta: { packName: "test", publisher: "test" },
        createSoundStickerFromPair: async () => { throw new MediaQueueFullError(); },
      };

      await createSoundStickerCropCommand(sticker as unknown as StickerService, true, ".", drafts)
        .run(ctx, [], "");
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Antrean penuh"));
      expect(drafts.get(ctx.senderId)?.filePath).toBe(filePath);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(ctx.sendSoundSticker).not.toHaveBeenCalled();
    } finally {
      drafts.clear();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
