import { ResourceMonitor } from "../../src/services/health/resources.js";
import { AdaptiveResourceGuard } from "../../src/services/health/resource-guard.js";
import { createMediaInfoCommand } from "../../src/commands/media/mediainfo.js";
import { createImgPromptCommand } from "../../src/commands/ai/imgprompt.js";
import { createScanQrCommand } from "../../src/commands/tools/scanqr.js";
import { createReceiptCommand } from "../../src/commands/tools/receipt.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { QueueMonitor } from "../../src/services/health/queue-monitor.js";
import { readQueues } from "../../src/dashboard/status.js";
import { execFileSync } from "node:child_process";
import { AiService } from "../../src/services/ai/ai-service.js";
import { createAiCommand } from "../../src/commands/ai/ai.js";
import { createAntreanCommand } from "../../src/commands/tools/antrean.js";
import { createBatalCommand } from "../../src/commands/tools/batal.js";
import { createDlCommand } from "../../src/commands/downloader/dl.js";
import * as ytDlp from "../../src/services/downloader/ytdlp-runner.js";
import { draftKey } from "../../src/core/draft-key.js";
import fs from "node:fs";
import { GroupGrants, groupAccess, downloadSignal } from "../../src/services/group-access.js";
import os from "node:os";
import path from "node:path";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createSoundStickerCropCommand } from "../../src/commands/media/soundstickerc.js";
import { createYtCommand } from "../../src/commands/downloader/yt.js";
import { createHealthCommand } from "../../src/commands/owner/health.js";
import { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { cleanStaleTempFiles, HealthService } from "../../src/services/health/health-service.js";
import { tempPath, waitForMediaPair } from "../../src/services/active-temp.js";
import { createSoundStickerCommand, createSoundStickerDraftStore } from "../../src/commands/media/soundsticker.js";
import { createTtpCommand } from "../../src/commands/media/ttp.js";
import { createToMp3Command } from "../../src/commands/media/tomp3.js";
import { createWmCommand } from "../../src/commands/media/wm.js";
import { DeliveryError } from "../../src/core/delivery.js";
import { createToImgCommand } from "../../src/commands/media/toimg.js";
import { parseEnv } from "../../src/config/env.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { Sender } from "../../src/core/sender.js";
import type { BotContext, InboundMediaDescriptor } from "../../src/core/types.js";
import { CommandJobs, JobCancelledError, replyGuard } from "../../src/services/command-jobs.js";
import { MediaCapacity } from "../../src/services/media-capacity.js";
import { commandChat, MediaJobQueue, MediaQueueFullError } from "../../src/services/media-job-queue.js";
import { StickerService } from "../../src/services/media/sticker-service.js";

function groupStore() {
  const store = new BotDatabase(":memory:");
  for (const jid of ["1@g.us", "2@g.us"]) store.addWhitelistedGroup({ jid, name: jid, addedBy: "test" });
  return store;
}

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

describe("Media result confirmation", () => {
  it.each(["accepted", "rejected", "unconfirmed", "render"])("counts only accepted results (%s)", async mode => {
    const store = groupStore();
    try {
      const cleanup = vi.fn();
      const render = async () => {
        if (mode === "render") throw new Error("render failed");
        return { kind: "png", filePath: "fixture", cleanup };
      };
      const service = {
        createTextSticker: render, convertStickerMedia: render, convertMediaToMp3: render,
        rewriteStickerMetadata: render, defaultPackMeta: { packName: "test", publisher: "fixture" },
      } as unknown as StickerService;
      const registry = new CommandRegistry();
      const router = new CommandRouter({ prefixes: ["."], registry, store, accessMode: "whitelist" });
      for (const cmd of [createTtpCommand(service), createWmCommand(service), createToImgCommand(service), createToMp3Command(service)]) {
        registry.register(cmd);
        const sendMedia = vi.fn<BotContext["sendMedia"]>(async () => {
          if (mode === "rejected") throw new DeliveryError("rejected");
          return mode === "accepted" ? "id" : undefined;
        });
        const ctx = { ...makeCtx(cmd.name === "tomp3" ? "video" : "sticker"), sendMedia, text: "." + cmd.name + (cmd.name === "ttp" ? " test" : "") };
        await router.dispatch(ctx);
        if (mode !== "render") expect(sendMedia).toHaveBeenCalledWith(expect.anything(), { requireAck: true });
        if (mode === "accepted") expect(ctx.react).toHaveBeenCalledWith("✅");
        else {
          expect(ctx.react).not.toHaveBeenCalledWith("✅");
          expect(ctx.reply).toHaveBeenCalledOnce();
        }
        expect(router.perf.report(".", cmd.name)).toContain(mode === "accepted" ? "• 1 • 0" : "• 1 • 1");
      }
      expect(cleanup).toHaveBeenCalledTimes(mode === "render" ? 0 : 4);
      expect(store.getCommandStats()).toHaveLength(mode === "accepted" ? 4 : 0);
    } finally { store.close(); }
  });
});

describe("Media queue admission", () => {
  it("bounds upload bytes including sound pairs and frees reservations after failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-capacity-"));
    const cap = new MediaCapacity(8, 2);
    const audio = path.join(dir, "sound");
    const image = path.join(dir, "image");
    fs.writeFileSync(audio, "12345");
    fs.writeFileSync(image, "123");
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    try {
      const active = cap.upload([image, audio], () => hold);
      expect(cap.snapshot()).toMatchObject({ outstanding: 1, bytes: 8 });
      const expensive = vi.fn(async () => {});
      await expect(cap.upload([image], expensive)).rejects.toBeInstanceOf(MediaQueueFullError);
      await expect(cap.run(makeCtx("video"), expensive)).rejects.toBeInstanceOf(MediaQueueFullError);
      expect(expensive).not.toHaveBeenCalled();
      release();
      await active;
      await expect(cap.upload([audio], async () => { throw new Error("offline"); })).rejects.toThrow("offline");
      expect(cap.snapshot()).toEqual({ outstanding: 0, bytes: 0, waiting: 0 });
    } finally {
      release();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows a large single file exclusively and limits the number of small uploads", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-large-"));
    const cap = new MediaCapacity(8, 2, 12);
    const file = path.join(root, "big");
    const small = path.join(root, "small");
    fs.writeFileSync(file, "123456789012");
    fs.writeFileSync(small, "1");
    const send = vi.fn(async () => {});
    try {
      await cap.upload([file], async () => {
        expect(cap.snapshot().bytes).toBe(12);
        await expect(cap.upload([small], send)).rejects.toBeInstanceOf(MediaQueueFullError);
        await expect(cap.run(makeCtx("video"), send)).rejects.toBeInstanceOf(MediaQueueFullError);
      });
      await cap.upload([small], async () => {
        await expect(cap.upload([file], send)).rejects.toBeInstanceOf(MediaQueueFullError);
        await cap.upload([small], async () => {
          await expect(cap.upload([small], send)).rejects.toBeInstanceOf(MediaQueueFullError);
        });
      });
      fs.appendFileSync(file, "x");
      await expect(cap.upload([file], send)).rejects.toBeInstanceOf(MediaQueueFullError);
      expect(send).not.toHaveBeenCalled();
      expect(cap.snapshot().bytes).toBe(0);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("expires a paused ticket once and never starts it after recovery", async () => {
    vi.useFakeTimers();
    const guard = new AdaptiveResourceGuard();
    const cap = new MediaCapacity(undefined,6,undefined,guard), jobs = new CommandJobs();
    const run = vi.fn(async () => {}), ctx = makeCtx("video");
    try {
      guard.observe({host:80,service:0,cpu:0,lag:0});
      const waiting = jobs.run("owner",".sac",()=>cap.run(ctx,run));
      await vi.advanceTimersByTimeAsync(59999);
      expect(jobs.list("owner")).toHaveLength(1);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Server sibuk"));
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(jobs.list("owner")).toEqual([]);
      expect(guard.limited).toBe(1);
      expect(ctx.reply).toHaveBeenCalledTimes(2);
      for (let i=0; i<6; i++) guard.observe({host:20,service:0,cpu:0,lag:0});
      expect(run).not.toHaveBeenCalled();
      expect(cap.snapshot().waiting).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("reduces starts without killing work, keeps reserved space and rotates on recovery", async () => {
    const guard = new AdaptiveResourceGuard();
    const cap = new MediaCapacity(undefined,6,undefined,guard);
    const observe = (service:number) => guard.observe({host:10,service,cpu:0,lag:0});
    const order:string[] = [];
    let finish!:()=>void;
    const hold=new Promise<void>(resolve=>{finish=resolve;});
    const run=(name:string)=>commandChat.run(name[0]!,()=>cap.run(makeCtx("video"),async()=>{
      order.push(name);
      await hold;
    }));
    observe(60);
    const work=["A1","B1","C1","A2","A3","A4","A5","A6"].map(run);
    try {
      expect(guard.running).toBe(3);
      await expect(run("A7")).rejects.toBeInstanceOf(MediaQueueFullError);
      work.push(run("B2"));
      await expect(run("C2")).rejects.toBeInstanceOf(MediaQueueFullError);
      observe(90);
      finish();
      await Promise.all(work.slice(0,3));
      expect(guard.running).toBe(0);
      expect(order).toEqual(["A1","B1","C1"]);
      for (let i=0; i<6; i++) observe(30);
      await Promise.all(work);
      expect(order).toEqual(["A1","B1","C1","A2","B2","A3","A4","A5","A6"]);
      expect(guard.running).toBe(0);
      await expect(cap.run(makeCtx("video"),async()=>{throw Error("fixture");})).rejects.toThrow("fixture");
      expect(guard.running).toBe(0);
    } finally {
      finish();
      for (let i=0; i<9; i++) observe(30);
      await Promise.allSettled(work);
    }
  });

  it("bounds producers before rendering and lets the owner cancel a waiter", async () => {
    const cap = new MediaCapacity(100, 1);
    const jobs = new CommandJobs();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const first = cap.run(makeCtx("video"), () => hold);
    const render = vi.fn(async () => {});
    const waiting = jobs.run("second", "brat", () => cap.run(makeCtx("video"), render));
    try {
      await expect(cap.run(makeCtx("video"), render)).rejects.toBeInstanceOf(MediaQueueFullError);
      const [job] = jobs.list("second");
      expect(job?.waiting).toBe(true);
      expect(jobs.cancel("first", job!.id)).toBe("missing");
      expect(jobs.cancel("second", job!.id)).toBe("cancelled");
      await expect(waiting).rejects.toThrow("dibatalkan");
      expect(render).not.toHaveBeenCalled();
      expect(cap.snapshot().waiting).toBe(0);
    } finally { release(); await first; }
  });

  it("drops a stale yt reply at dequeue and shares the shutdown deadline with producers", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const sendMessage = vi.fn(async () => { await hold; return { key: { id: "sent" } }; });
    const socket = { sendMessage } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), os.tmpdir());
    try {
      const first = sender.reply("a@g.us", "busy");
      let current = true;
      const stale = replyGuard.run(() => current, () => sender.reply("b@g.us", "menu"));
      current = false;
      const producer = new Promise<void>(resolve => setTimeout(resolve, 40));
      const draining = sender.drain(50, producer);
      await vi.advanceTimersByTimeAsync(51);
      expect(await draining).toBe(false);
      release();
      expect(await first).toBe("sent");
      expect(await stale).toBeUndefined();
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(await sender.drain()).toBe(true);
    } finally { release(); vi.useRealTimers(); }
  });

  it("lets a simultaneous reply start first and preserves reaction order", async () => {
    const order: string[] = [];
    const socket = {
      async sendMessage(_chat: string, content: { text?: string; react?: { text: string } }) {
        order.push(content.text ?? content.react!.text);
        return { key: { id: "sent" } };
      },
    } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), os.tmpdir());
    await Promise.all([
      sender.react("a@g.us", { id: "one" }, "start"),
      sender.react("a@g.us", { id: "one" }, "finish"),
      sender.reply("b@g.us", "Pong!"),
    ]);
    expect(order).toEqual(["Pong!", "start", "finish"]);
  });

  it("starts AI before WhatsApp finishes the initial reaction and tolerates reaction failure", async () => {
    let reject!: (reason: Error) => void;
    const reaction = new Promise<void>((_, fail) => { reject = fail; });
    const ask = vi.fn(async () => ({ answer: "answer" }));
    const command = createAiCommand({ isConfigured: true, ask } as unknown as AiService);
    const ctx = { ...makeCtx("audio"), react: vi.fn(async () => {}).mockReturnValueOnce(reaction) };
    const job = command.run(ctx, ["hello"], "hello");
    expect(ask).toHaveBeenCalledOnce();
    reject(new Error("offline"));
    await job;
    expect(ctx.reply).toHaveBeenCalledWith("answer");
    expect(ctx.react).toHaveBeenLastCalledWith("✅");
  });

  it("checks the transfer signal once more before the WhatsApp socket gets a queued file", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-sender-"));
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release=resolve; });
    const sendMessage = vi.fn(async () => { await hold; return { key:{id:"sent"} }; });
    const socket = {sendMessage} as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({dmOnly:false}), pino({level:"silent"}), tmp);
    const video = {kind:"video" as const, filePath:path.join(tmp,"sample.mp4"), mimetype:"video/mp4"};
    fs.writeFileSync(video.filePath,"test");
    const stop = new AbortController();
    try {
      const first = sender.sendMedia("1@g.us",video);
      const waiting = downloadSignal.run(stop.signal,()=>sender.sendMedia("2@g.us",video));
      expect(sender.getQueueStats()[1]?.queued).toBe(1);
      stop.abort(new JobCancelledError());
      release();
      await expect(waiting).rejects.toBeInstanceOf(JobCancelledError);
      await first;
      expect(sendMessage).toHaveBeenCalledOnce();
      expect(sender.mediaCapacity.snapshot().outstanding).toBe(0);
    } finally { release(); fs.rmSync(tmp,{recursive:true,force:true}); }
  });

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
      await Promise.resolve();
      expect(order).toEqual([`${a} start`]);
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
    const store = groupStore();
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

  it("rejects corrupt videos before saving a sound draft even for GIFs or explicit drafts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sound-invalid-"));
    const drafts = createSoundStickerDraftStore();
    try {
      const env = parseEnv({ OWNER_NUMBERS: "10000001", DB_PATH: path.join(root, "test.db") });
      const service = new StickerService(env, pino({ level: "silent" }));
      const command = createSoundStickerCropCommand(service, true, ".", drafts);
      for (const mode of ["video", "gif", "draft"]) {
        const ctx = makeCtx("video");
        const filePath = path.join(root, "broken.mp4");
        fs.writeFileSync(filePath, "not a movie");
        ctx.quoted.media.rawMediaMessage.gifPlayback = mode === "gif";
        ctx.downloadMedia.mockResolvedValue({ filePath, cleanup() { fs.unlinkSync(filePath); } });
        const args = mode === "draft" ? ["draft"] : [];
        await command.run(ctx, args, args.join(" "));
        expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("tidak dapat dibaca"));
        expect(ctx.sendSoundSticker).not.toHaveBeenCalled();
        expect(fs.existsSync(filePath)).toBe(false);
        expect(drafts.size).toBe(0);
      }
    } finally {
      drafts.clear();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("applies 64p and 15fps to direct and two-step video without shrinking the sticker canvas", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sound-detail-"));
    const drafts = createSoundStickerDraftStore();
    try {
      const env = parseEnv({ OWNER_NUMBERS: "10000001", DB_PATH: path.join(root, "test.db") });
      const logger = pino({ level: "silent" });
      const info = vi.spyOn(logger, "info");
      const service = new StickerService(env, logger);
      const cmd = createSoundStickerCropCommand(service, true, ".", drafts);
      const video = path.join(root, "source.mp4");
      const silent = path.join(root, "silent.mp4");
      execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=s=180x320:r=30",
        "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "1", "-c:v", "libx264", "-c:a", "aac", video]);
      execFileSync("ffmpeg", ["-v", "error", "-i", video, "-c:v", "copy", "-an", silent]);
      const outputs: Buffer[] = [];
      const run = async (kind: "video" | "audio", filePath: string, args: string[]) => {
        const ctx = makeCtx(kind);
        ctx.downloadMedia.mockResolvedValue({ filePath, cleanup() {} });
        await cmd.run({ ...ctx, sendSoundSticker: async payload => {
          outputs.push(fs.readFileSync(payload.stickerFilePath));
          return "fixture";
        } }, args, args.join(" "));
      };
      await run("video", video, ["64p", "15fps"]);
      expect(outputs).toHaveLength(1);
      await run("video", silent, ["64p", "15fps"]);
      expect(drafts.size).toBe(1);
      await run("audio", video, []);
      expect(drafts.size).toBe(0);
      expect(outputs).toHaveLength(2);
      for (const output of outputs) {
        const metadata = await sharp(output).metadata();
        expect(metadata.width).toBe(512);
        expect(metadata.height).toBe(512);
        expect(metadata.pages).toBe(15);
      }
      const frames = info.mock.calls.filter(call => call[1] === "Animated WebP sticker encoded");
      expect(frames).toHaveLength(2);
      for (const [profile] of frames) expect(profile).toMatchObject({ detail: 64, fps: 15 });
      expect(fs.readdirSync(path.join(root, "tmp"))).toHaveLength(0);
    } finally {
      drafts.clear();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("passes the wait count from the service to .toimg and .sac, and rejects a full queue before download", async () => {
    const soundResult = { stickerFilePath: "sticker", audioFilePath: "audio", cleanup() {} };
    const sticker = {
      isQueueFull: false,
      defaultPackMeta: { packName: "test", publisher: "test" },
      probeSoundVideo: async () => ({ hasAudio: true }),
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

  it("Bot 2 cancels quoted sound drafts in three groups under pressure with missing encoders", async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),"bot2-sound-controls-"));
    const store=groupStore(), registry=new CommandRegistry(), drafts=createSoundStickerDraftStore();
    const guard=new AdaptiveResourceGuard(), probe=vi.fn(async () => "");
    const monitor=new ResourceMonitor(parseEnv({ OWNER_NUMBERS:"10000001", DB_PATH:path.join(root,"bot.db") }),probe);
    guard.observe({host:90,service:0,cpu:0,lag:0});
    const router=new CommandRouter({prefixes:["."],accessMode:"whitelist",store,registry,
      mediaCapacity:new MediaCapacity(undefined,6,undefined,guard),
      preflight:(name,args,ctx)=>monitor.check(name,args,ctx.quoted?.media ?? undefined)});
    registry.register(createSoundStickerCropCommand({} as StickerService,true,".",drafts));
    registry.register(createSoundStickerCommand({} as StickerService,true,".",drafts));
    store.addWhitelistedGroup({jid:"3@g.us",name:"test",addedBy:"test"});
    try {
      const inputs=[".sa batal",".sac RESET",".ssound cancel"].map((text,i)=>{
        const ctx={...makeCtx("audio"),text,isGroup:true,chatId:(i+1)+"@g.us"};
        const filePath=path.join(root,String(i));
        fs.writeFileSync(filePath,"sample");
        drafts.set(draftKey(ctx),{storedKind:"visual",visualKind:"sticker",filePath});
        return ctx;
      });
      await Promise.all(inputs.map(ctx=>router.dispatch(ctx)));
      expect(probe).not.toHaveBeenCalled();
      expect(drafts.size).toBe(0);
      expect(fs.readdirSync(root)).toEqual([]);
      for (const ctx of inputs) {
        expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("berhasil dibatalkan"));
        expect(ctx.downloadMedia).not.toHaveBeenCalled();
      }
    } finally { drafts.clear(); store.close(); fs.rmSync(root,{recursive:true,force:true}); }
  });

  it("does not pair queued audio with a replacement sound sticker draft", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),"bot2-sound-version-"));
    const drafts = createSoundStickerDraftStore(), store = groupStore(), registry = new CommandRegistry();
    const guard = new AdaptiveResourceGuard(), mediaCapacity = new MediaCapacity(undefined,6,undefined,guard);
    const router = new CommandRouter({prefixes:["."],accessMode:"whitelist",store,registry,mediaCapacity});
    registry.register(createSoundStickerCropCommand({} as StickerService,true,".",drafts));
    const ctx = {...makeCtx("audio"),text:".sac"};
    const key = draftKey(ctx);
    const observe = (host:number) => guard.observe({host,service:0,cpu:0,lag:0});
    const save = (name:string) => {
      const filePath = path.join(tmp,name);
      fs.writeFileSync(filePath,"test");
      drafts.set(key,{storedKind:"visual",visualKind:"sticker",filePath});
    };
    try {
      save("first");
      observe(75);
      const work = router.dispatch(ctx);
      await vi.waitFor(()=>expect(mediaCapacity.snapshot().waiting).toBe(1));
      await router.dispatch({...ctx,text:".sac reset"});
      expect(drafts.get(key)).toBeUndefined();
      save("second");
      for(let i=0;i<6;i++) observe(0);
      await work;
      expect(ctx.downloadMedia).not.toHaveBeenCalled();
      expect(drafts.get(key)?.filePath).toBe(path.join(tmp,"second"));
    } finally {
      for(let i=0;i<9;i++) observe(0);
      drafts.clear();
      store.close();
      fs.rmSync(tmp,{recursive:true,force:true});
    }
  });

  it("keeps the Sound Sticker draft if capacity runs out during download", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-queued-draft-"));
    const drafts = createSoundStickerDraftStore();
    try {
      const ctx = makeCtx("audio");
      const filePath = path.join(tmp, "visual.webp");
      fs.writeFileSync(filePath, "fixture");
      drafts.set(draftKey(ctx), { storedKind: "visual", visualKind: "sticker", filePath });
      const sticker = {
        isQueueFull: false,
        defaultPackMeta: { packName: "test", publisher: "test" },
        createSoundStickerFromPair: async () => { throw new MediaQueueFullError(); },
      };

      await createSoundStickerCropCommand(sticker as unknown as StickerService, true, ".", drafts)
        .run(ctx, [], "");
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Antrean penuh"));
      expect(drafts.get(draftKey(ctx))?.filePath).toBe(filePath);
      expect(fs.existsSync(filePath)).toBe(true);
      expect(ctx.sendSoundSticker).not.toHaveBeenCalled();
    } finally {
      drafts.clear();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Chat isolation and temp cleanup", () => {
  const a = "1@g.us";
  const b = "2@g.us";
  const user = "10001@s.whatsapp.net";
  const other = "10002@s.whatsapp.net";

  function chat(chatId: string, senderId = user, kind: "sticker" | "audio" = "audio") {
    const ctx = makeCtx(kind);
    return { ...ctx, quoted: { ...ctx.quoted, stanzaId: "reply" }, chatId, isGroup: chatId.endsWith("@g.us"), senderId, senderPn: senderId };
  }

  it("Bot 2 reserves inspection before transfer across twelve groups and keeps text responsive", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-probe-"));
    const store = groupStore(), registry = new CommandRegistry(), guard = new AdaptiveResourceGuard();
    const mediaCapacity = new MediaCapacity(undefined,6,undefined,guard);
    const router = new CommandRouter({ prefixes:["."], accessMode:"whitelist", registry, store, mediaCapacity });
    let unlock!: () => void;
    const hold = new Promise<void>(resolve => { unlock = resolve; });
    const requests: Promise<void>[] = [];
    try {
      const service = new StickerService(parseEnv({ OWNER_NUMBERS:"10000001", DB_PATH:path.join(root,"bot.db") }),pino({level:"silent"}));
      registry.register(createMediaInfoCommand(service));
      registry.register(pingCommand);
      const file = path.join(root,"fixture.ogg");
      execFileSync("ffmpeg",["-v","error","-f","lavfi","-i","anullsrc=r=48000","-t","0.1","-c:a","libopus",file]);
      let active=0, peak=0;
      const cleanup = vi.fn(()=>{active--;});
      const downloadMedia = vi.fn(async () => {
        peak = Math.max(peak, ++active);
        await hold;
        return { filePath:file, cleanup };
      });
      const groups = Array.from({length:13},(_,i)=>{
        const jid = "sim-"+i+"@g.us";
        store.addWhitelistedGroup({jid,name:jid,addedBy:"test"});
        return {...chat(jid),text:".mediainfo",msgId:String(i),downloadMedia};
      });
      for (const ctx of groups.slice(0,12)) requests.push(router.dispatch(ctx));
      await vi.waitFor(()=>expect(mediaCapacity.snapshot().waiting).toBe(6));
      expect(downloadMedia).toHaveBeenCalledTimes(1);
      expect(service.getQueueStats()).toContainEqual(expect.objectContaining({name:"Sticker (ringan)",running:1,queued:5}));
      await router.dispatch(groups[12]!);
      expect(groups[12]!.reply).toHaveBeenCalledWith(expect.stringContaining("Antrean penuh"));
      const ping=chat(b);
      await router.dispatch({...ping,text:".ping"});
      expect(ping.reply).toHaveBeenCalledWith(expect.stringContaining("Pong"));
      unlock();
      await Promise.all(requests);
      expect(peak).toBe(1);
      expect(cleanup).toHaveBeenCalledTimes(12);
      expect(active).toBe(0);
      expect(guard.running).toBe(0);
      for (const ctx of groups.slice(0,12))
        expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("OPUS"),{linkPreview:false});
    } finally {
      unlock();
      await Promise.allSettled(requests);
      store.close();
      fs.rmSync(root,{recursive:true,force:true});
    }
  });

  it("Bot 2 blocks image workers and inspection before probes at critical RAM, preserving controls", async () => {
    const store = groupStore(), registry = new CommandRegistry(), guard = new AdaptiveResourceGuard();
    const mediaCapacity = new MediaCapacity(undefined,6,undefined,guard);
    const preflight = vi.fn(async () => undefined);
    const router = new CommandRouter({ prefixes:["."], accessMode:"whitelist", registry, store, mediaCapacity, preflight });
    const service = {queueLocalMedia:vi.fn(),defaultPackMeta:{packName:"test",publisher:"test"}};
    const ai = {isConfigured:true,analyzeStateless:vi.fn()};
    registry.register(createMediaInfoCommand(service));
    registry.register(createScanQrCommand(service));
    registry.register(createReceiptCommand(service,ai));
    registry.register(createImgPromptCommand(service,ai));
    guard.observe({host:90,service:0,cpu:0,lag:0});
    try {
      const dm=chat(user), qr=chat(a), prompt=chat(b);
      for (const ctx of [dm,qr,prompt]) {
        ctx.quoted.media = {...ctx.quoted.media,kind:"document",mimetype:"image/png"};
      }
      for (const [ctx,text] of [[chat(a),".mediainfo"],[qr,".scanqr"],[prompt,".imgprompt"],[dm,".receipt api"]] as const) {
        await router.dispatch({...ctx,text});
        expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Memori"));
        expect(ctx.downloadMedia).not.toHaveBeenCalled();
      }
      expect(preflight).not.toHaveBeenCalled();
      expect(guard.limited).toBe(4);
      await router.dispatch({...dm,text:".receipt batal"});
      expect(dm.reply).toHaveBeenLastCalledWith(expect.stringContaining("Draf kosong"),{linkPreview:false});
      await router.dispatch({...qr,text:".receipt api"});
      expect(qr.reply).toHaveBeenLastCalledWith(expect.stringContaining("DM pribadi"),{linkPreview:false});
      await router.dispatch({...prompt,quoted:null,text:".mediainfo"});
      expect(prompt.reply).toHaveBeenLastCalledWith(expect.stringContaining("Balas video"));
      expect(service.queueLocalMedia).not.toHaveBeenCalled();
      expect(ai.analyzeStateless).not.toHaveBeenCalled();
    } finally { store.close(); }
  });

  it("keeps ping and light stickers live, cancels paused work and never revives a revoked group", async () => {
    const store = groupStore(), registry = new CommandRegistry(), guard = new AdaptiveResourceGuard();
    const mediaCapacity = new MediaCapacity(undefined, 6, undefined, guard);
    const c = "3@g.us";
    store.addWhitelistedGroup({jid:c,name:c,addedBy:"test"});
    const router = new CommandRouter({ prefixes:["."], accessMode:"whitelist", registry, store, mediaCapacity });
    const started: string[] = [];
    registry.register(pingCommand);
    registry.register(createBatalCommand(router.jobs));
    for (const name of ["bratvid", "s"]) registry.register({
      name, category:"media", description:"fixture", async run(ctx) { started.push(ctx.msgId); },
    });
    const submit = (chatId: string, msgId: string, text = ".bratvid test") =>
      router.dispatch({...chat(chatId,user,"sticker"), msgId, text});
    const observe = (host:number) => guard.observe({host,service:10,cpu:0,lag:0});
    observe(75);
    const work = [submit(a,"A1"),submit(a,"A2"),submit(b,"B1"),submit(c,"C1")];
    try {
      await vi.waitFor(() => expect(mediaCapacity.snapshot().waiting).toBe(4));
      const ticket = router.jobs.list(draftKey(chat(b)))[0]!;
      await submit(a,"wrong",".batal " + ticket.id);
      expect(mediaCapacity.snapshot().waiting).toBe(4);
      await submit(b,"cancel",".batal " + ticket.id);
      store.removeWhitelistedGroup(c);
      expect(mediaCapacity.snapshot().waiting).toBe(2);
      observe(90);
      const critical = chat(a);
      await router.dispatch({...critical, text:".bratvid test"});
      expect(critical.reply).toHaveBeenCalledWith(expect.stringContaining("Memori"));
      expect(guard.snapshot().limited).toBe(1);
      const ping = chat(b);
      await router.dispatch({...ping,text:".ping"});
      expect(ping.reply).toHaveBeenCalledWith(expect.stringContaining("Pong"));
      await submit(a,"light",".s");
      expect(started).toEqual(["light"]);
      expect(store.getCommandStats().map(s=>s.command)).not.toContain("bratvid");
      for (let i=0; i<5; i++) observe(20);
      expect(started).toEqual(["light"]);
      observe(20);
      await Promise.all(work);
      expect(started).toEqual(["light","A1","A2"]);
      expect(store.getCommandStats()).toContainEqual(expect.objectContaining({command:"bratvid",count:2}));
      expect(router.jobs.snapshot()).toEqual([]);
    } finally {
      for (let i=0; i<9; i++) observe(0);
      await Promise.allSettled(work);
      store.close();
    }
  });

  it("limits queue control to sender + chat, returns slots immediately and preserves turns", async () => {
    const store = groupStore();
    const registry = new CommandRegistry();
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
    registry.register(createAntreanCommand(router.jobs));
    registry.register(createBatalCommand(router.jobs));
    const queue = new MediaJobQueue(1, 4);
    const order: string[] = [];
    let start!: () => void;
    let finish!: () => void;
    const first = new Promise<void>(resolve => { start = resolve; });
    const second = new Promise<void>(resolve => { finish = resolve; });
    registry.register({
      name: "work", aliases: ["job"], category: "media", description: "fixture",
      async run(ctx) {
        await Promise.resolve();
        await queue.add(async () => {
          order.push(ctx.msgId);
          if (ctx.msgId === "A1") await first;
          if (ctx.msgId === "B1") await second;
        });
      },
    });
    const submit = (chatId: string, msgId: string, sender = user) =>
      router.dispatch({ ...chat(chatId, sender), msgId, text: ".job secret" });
    const request = async (chatId: string, text: string, sender = user) => {
      const reply = vi.fn(async (_text: string) => "ok");
      await router.dispatch({ ...chat(chatId, sender), text, reply });
      return reply.mock.calls[0]![0];
    };
    const tasks = [submit(a, "A1"), submit(a, "A2"), submit(a, "A3", other), submit(b, "B1"), submit(user, "DM1")];
    try {
      await vi.waitFor(() => expect(queue.isFull).toBe(true));
      expect(router.jobs.snapshot()).toMatchObject([{category:"media",stage:"proses",running:1,queued:4}]);
      const list = await request(a, ".antrean");
      expect(list).not.toContain("secret");
      expect(list.match(/#/g)).toHaveLength(2);
      const id = list.match(/#(\d+) • \.job • menunggu/)![1]!;
      for (const [where, who] of [[a, other], [b, user], [user, user]] as const) {
        expect(await request(where, ".antrean", who)).not.toContain(id);
        expect(await request(where, ".batal " + id, who)).toContain("tidak ditemukan");
      }
      expect(await request(a, ".batal " + id + " 2")).toContain(".antrean");
      expect(queue.size).toBe(4);
      const twice = await Promise.all([request(a, ".batal #" + id), request(a, ".batal " + id)]);
      expect(twice.filter(t => t.includes("dibatalkan"))).toHaveLength(1);
      expect(queue.size).toBe(3);
      expect(queue.isFull).toBe(false);
      tasks.push(submit(a, "A4"));
      const next = (await request(b, ".antrean")).match(/#(\d+)/)![1]!;
      start();
      await vi.waitFor(() => expect(order).toEqual(["A1", "B1"]));
      expect(await request(b, ".batal " + next)).toContain("tidak bisa dibatalkan");
      finish();
      await Promise.all(tasks);
      expect(order).toEqual(["A1", "B1", "DM1", "A3", "A4"]);
      expect(await request(a, ".antrean")).toContain("Tidak ada");
      expect(router.perf.report(".", "work")).toContain("• 5 • 0");
    } finally {
      start();
      finish();
      await Promise.all(tasks);
      store.close();
    }
  });

  it("cancels queued .dl and .toimg independently and cleans up without a failure reply", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-cancel-"));
    const store = groupStore();
    const registry = new CommandRegistry();
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
    const env = parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db"), DOWNLOAD_CONCURRENCY: "1" });
    const log = pino({ level: "silent" });
    const service = new DownloaderService(env, store, log);
    const sticker = new StickerService(env, log);
    const ai = new AiService(env,store,log);
    const sender = new Sender(()=>null,new IntakeFilter({dmOnly:false}),log,path.join(root,"tmp"));
    const epoch = Date.now();
    const monitor = new QueueMonitor(root,epoch,router.jobs,()=>[
      ...sender.getQueueStats(),service.getQueueStats(),service.getMetadataQueueStats(),...sticker.getQueueStats(),ai.getQueueStats(),
    ]);
    fs.writeFileSync(path.join(root,"wa-health.json"),JSON.stringify({updatedAtMs:epoch,monitoring:{queueEpoch:epoch}}));
    registry.register(createDlCommand(service));
    registry.register(createToImgCommand(sticker));
    registry.register(createAntreanCommand(router.jobs));
    registry.register(createBatalCommand(router.jobs));
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const queues = [(service as unknown as { queue: MediaJobQueue }).queue,
      (sticker as unknown as { heavyQueue: MediaJobQueue }).heavyQueue];
    const tasks = queues.map(queue => queue.add(() => blocker));
    const cleanup = vi.fn();
    const original = chat(a, user, "sticker");
    const reply = vi.fn(async (_text: string) => "ok");
    try {
      tasks.push(router.dispatch({ ...original, text: ".dl https://youtu.be/abcdef12345 https://youtu.be/abcdef12346" }));
      tasks.push(router.dispatch({ ...original, text: ".toimg", downloadMedia: async () => ({ filePath: "fixture", cleanup }) }));
      await vi.waitFor(() => expect(queues.map(queue => queue.size)).toEqual([1, 1]));
      monitor.publish();
      const live = readQueues(root);
      await router.dispatch({ ...chat(a), text: ".antrean", reply });
      const entries = reply.mock.calls[0]![0];
      for (const command of ["dl", "toimg"]) {
        const id = entries.split("\n").find(line => line.includes("• ." + command))!.split(" ")[0];
        expect(original.reply).toHaveBeenCalledWith(expect.stringContaining(id!));
        await router.dispatch({ ...chat(a), text: ".batal " + id, reply });
      }
      await Promise.all(tasks.slice(2));
      if (live.status !== "fresh") throw Error("Missing queue data");
      expect(live.lanes.filter(l=>l.queued)).toMatchObject([{name:"Downloader",queued:1},{name:"Komputasi bersama",queued:1}]);
      expect(live.jobs.reduce((n,j)=>n+j.queued,0)).toBe(2);
      expect(JSON.stringify(live)).not.toMatch(/https?:|@|abcdef|secret/i);
      expect(queues.map(queue => queue.size)).toEqual([0, 0]);
      monitor.publish();
      expect(readQueues(root)).toMatchObject({status:"fresh",jobs:[]});
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(original.sendMedia).not.toHaveBeenCalled();
      expect(original.react).not.toHaveBeenCalledWith("❌");
      expect(original.reply).toHaveBeenCalledTimes(2);
      expect(fs.readdirSync(path.join(root, "tmp"))).toEqual([]);
    } finally {
      // Even if an assertion fails, never release a queued synthetic URL to a real provider.
      store.removeWhitelistedGroup(a);
      release();
      await Promise.all(tasks);
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels only the waiting AI turn without consuming a provider request", async () => {
    const store = groupStore();
    const registry = new CommandRegistry();
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
    let release!: () => void;
    const blocker = new Promise<void>(resolve => { release = resolve; });
    const create = vi.fn(async () => {
      await blocker;
      return { id: "fixture", output_text: "response" };
    });
    const ai = new AiService(parseEnv({ OWNER_NUMBERS: "12345678", GEMINI_API_KEY: "fixture" }),
      store, pino({ level: "silent" }), undefined, { interactions: { create } });
    registry.register(createAiCommand(ai));
    registry.register(createBatalCommand(router.jobs));
    const waiting = chat(a, other);
    const first = router.dispatch({ ...chat(a), text: ".ai pertama" });
    const second = router.dispatch({ ...waiting, text: ".ai kedua" });
    try {
      await vi.waitFor(() => expect(ai.getQueueStats().queued).toBe(1));
      const id = router.jobs.list(draftKey(waiting))[0]!.id;
      await router.dispatch({ ...chat(a, other), text: ".batal " + id });
      await second;
      expect(waiting.reply).not.toHaveBeenCalled();
      expect(ai.getQueueStats()).toMatchObject({ running: 1, queued: 0 });
    } finally {
      release();
      await Promise.all([first, second]);
      store.close();
    }
    expect(create).toHaveBeenCalledTimes(1);
    expect(ai.getQueueStats()).toMatchObject({ running: 0, queued: 0 });
  });

  it("shares one yt-dlp metadata process across ten requests but keeps quality choices local", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-shared-"));
    const store = groupStore();
    const binary = vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    const lookup = vi.spyOn(ytDlp, "runYtDlp").mockResolvedValue({
      code: 0, timedOut: false, stderr: "",
      stdout: JSON.stringify({ title: "fixture", formats: [{ width: 1920, height: 1080, vcodec: "avc1" }] }),
    });
    try {
      const service = new DownloaderService(parseEnv({
        OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db"), COOKIES_DIR: root,
      }), store, pino({ level: "silent" }));
      const registry = new CommandRegistry();
      const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
      registry.register(createYtCommand(service));
      const urls = ["https://youtu.be/Abcdef12345?si=sample", "https://www.youtube.com/watch?v=Abcdef12345&t=7",
        "https://youtube.com/shorts/Abcdef12345"];
      const contexts = [chat(a), chat(b), chat(a, other), ...Array.from({ length: 7 }, (_, i) =>
        chat(i % 2 ? a : b, "tester" + i + "@s.whatsapp.net"))];
      await Promise.all(contexts.map((ctx, i) => router.dispatch({ ...ctx, text: ".yt " + urls[i % 3] })));
      expect(lookup).toHaveBeenCalledOnce();
      expect(lookup.mock.calls[0]![0].at(-1)).toBe("https://www.youtube.com/watch?v=Abcdef12345");
      for (const [i, ctx] of contexts.entries()) {
        expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("1080p"));
        expect(service.getPendingYoutubeChoice(draftKey(ctx))?.url).toBe(urls[i % 3]);
        expect(router.jobs.list(draftKey(ctx))).toEqual([]);
      }
      const download = vi.spyOn(service, "download").mockResolvedValue({ files: [], errors: ["fixture"], async cleanup() {} });
      await router.dispatch({ ...chat(a, other), text: ".yt 0" });
      await router.dispatch({ ...chat(b), text: ".yt 4" });
      await router.dispatch({ ...chat(a), text: ".yt 1" });
      expect(download.mock.calls.map(([arg]) => [arg.url, arg.quality])).toEqual([[urls[1], "1080"], [urls[0], "360"]]);
      await service.analyzeYoutube(urls[0]!);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      binary.mockRestore();
      lookup.mockRestore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps shared queued lookups alive until the last caller cancels", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-cancel-"));
    const store = groupStore();
    const binary = vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const lookup = vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async () => {
      await blocked;
      return { code: 0, timedOut: false, stderr: "", stdout: '{"title":"fixture"}' };
    });
    const tasks: Promise<unknown>[] = [];
    try {
      const service = new DownloaderService(parseEnv({
        OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db"), COOKIES_DIR: root, DOWNLOAD_CONCURRENCY: "1",
      }), store, pino({ level: "silent" }));
      const registry = new CommandRegistry();
      const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
      registry.register(createYtCommand(service));
      registry.register(createBatalCommand(router.jobs));
      const queue = (ctx: ReturnType<typeof chat>, video: string) => {
        tasks.push(router.dispatch({ ...ctx, text: ".yt https://youtu.be/" + video }));
        return router.jobs.list(draftKey(ctx)).at(-1)!.id;
      };
      tasks.push(service.analyzeYoutube("https://youtu.be/abcdef12345"));
      const first = chat(a);
      const second = chat(b);
      const id = queue(first, "Abcdef12345");
      const peer = queue(second, "Abcdef12345");
      expect(service.getMetadataQueueStats()).toMatchObject({ running: 1, queued: 1 });
      expect(router.jobs.snapshot()).toMatchObject([{category:"downloader",stage:"metadata",running:0,queued:2}]);
      expect(service.getQueueStats()).toMatchObject({ running: 0, queued: 0 });
      await router.dispatch({ ...chat(b), text: ".batal " + id });
      expect(first.reply).toHaveBeenCalledWith(expect.stringContaining(id));
      expect(second.reply).toHaveBeenCalledWith(expect.stringContaining(peer));
      expect(router.jobs.list(draftKey(first))).toHaveLength(1);
      await router.dispatch({ ...chat(a), text: ".batal " + id });
      expect(service.getMetadataQueueStats().queued).toBe(1);
      expect(router.jobs.snapshot()).toMatchObject([{queued:1}]);
      const last = queue(first, "abcdefghijk");
      expect(service.getMetadataQueueStats().queued).toBe(2);
      await router.dispatch({ ...chat(a), text: ".batal " + last });
      expect(service.getMetadataQueueStats().queued).toBe(1);
      release();
      await Promise.all(tasks);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(service.getPendingYoutubeChoice(draftKey(first))).toBeUndefined();
      expect(service.getPendingYoutubeChoice(draftKey(second))?.url).toContain("Abcdef12345");
      expect(service.getMetadataQueueStats()).toMatchObject({ running: 0, queued: 0 });
    } finally {
      release();
      await Promise.allSettled(tasks);
      binary.mockRestore();
      lookup.mockRestore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["cancel", "replace", "shared", "active"])("detaches metadata on .yt 0 or replacement (%s)", async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-detach-"));
    const store = groupStore();
    const binary = vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const lookup = vi.spyOn(ytDlp, "runYtDlp").mockImplementation(async (_args, _timeout, _startup, signal) => {
      await hold;
      signal?.throwIfAborted();
      return { code: 0, timedOut: false, stderr: "", stdout: '{"title":"fixture"}' };
    });
    const tasks: Promise<unknown>[] = [];
    try {
      const service = new DownloaderService(parseEnv({
        OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db"), COOKIES_DIR: root, DOWNLOAD_CONCURRENCY: "1",
      }), store, pino({ level: "silent" }));
      const registry = new CommandRegistry();
      const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
      registry.register(createYtCommand(service));
      registry.register(createAntreanCommand(router.jobs));
      const first = { ...chat(a), quoted: null, isOwner: mode === "replace" };
      const second = { ...chat(b), quoted: null };
      const url = "https://youtu.be/Abcdef12345";
      const newer = "https://youtu.be/abcdefghijk";
      if (mode !== "active") tasks.push(service.analyzeYoutube("https://youtu.be/Busy0000001"));
      tasks.push(router.dispatch({ ...first, text: ".yt " + url }));
      if (mode === "shared" || mode === "active") tasks.push(router.dispatch({ ...second, text: ".yt " + url }));
      const [old] = router.jobs.list(draftKey(first));
      expect(old).toBeDefined();
      if (mode === "replace") tasks.push(router.dispatch({ ...first, text: ".yt " + newer }));
      else await router.dispatch({ ...first, text: ".yt 0" });
      expect(router.jobs.list(draftKey(first)).some(job => job.id === old!.id)).toBe(false);
      if (mode !== "replace") {
        await router.dispatch({ ...first, text: ".antrean" });
        expect(first.reply).toHaveBeenCalledWith(expect.stringContaining("Tidak ada pekerjaanmu"));
      }
      expect(service.getMetadataQueueStats().queued).toBe(mode === "shared" || mode === "replace" ? 1 : 0);
      if (mode === "active") {
        const signal = lookup.mock.calls[0]![3];
        expect(signal?.aborted).toBe(false);
        await router.dispatch({ ...second, text: ".yt 0" });
        expect(signal?.aborted).toBe(true);
        expect(router.jobs.list(draftKey(second))).toEqual([]);
      }
      release();
      await Promise.all(tasks);
      await vi.waitFor(() => expect(service.getMetadataQueueStats()).toMatchObject({ running: 0, queued: 0 }));
      const queries = lookup.mock.calls.map(([args]) => args.at(-1)!);
      expect(queries.filter(q => q.endsWith("Abcdef12345"))).toHaveLength(mode === "shared" || mode === "active" ? 1 : 0);
      expect(service.getPendingYoutubeChoice(draftKey(first))?.url).toBe(mode === "replace" ? newer : undefined);
      expect(service.getPendingYoutubeChoice(draftKey(second))?.url).toBe(mode === "shared" ? url : undefined);
      if (mode === "active") expect(service.providerReport()).not.toContain("yt-dlp publik");
    } finally {
      release();
      await Promise.allSettled(tasks);
      binary.mockRestore();
      lookup.mockRestore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("offers unverified targets on metadata timeout only with a backup and keeps the 1080p choice", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-lookup-"));
    const store = groupStore();
    const binary = vi.spyOn(ytDlp, "hasSystemBinary").mockReturnValue(true);
    const lookup = vi.spyOn(ytDlp, "runYtDlp").mockResolvedValue({ code: null, timedOut: true, stderr: "", stdout: "" });
    try {
      const env = parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db"), COOKIES_DIR: root });
      const service = (keys: string[]) => new DownloaderService({ ...env, jerexdApiKeys: keys }, store, pino({ level: "silent" }));
      const url = "https://youtu.be/abcdef12345";
      await expect(service([]).analyzeYoutube(url)).rejects.toThrow("belum merespons");
      const backup = service(["fixture"]);
      const yt = createYtCommand(backup);
      const ctx = chat(a);
      const download = vi.spyOn(backup, "download").mockResolvedValue({ files: [], errors: ["fixture"], async cleanup() {} });
      await yt.run(ctx, [url], url);
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("Ketersediaan belum pasti"));
      expect(download).not.toHaveBeenCalled();
      lookup.mockClear();
      await yt.run(ctx, [url], url);
      expect(lookup).not.toHaveBeenCalled();
      await yt.run(ctx, ["4"], "4");
      expect(download).toHaveBeenCalledWith(expect.objectContaining({ url, quality: "1080" }));
      lookup.mockResolvedValue({ code: 1, timedOut: false, stderr: "Private video", stdout: "" });
      await expect(service(["fixture"]).analyzeYoutube(url)).rejects.toThrow("privat");
    } finally {
      binary.mockRestore();
      lookup.mockRestore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps DM aliases together but isolates outgoing DMs and group members", () => {
    const lid = "101@lid";
    expect(draftKey({ ...chat(lid), senderLid: lid })).toBe(draftKey(chat(user)));
    expect(draftKey(chat(other))).not.toBe(draftKey(chat(user)));
    expect(draftKey(chat(a, other))).not.toBe(draftKey(chat(a)));
  });

  it("shares ssound and sac only in the original chat, including during a sweep", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-draft-"));
    const drafts = createSoundStickerDraftStore();
    const pair = vi.fn(async () => {
      expect(cleanStaleTempFiles(root, 0).deletedFiles).toBe(0);
      return { stickerFilePath: "result", audioFilePath: "audio", cleanup() {} };
    });
    const service = { defaultPackMeta: {}, isQueueFull: false, createSoundStickerFromPair: pair } as unknown as StickerService;
    const sound = createSoundStickerCommand(service, true, ".", drafts);
    const crop = createSoundStickerCropCommand(service, true, ".", drafts);
    try {
      const contexts = [chat(a), chat(b), chat(user), chat(a, other)];
      for (const [index, ctx] of contexts.entries()) {
        const filePath = path.join(root, String(index));
        fs.writeFileSync(filePath, "audio");
        ctx.downloadMedia.mockResolvedValue({ filePath, cleanup() {} });
        await sound.run(ctx, [], "");
      }
      expect(drafts.size).toBe(4);
      expect(cleanStaleTempFiles(root, 0).deletedFiles).toBe(0);
      await crop.run(chat(b), ["batal"], "batal");
      expect(fs.readdirSync(root).sort()).toEqual(["0", "2", "3"]);
      await crop.run(chat(a, user, "sticker"), [], "");
      expect(pair).toHaveBeenCalledWith(expect.objectContaining({ audioInputPath: path.join(root, "0") }));
      expect(fs.readdirSync(root).sort()).toEqual(["2", "3"]);
      expect(drafts.size).toBe(2);
    } finally {
      drafts.clear();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("isolates yt selection and cancellation across two groups, a DM and a second user", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-"));
    const store = groupStore();
    try {
      const downloader = new DownloaderService(parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "test.db") }), store, pino({ level: "silent" }));
      vi.spyOn(downloader, "analyzeYoutube").mockImplementation(async url => ({
        url, title: "Test", id: "test", durationSec: 10, uploader: "Test",
        options: [{ key: "720", label: "720p", estimatedBytes: null }],
      }));
      const download = vi.spyOn(downloader, "download").mockResolvedValue({ files: [], errors: ["fixture"], async cleanup() {} });
      const yt = createYtCommand(downloader);
      const contexts = [chat(a), chat(b), chat(user), chat(a, other)];
      for (const [index, ctx] of contexts.entries()) {
        const url = "https://youtu.be/GoldTest00" + index;
        await yt.run(ctx, [url], url);
      }
      const full = vi.spyOn(downloader, "isQueueFull", "get").mockReturnValue(true);
      await yt.run(chat(a), ["1"], "1");
      expect(download).not.toHaveBeenCalled();
      full.mockRestore();
      await yt.run(chat(b), ["0"], "0");
      for (const ctx of contexts) await yt.run(ctx, ["1"], "1");
      expect(download.mock.calls.map(([arg]) => arg.url)).toEqual([0, 2, 3].map(i => "https://youtu.be/GoldTest00" + i));
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cancels direct and selected YouTube jobs while paused without consuming another chat's menu", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-guard-"));
    const store = groupStore(), registry = new CommandRegistry(), guard = new AdaptiveResourceGuard();
    const capacity = new MediaCapacity(undefined, 6, undefined, guard);
    const router = new CommandRouter({ prefixes:["."], accessMode:"whitelist", registry, store, mediaCapacity:capacity });
    const service = new DownloaderService(parseEnv({OWNER_NUMBERS:"12345678",DB_PATH:path.join(root,"bot.db")}), store, pino({level:"silent"}));
    registry.register(createYtCommand(service,".",capacity));
    const download = vi.spyOn(service,"download").mockResolvedValue({files:[],errors:["test"],async cleanup(){}});
    const first = {...chat(a),quoted:null}, second = {...chat(b),quoted:null};
    const url = "https://youtu.be/Abcdef12345";
    const menu = {title:"test",menuId:"menu",url,options:[{key:"720",label:"720p"}]};
    const observe = (host:number) => guard.observe({host,service:0,cpu:0,lag:0});
    const jobs:Promise<void>[] = [];
    try {
      service.setPendingYoutubeChoice(draftKey(second),menu);
      observe(90);
      await router.dispatch({...second,text:".yt 1"});
      expect(service.getPendingYoutubeChoice(draftKey(second))).toBe(menu);
      for(let i=0;i<3;i++) observe(0);
      jobs.push(router.dispatch({...first,text:".yt 720 "+url}),router.dispatch({...second,text:".yt 1"}));
      await vi.waitFor(()=>expect(capacity.snapshot().waiting).toBe(2));
      await router.dispatch({...first,text:".yt 0"});
      expect(capacity.snapshot().waiting).toBe(1);
      expect(service.getPendingYoutubeChoice(draftKey(second))).toBe(menu);
      await router.dispatch({...second,text:".yt 0"});
      expect(capacity.snapshot().waiting).toBe(0);
      await Promise.all(jobs);
      expect(router.jobs.snapshot()).toEqual([]);
      expect(download).not.toHaveBeenCalled();
      expect(first.sendMedia).not.toHaveBeenCalled();
    } finally {
      for(let i=0;i<9;i++) observe(0);
      await Promise.allSettled(jobs);
      store.close();
      fs.rmSync(root,{recursive:true,force:true});
    }
  });

  it("unlinks a waiting YouTube transfer, stops the active provider and drops late files before delivery", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-transfer-"));
    const store = groupStore(), registry = new CommandRegistry();
    const service = new DownloaderService(parseEnv({OWNER_NUMBERS:"12345678",DB_PATH:path.join(root,"bot.db"),
      COOKIES_DIR:root, DOWNLOAD_CONCURRENCY:"1"}), store, pino({level:"silent"}));
    const router = new CommandRouter({prefixes:["."],accessMode:"whitelist",registry,store});
    registry.register(createYtCommand(service,".",new MediaCapacity()));
    const first = {...chat(a),quoted:null}, second = {...chat(b),quoted:null};
    const text = ".yt 720 https://youtu.be/Abcdef12345";
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const binary = vi.spyOn(ytDlp,"hasSystemBinary").mockReturnValue(true);
    const lookup = vi.spyOn(ytDlp,"runYtDlp").mockImplementation(async (_args,_ms,_start,signal) => {
      await hold;
      signal?.throwIfAborted();
      return {code:1,timedOut:false,stdout:"",stderr:"test"};
    });
    const jobs: Promise<void>[] = [];
    try {
      jobs.push(router.dispatch({...first,text}));
      await vi.waitFor(()=>expect(lookup).toHaveBeenCalledOnce());
      jobs.push(router.dispatch({...second,text}));
      await vi.waitFor(()=>expect(service.getQueueStats().queued).toBe(1));
      await router.dispatch({...second,text:".yt 0"});
      expect(service.getQueueStats().queued).toBe(0);
      expect(lookup.mock.calls[0]?.[3]?.aborted).toBe(false);
      await router.dispatch({...first,text:".yt 0"});
      expect(lookup.mock.calls[0]?.[3]?.aborted).toBe(true);
      release();
      await Promise.all(jobs);
      expect(lookup).toHaveBeenCalledOnce();
      expect(fs.readdirSync(path.join(root,"tmp"))).toEqual([]);
      const cleanup = vi.fn(async () => {});
      const late = vi.spyOn(service,"download").mockImplementation(async () => {
        await router.dispatch({...first,text:".yt 0"});
        return {files:[{kind:"video",filePath:"late.mp4"}],errors:[],cleanup};
      });
      await router.dispatch({...first,text:text+" https://youtu.be/abcdefghijk"});
      expect(late).toHaveBeenCalledOnce();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(first.sendMedia).not.toHaveBeenCalled();
      expect(router.jobs.snapshot()).toEqual([]);
    } finally {
      release();
      await Promise.allSettled(jobs);
      binary.mockRestore();
      lookup.mockRestore();
      store.close();
      fs.rmSync(root,{recursive:true,force:true});
    }
  });

  it("cancels a yt search during preflight without waiting for the command cooldown", async () => {
    const store = groupStore();
    const registry = new CommandRegistry();
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const router = new CommandRouter({
      prefixes: ["."], accessMode: "whitelist", registry, store,
      preflight: async (_, args) => { if (args[0] !== "0") await hold; return undefined; },
    });
    const run = vi.fn(async () => {});
    registry.register({ ...createYtCommand({} as DownloaderService), run });
    const ctx = { ...chat(a), isOwner: false, quoted: null };
    try {
      const delayed = router.dispatch({ ...ctx, text: ".yt https://youtu.be/GoldTest001" });
      await router.dispatch({ ...ctx, text: ".yt 0" });
      release();
      await delayed;
      expect(run).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledWith(expect.anything(), ["0"], "0");
    } finally { release(); store.close(); }
  });

  it("only publishes the newest yt menu, even after cancellation, stale replies or a late alternative", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-order-"));
    const store = groupStore();
    try {
      const service = new DownloaderService(parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db") }), store, pino({ level: "silent" }));
      const yt = createYtCommand(service);
      const old = "https://youtu.be/GoldTest001";
      const latest = "https://youtu.be/GoldTest002";
      const ctx = { ...chat(a), quoted: null, reply: vi.fn(async (_text: string): Promise<string | undefined> => "new") };
      const key = draftKey(ctx);
      let resume!: () => void;
      const delay = () => new Promise<void>(resolve => { resume = resolve; });
      vi.spyOn(service, "analyzeYoutube").mockImplementation(async url => {
        if (url === old) await delay();
        return { url, title: url, id: "test", durationSec: 10, uploader: "Test",
          options: [{ key: "720", label: "720p", estimatedBytes: null }] };
      });
      const older = yt.run(ctx, [old], old);
      await yt.run(ctx, [latest], latest);
      resume();
      await older;
      expect(ctx.reply).toHaveBeenCalledOnce();
      const download = vi.spyOn(service, "download");
      for (const arg of ["1", "0"]) {
        await yt.run({ ...ctx, quoted: { ...chat(a).quoted, stanzaId: "old" } }, [arg], arg);
        expect(service.getPendingYoutubeChoice(key)?.url).toBe(latest);
      }
      expect(download).not.toHaveBeenCalled();
      const cancelled = yt.run(ctx, [old], old);
      await yt.run(ctx, ["0"], "0");
      resume();
      await cancelled;
      expect(service.getPendingYoutubeChoice(key)).toBeUndefined();
      ctx.reply.mockResolvedValueOnce(undefined);
      await yt.run(ctx, [latest], latest);
      expect(service.getPendingYoutubeChoice(key)).toBeUndefined();

      const filePath = path.join(root, "late.mp4");
      const cleanup = vi.fn(async () => { fs.rmSync(filePath, { force: true }); });
      download.mockImplementationOnce(async () => {
        await delay();
        fs.writeFileSync(filePath, "video");
        return { youtubeAlternative: { height: 360, file: { kind: "video", filePath } },
          files: [], errors: [], cleanup };
      });
      const late = yt.run(ctx, ["1080", old], "1080 " + old);
      await yt.run(ctx, [latest], latest);
      resume();
      await late;
      expect(cleanup).toHaveBeenCalledOnce();
      expect(ctx.reply).not.toHaveBeenCalledWith(expect.stringContaining("360p"));
      expect(service.getPendingYoutubeChoice(key)).toMatchObject({ menuId: "new", url: latest });
      download.mockResolvedValue({ files: [], errors: ["fixture"], async cleanup() {} });
      await yt.run({ ...ctx, quoted: { ...chat(a).quoted, stanzaId: "new" } }, ["1"], "1");
      expect(download.mock.calls.at(-1)?.[0].url).toBe(latest);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("offers a verified lower resolution in its original chat and delivers only on confirmation", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-yt-offer-"));
    const store = groupStore();
    try {
      const service = new DownloaderService(parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(root, "bot.db") }), store, pino({ level: "silent" }));
      const yt = createYtCommand(service);
      const ctx = chat(a);
      const source = path.join(root, "fixture.mp4");
      const url = "https://youtu.be/abcdef12345";
      const download = vi.spyOn(service, "download").mockImplementation(async () => {
        fs.writeFileSync(source, "video");
        return {
          youtubeAlternative: { height: 360, file: { kind: "video", filePath: source } },
          files: [], errors: [], async cleanup() { fs.rmSync(source, { force: true }); },
        };
      });
      await yt.run(ctx, ["1080", url], "1080 " + url);
      expect(ctx.sendMedia).not.toHaveBeenCalled();
      expect(ctx.reply).toHaveBeenCalledWith(expect.stringContaining("360p"));
      expect(store.getUserDownloadStats(ctx.senderId)).toEqual([]);
      const saved = service.getPendingYoutubeChoice(draftKey(ctx))?.saved?.file.filePath;
      expect(saved).toBeTruthy();
      const outsider = chat(b);
      await yt.run(outsider, ["1"], "1");
      expect(outsider.sendMedia).not.toHaveBeenCalled();
      expect(cleanStaleTempFiles(path.join(root, "tmp"), 0).deletedFiles).toBe(0);
      expect(fs.existsSync(saved!)).toBe(true);
      await Promise.all([yt.run(ctx, ["1"], "1"), yt.run(ctx, ["1"], "1")]);
      expect(ctx.sendMedia).toHaveBeenCalledTimes(1);
      expect(download).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(saved!)).toBe(false);
      expect(store.getUserDownloadStats(ctx.senderId)[0]?.count).toBe(1);
      await yt.run(ctx, ["1080", url], "1080 " + url);
      await yt.run(ctx, ["0"], "0");
      expect(fs.readdirSync(path.join(root, "tmp"))).toEqual([]);
      expect(ctx.sendMedia).toHaveBeenCalledTimes(1);
    } finally {
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("limits sound bytes per chat and globally, releases only revoked drafts", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "sound-quota-"));
    const drafts = createSoundStickerDraftStore();
    const grants = new GroupGrants();
    const service = { defaultPackMeta: {}, isQueueFull: false } as unknown as StickerService;
    const cmd = createSoundStickerCommand(service, true, ".", drafts);
    let n = 0;
    const save = async (id: string) => {
      const ctx = chat(id, "fixture" + ++n);
      const filePath = path.join(root, String(n));
      fs.writeFileSync(filePath, "");
      fs.truncateSync(filePath, 15 * 1048576);
      ctx.downloadMedia.mockResolvedValue({ filePath, cleanup() {} });
      await groupAccess.run(grants.capture(id), () => cmd.run(ctx, [], ""));
      return fs.existsSync(filePath);
    };
    try {
      for (let i = 0; i < 4; i++) expect(await save(a)).toBe(true);
      expect(await save(a)).toBe(false);
      for (let i = 0; i < 4; i++) expect(await save(b)).toBe(true);
      expect(await save("3@g.us")).toBe(false);
      grants.revoke(a);
      expect(drafts.size).toBe(4);
      expect(fs.readdirSync(root)).toHaveLength(4);
      expect(await save("3@g.us")).toBe(true);
      expect(cleanStaleTempFiles(root, 0).deletedFiles).toBe(0);
      drafts.clear();
      expect(fs.readdirSync(root)).toHaveLength(0);
    } finally {
      drafts.clear();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("expires a draft without removing another chat's file", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-expire-"));
    const drafts = createSoundStickerDraftStore();
    try {
      for (const ctx of [chat(a), chat(b)]) {
        const filePath = path.join(root, ctx.chatId);
        fs.writeFileSync(filePath, "audio");
        drafts.set(draftKey(ctx), { storedKind: "audio", filePath }, { ttl: ctx.chatId === a ? 10 : 60_000 });
      }
      await vi.waitFor(() => expect(fs.existsSync(path.join(root, a))).toBe(false));
      expect(cleanStaleTempFiles(root, 0).deletedFiles).toBe(0);
      expect(fs.readdirSync(root)).toEqual([b]);
    } finally {
      drafts.clear();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("waits for the surviving download and cleans it if its partner failed", async () => {
    const cleanup = vi.fn();
    const slow = new Promise<string>(resolve => setImmediate(() => resolve("file")));
    await expect(waitForMediaPair([Promise.reject(new Error("failed")), slow], cleanup)).rejects.toThrow("failed");
    expect(cleanup).toHaveBeenCalledWith("file");
  });

  it("protects queued files and job directories through upload and releases them on failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-clean-"));
    const store = groupStore();
    const registry = new CommandRegistry();
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store });
    const queue = new MediaJobQueue(1);
    const health = createHealthCommand({ cleanTemp: (age: number) => cleanStaleTempFiles(root, age) } as HealthService);
    const clean = () => health.run(chat(user), ["clean", "all"], "clean all");
    let release!: () => void;
    const blocker = queue.add(() => new Promise<void>(resolve => { release = resolve; }));
    const job = path.join(root, "download");
    const output = path.join(root, "output");
    const uploaded = vi.fn();
    registry.register({
      name: "test", category: "media", description: "fixture",
      async run() {
        fs.mkdirSync(tempPath(root, "download"));
        fs.writeFileSync(path.join(job, "source"), "media");
        await queue.add(async () => {
          fs.writeFileSync(tempPath(root, "output"), "converted");
        });
        await clean();
        uploaded(fs.readFileSync(output, "utf8"));
        throw new Error("simulated upload failure");
      },
    });
    const running = router.dispatch({ ...chat(a), text: ".test" });
    try {
      await vi.waitFor(() => expect(queue.size).toBe(1));
      fs.writeFileSync(path.join(root, "orphan"), "unused");
      await clean();
      expect(fs.readdirSync(root)).toEqual(["download"]);
      expect(fs.readFileSync(path.join(job, "source"), "utf8")).toBe("media");
      release();
      await running;
      expect(uploaded).toHaveBeenCalledWith("converted");
      await clean();
      expect(fs.readdirSync(root)).toEqual([]);
    } finally {
      release();
      await Promise.all([blocker, running]);
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
