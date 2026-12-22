import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEF_TAG_PREFIX, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, expect, it, vi } from "vitest";
import { IntakeFilter } from "../../src/core/intake.js";
import * as sound from "../../src/services/media/audio-sticker-proto.js";
import { Sender } from "../../src/core/sender.js";
import { CommandPerf, preparationNotice } from "../../src/services/health/command-perf.js";

afterEach(() => vi.useRealTimers());

function fixture(dir = os.tmpdir(), pause?: Promise<void>) {
  const perf = new CommandPerf();
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const ids: string[] = [];
  const socket = {
    ws,
    async sendMessage(_chat: string, _content: unknown, { messageId }: { messageId: string }) {
      ids.push(messageId);
      if (ids.length === 1) await pause;
      return { key: { id: messageId } };
    },
  } as unknown as WASocket;
  const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), dir);
  function ack(index: number, error?: string) {
    const id = ids[index]!;
    ws.emit(DEF_TAG_PREFIX + id, { tag: "ack", attrs: { id, class: "message", error } });
  }
  return { perf, ws, sender, ack };
}

it.each(["accepted", "rejected", "timeout", "closed", "offline"])("confirms deletion outside the text queue (%s)", async mode => {
  vi.useFakeTimers();
  const { sender, ws, ack } = fixture();
  ws.isOpen = mode !== "offline";
  const deletion = sender.deleteMessage("a", { id: "original", remoteJid: "a" });
  await vi.advanceTimersByTimeAsync(2);
  if (mode !== "offline") {
    expect(sender.getDeliveryStats().pendingAcks).toBe(1);
    expect(await sender.reply("b", "ping")).toBeTruthy();
    if (mode === "closed") ws.emit("close");
    else if (mode === "timeout") await vi.advanceTimersByTimeAsync(10_001);
    else ack(0, mode === "rejected" ? "403" : undefined);
    ack(0); // A duplicate or late success must not replace the first outcome.
  }
  expect(await deletion).toBe(mode === "accepted" || mode === "rejected" ? mode : "unconfirmed");
  expect(sender.getDeliveryStats().pendingAcks).toBe(0);
  expect(ws.eventNames()).toEqual([]);
});

it.each(["accepted", "rejected", "closed", "lost"])("requires an ACK for sound sticker relays (%s)", async mode => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-sound-ack-"));
  const build = vi.spyOn(sound, "uploadAndBuildSoundSticker").mockResolvedValue({});
  try {
    const stickerFilePath = path.join(dir, "image.webp"), audioFilePath = path.join(dir, "sound.ogg");
    for (const file of [stickerFilePath, audioFilePath]) fs.writeFileSync(file, "fixture");
    const ws = Object.assign(new EventEmitter(), { isOpen: true });
    const relayMessage = vi.fn(async (_chat: string, _body: unknown, { messageId: id }: { messageId: string }) => {
      if (mode === "closed") ws.emit("close");
      if (mode === "accepted" || mode === "rejected") {
        ws.emit(DEF_TAG_PREFIX + id, { tag: "ack", attrs: { id, class: "message", error: mode === "rejected" ? "403" : undefined } });
      }
      return id;
    });
    const socket = { ws, relayMessage } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), dir);
    const result = sender.sendSoundSticker("test", { stickerFilePath, audioFilePath });
    if (mode === "rejected") await expect(result).rejects.toMatchObject({ status: "rejected" });
    else {
      await vi.advanceTimersByTimeAsync(10_001);
      expect(Boolean(await result)).toBe(mode === "accepted");
    }
    expect(relayMessage).toHaveBeenCalledOnce();
    expect(sender.getDeliveryStats()).toMatchObject({ pendingAcks: 0, outstanding: 0 });
    expect(ws.eventNames()).toEqual([]);
  } finally {
    build.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("separates preparation from the final server ACK without blocking text or mixing late ACKs", async () => {
  vi.useFakeTimers();
  const { perf, ws, sender, ack } = fixture();
  const begin = performance.now();
  await perf.track("transcribe", async () => {
    await vi.advanceTimersByTimeAsync(20);
    await preparationNotice(() => sender.reply("a", "notice"));
    await vi.advanceTimersByTimeAsync(80);
    await sender.reply("a", "part one");
    await sender.reply("a", "last");
  }, begin);
  expect(sender.getDeliveryStats().pendingAcks).toBe(2);
  const report = () => perf.report(".", "transcribe");
  expect(report()).toContain("Pemberitahuan persiapan · 20 ms");
  expect(report()).toContain("Balasan pertama sejak pesan masuk · 100 ms");
  ack(0);
  ack(1);
  await vi.advanceTimersByTimeAsync(200);
  expect(report()).toContain("server WA · belum ada sampel");
  ack(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(report()).toContain("server WA · 300 ms / 300 ms (1)");
  expect(sender.getDeliveryStats().pendingAcks).toBe(0);
  expect(ws.eventNames()).toEqual([]);
});

it.each(["rejected", "lost", "closed"])("cleans passive monitors for %s ACKs", async mode => {
  vi.useFakeTimers();
  const { perf, ws, sender, ack } = fixture();
  await perf.track("ping", () => sender.reply("a", "Pong"));
  if (mode === "rejected") ack(0, "403");
  if (mode === "closed") ws.emit("close");
  await vi.advanceTimersByTimeAsync(mode === "lost" ? 10001 : 1);
  ack(0);
  expect(sender.getDeliveryStats().pendingAcks).toBe(0);
  expect(perf.report(".", "ping")).toContain("server WA · belum ada sampel");
  expect(ws.eventNames()).toEqual([]);
});

it("distinguishes waiting bytes, reserved bytes and mandatory ACKs across chats", async () => {
  vi.useFakeTimers();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bot2-health-"));
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  const { sender, ack, perf, ws } = fixture(dir, hold);
  try {
    const jobs = ["a", "b"].map((chat, i) => perf.track(chat, () => {
      const filePath = path.join(dir, chat);
      fs.writeFileSync(filePath, Buffer.alloc(i + 3));
      return sender.sendMedia(chat, { kind: "image", filePath }, undefined, { requireAck: true });
    }));
    await vi.advanceTimersByTimeAsync(5);
    expect(sender.getDeliveryStats()).toMatchObject({ pendingAcks: 0, waitingBytes: 4, bytes: 7 });
    resume();
    await vi.advanceTimersByTimeAsync(1100);
    expect(sender.getDeliveryStats()).toMatchObject({ pendingAcks: 2, waitingBytes: 0, bytes: 7 });
    ack(1, "403");
    ack(0);
    const results = await Promise.allSettled(jobs);
    expect(results[1]).toMatchObject({ status: "rejected", reason: { status: "rejected" } });
    expect(sender.getDeliveryStats()).toMatchObject({ pendingAcks: 0, waitingBytes: 0, bytes: 0 });
    expect(perf.report(".", "a")).toContain("server WA · 1.10 s");
    expect(perf.report(".", "b")).toContain("server WA · belum ada sampel");
    expect(ws.eventNames()).toEqual([]);
  } finally {
    resume();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
