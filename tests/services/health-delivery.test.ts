import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEF_TAG_PREFIX, type WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, expect, it, vi } from "vitest";
import { IntakeFilter } from "../../src/core/intake.js";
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
    await Promise.all(jobs);
    expect(sender.getDeliveryStats()).toMatchObject({ pendingAcks: 0, waitingBytes: 0, bytes: 0 });
    expect(perf.report(".", "a")).toContain("server WA · 1.10 s");
    expect(perf.report(".", "b")).toContain("server WA · belum ada sampel");
    expect(ws.eventNames()).toEqual([]);
  } finally {
    resume();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
