import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createUlangCommand } from "../../src/commands/downloader/ulang.js";
import { deliverFiles } from "../../src/commands/downloader/shared.js";
import { JobCancelledError } from "../../src/services/command-jobs.js";
import { MediaQueueFullError } from "../../src/services/media-job-queue.js";
import { DeliveryError } from "../../src/core/delivery.js";
import { draftKey } from "../../src/core/draft-key.js";
import type { BotContext } from "../../src/core/types.js";
import { parseEnv } from "../../src/config/env.js";
import { groupAccess } from "../../src/services/group-access.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { DownloadBudget, TempLimitError, workspace } from "../../src/services/downloader/temp-budget.js";
import { streamHttpDownload } from "../../src/services/downloader/url-guard.js";

let dir: string, db: BotDatabase, dl: DownloaderService;
const sources = [1, 2, 3].map(sourceIndex => ({
  sourceIndex, url: "https://8.8.8.8/" + sourceIndex, kind: "image" as const,
}));
const files = sources.map(({ sourceIndex, kind }) => ({ sourceIndex, filePath: "test.jpg", kind }));
const plan = { requested: 3, skipped: 0 };
const ctx = (chatId = "1@g.us", senderId = "fixture") => ({
  chatId, senderId, isGroup: true, react: vi.fn(async () => {}),
  sendMedia: vi.fn<BotContext["sendMedia"]>().mockResolvedValue("ack"),
  reply: vi.fn<BotContext["reply"]>().mockResolvedValue("sent"),
});
type Fixture = ReturnType<typeof ctx>;
const ticket = (test: Fixture) => test.reply.mock.calls.at(-1)?.[0].match(/\.ulang ([a-f0-9]{10})/)?.[1];
const retry = (test: Fixture, ...args: string[]) => createUlangCommand(dl).run(test as unknown as BotContext, args, args.join(" "));

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "wa-album-tests-"));
  db = new BotDatabase(":memory:");
  db.addWhitelistedGroup({ jid: "1@g.us", name: "one", addedBy: "fixture" });
  dl = new DownloaderService(parseEnv({ OWNER_NUMBERS: "12345678", DB_PATH: path.join(dir, "test.db") }), db, pino({ level: "silent" }));
  vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("unmocked request"); }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("reserves declared bytes across jobs, checks unknown lengths and cleans partial writes", async () => {
  const budget = new DownloadBudget(12);
  const a = budget.open("a", 20), b = budget.open("b", 20);
  a.album = b.album = true;
  const destPath = path.join(dir, "file");
  const request = { url: sources[0]!.url, destPath, maxBytes: 20 };
  a.claim("first", 3, 8);
  const fetch = vi.fn(async () => new Response(new Uint8Array(5)));
  vi.stubGlobal("fetch", fetch);
  fetch.mockResolvedValueOnce(new Response(new Uint8Array(5), { headers: { "Content-Length": "5" } }));
  for (let i = 0; i < 2; i++) {
    await expect(workspace.run(b, () => streamHttpDownload(request))).rejects.toBeInstanceOf(TempLimitError);
    expect(fs.existsSync(destPath)).toBe(false);
    expect(budget.snapshot()).toMatchObject({ reserved: 8, total: 3 });
  }
  budget.close("a");
  await workspace.run(b, () => streamHttpDownload(request));
  expect(budget.snapshot()).toMatchObject({ reserved: 5, total: 5 });
  budget.close("b");
  expect(budget.snapshot().reserved).toBe(0);
});

it("admits one exclusive document but never treats an album as one large file", () => {
  const budget = new DownloadBudget(10);
  const doc = budget.open("a", 25);
  const album = budget.open("b", 25);
  album.album = true;
  doc.claim("large", 24);
  expect(() => album.claim("one", 1)).toThrow(TempLimitError);
  budget.close("a");
  expect(() => album.claim("one", 11)).toThrow(TempLimitError);
  album.claim("one", 6);
  expect(() => album.claim("two", 5)).toThrow(TempLimitError);
});

it("retries only the missing index in the original chat, single-use even under concurrent requests", async () => {
  const test = ctx();
  const body = await sharp({ create: { width: 64, height: 64, channels: 3, background: "red" } }).jpeg().toBuffer();
  const fetch = vi.fn(async () => new Response(new Uint8Array(body)));
  vi.stubGlobal("fetch", fetch);
  await deliverFiles(test as unknown as BotContext, dl, "ig", [files[0]!, files[2]!], [], plan, sources);
  const id = ticket(test)!;
  expect(id).toBeTruthy();
  expect(JSON.stringify(test.reply.mock.calls)).not.toContain("https://");
  for (const other of [ctx("2@g.us"), ctx("1@g.us", "other")]) await retry(other, id);
  await retry(test, id, "1");
  expect(fetch).not.toHaveBeenCalled();
  expect(db.getUserDownloadStats(test.senderId)).toEqual([]);
  await Promise.all([retry(test, id, "2"), retry(test, id)]);
  await retry(test, id);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(sources[1]!.url, expect.objectContaining({ redirect: "manual" }));
  expect(test.sendMedia).toHaveBeenCalledTimes(3);
  expect(db.getUserDownloadStats(test.senderId)[0]?.count).toBe(1);
  expect(fs.readdirSync(path.join(dir, "tmp"))).toEqual([]);
  expect(dl.tempBudget.snapshot()).toMatchObject({ total: 0, reserved: 0 });
});

it.each(["rejected", "unconfirmed", "timeout", "skipped"])("only offers a retry for definite failures (%s)", async mode => {
  const test = ctx();
  if (mode === "timeout") test.sendMedia.mockResolvedValueOnce("ok").mockResolvedValueOnce(undefined);
  else if (mode !== "skipped") test.sendMedia.mockResolvedValueOnce("ok").mockRejectedValueOnce(
    new DeliveryError(mode === "rejected" ? "rejected" : "unconfirmed"));
  await deliverFiles(test as unknown as BotContext, dl, "tiktok", files, [], { requested: 3, skipped: mode === "skipped" ? 2 : 0 }, sources);
  expect(Boolean(ticket(test))).toBe(mode === "rejected");
  if (mode === "rejected") {
    const claim = dl.retries.claim(draftKey(test as unknown as BotContext), ticket(test)!)!;
    expect(claim.sources.map(s => s.sourceIndex)).toEqual([2]);
    expect(claim.finish(new Map([[2, "sent"]]))?.eligible).toBe(false);
  }
  expect(db.getUserDownloadStats(test.senderId)).toEqual([]);
});

it("invalidates tickets on revocation and expires them after five minutes", async () => {
  const offer = () => dl.retries.offer("owner", "ig", 3, 2, true, [1], sources)!;
  const first = groupAccess.run(db.grants.capture("1@g.us"), offer);
  db.removeWhitelistedGroup("1@g.us");
  db.addWhitelistedGroup({ jid: "1@g.us", name: "one", addedBy: "fixture" });
  expect(dl.retries.claim("owner", first.id)).toBeUndefined();
  vi.useFakeTimers();
  const next = offer();
  await vi.advanceTimersByTimeAsync(301000);
  expect(dl.retries.claim("owner", next.id)).toBeUndefined();
});

it.each(["rejected", "timeout", "full", "cancelled"])("retains only unsubmitted indices after %s", async mode => {
  const test = ctx();
  const owner = draftKey(test as unknown as BotContext);
  const { id } = dl.retries.offer(owner, "ig", 3, 0, true, [1,2,3], sources)!;
  const body = await sharp({ create: { width: 32, height: 32, channels: 3, background: "blue" } }).jpeg().toBuffer();
  const fetch = vi.fn(async (_url: string) => new Response(new Uint8Array(body)));
  vi.stubGlobal("fetch", fetch);
  if (mode !== "rejected") test.sendMedia.mockResolvedValueOnce("ack");
  if (mode === "timeout") test.sendMedia.mockResolvedValueOnce(undefined);
  else test.sendMedia.mockRejectedValueOnce(mode === "full" ? new MediaQueueFullError()
    : mode === "cancelled" ? new JobCancelledError() : new DeliveryError("rejected"));
  if (mode === "cancelled") await expect(retry(test, id)).rejects.toBeInstanceOf(JobCancelledError);
  else {
    await retry(test, id);
    expect(test.reply.mock.calls.at(-1)?.[0]).toMatch(/belum dikirim/i);
  }
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(db.getUserDownloadStats(test.senderId)).toEqual([]);
  await retry(test, id);
  await retry(test, id);
  const complete = mode === "full" || mode === "cancelled";
  const expected = mode === "timeout" ? [3] : [2,3];
  expect(fetch.mock.calls.slice(3).map(([url]) => url)).toEqual(expected.map(i => sources[i-1]!.url));
  expect(db.getUserDownloadStats(test.senderId)[0]?.count ?? 0).toBe(complete ? 1 : 0);
  expect(dl.tempBudget.snapshot().reserved).toBe(0);
});

it("releases a saved YouTube offer on revoke and keeps consumed files for the sender", () => {
  for (const take of [false, true]) {
    const chat = "1@g.us";
    const filePath = path.join(dir, "video.mp4");
    fs.writeFileSync(filePath, "fixture");
    groupAccess.run(db.grants.capture(chat), () =>
      dl.offerYoutubeVideo("key", "https://example.invalid", { filePath, kind: "video" }, 360, "menu"));
    const saved = dl.getPendingYoutubeChoice("key")!.saved!.file.filePath;
    const active = take ? dl.takeYoutubeVideo("key") : undefined;
    db.removeWhitelistedGroup(chat);
    db.addWhitelistedGroup({ jid: chat, name: "one", addedBy: "test" });
    expect(dl.getPendingYoutubeChoice("key")).toBeUndefined();
    expect(fs.existsSync(saved)).toBe(take);
    active?.cleanup();
    expect(fs.existsSync(saved)).toBe(false);
  }
});

it("keeps the original deadline when only part of the ticket was submitted", () => {
  vi.useFakeTimers();
  const { id } = dl.retries.offer("owner", "ig", 3, 1, true, [2,3], sources)!;
  vi.advanceTimersByTime(299000);
  const claim = dl.retries.claim("owner", id)!;
  expect(claim.finish(new Map([[2, "sent"]]))?.remaining).toEqual([3]);
  vi.advanceTimersByTime(1001);
  expect(dl.retries.claim("owner", id)).toBeUndefined();
});
