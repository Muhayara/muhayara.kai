import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IntakeFilter } from "../../src/core/intake.js";
import { Sender } from "../../src/core/sender.js";
import type { InboundMediaDescriptor } from "../../src/core/types.js";
import { groupAccess, GroupGrants } from "../../src/services/group-access.js";

const media: InboundMediaDescriptor = {
  kind: "image", mimetype: "image/png", rawMediaMessage: {}, fileLengthBytes: null,
  seconds: null, fileName: null, isAnimated: false,
};
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "input-stream-")); });
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const stream = new PassThrough();
  const open = vi.fn(async () => stream);
  const sock = { ws, downloadContentFromMessage: open } as unknown as WASocket;
  const sender = new Sender(() => sock, new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), root);
  const clean = () => {
    expect(fs.readdirSync(root)).toEqual([]);
    expect(ws.listenerCount("error")).toBe(0);
    expect(ws.listenerCount("close")).toBe(0);
  };
  return { sender, ws, stream, open, clean };
}

it("enforces real byte limits and rejects empty downloads without leaving partial files", async () => {
  for (const length of [0, 4, 5]) {
    const f = setup();
    const work = f.sender.downloadMedia(media, 4);
    f.stream.end(Buffer.alloc(length));
    if (length === 4) {
      const file = await work;
      expect(fs.statSync(file.filePath).size).toBe(4);
      file.cleanup();
    } else await expect(work).rejects.toThrow(length ? /melebihi/ : /kosong/);
    f.clean();
  }
});

it("propagates asynchronous ENOSPC before the next chunk and closes both streams", async () => {
  const f = setup();
  const disk = new Writable({
    write(_chunk, _enc, done) { setImmediate(() => done(Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }))); },
  });
  vi.spyOn(fs, "createWriteStream").mockReturnValueOnce(disk as fs.WriteStream);
  const work = f.sender.downloadMedia(media);
  f.stream.write(Buffer.alloc(128));
  await expect(work).rejects.toThrow("ENOSPC");
  expect(disk.closed && f.stream.destroyed).toBe(true);
  f.clean();
});

it.each(["idle", "disconnect", "revoke"])("closes an unfinished input on %s", async mode => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = setup();
  const grants = new GroupGrants();
  const work = groupAccess.run(grants.capture("group"), () => f.sender.downloadMedia(media));
  const done = expect(work).rejects.toThrow();
  f.stream.write("partial");
  await new Promise<void>(resolve => setImmediate(resolve));
  if (mode === "idle") await vi.advanceTimersByTimeAsync(30_001);
  if (mode === "disconnect") f.ws.emit("close");
  if (mode === "revoke") grants.revoke("group");
  await done;
  expect(f.stream.destroyed).toBe(true);
  f.clean();
});

it("releases a stuck open and destroys a late response", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = setup();
  let respond!: (stream: PassThrough) => void;
  f.open.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
  const done = expect(f.sender.downloadMedia(media)).rejects.toThrow(/habis/);
  await vi.advanceTimersByTimeAsync(30_001);
  await done;
  respond(f.stream);
  await Promise.resolve();
  expect(f.stream.destroyed).toBe(true);
  f.clean();
});

it("enforces the total deadline even if small chunks keep arriving", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const f = setup();
  const done = expect(f.sender.downloadMedia(media)).rejects.toThrow();
  await new Promise<void>(resolve => setImmediate(resolve));
  for (let i = 0; i < 9; i++) {
    expect(f.stream.destroyed).toBe(false);
    f.stream.write("x");
    await vi.advanceTimersByTimeAsync(20_000);
  }
  await done;
  expect(f.stream.destroyed).toBe(true);
  f.clean();
});
