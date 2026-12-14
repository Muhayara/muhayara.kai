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
import { Sender } from "../../src/core/sender.js";
import type { BotContext, InboundMediaDescriptor } from "../../src/core/types.js";
import { MediaJobQueue, MediaQueueFullError } from "../../src/services/media-job-queue.js";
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
