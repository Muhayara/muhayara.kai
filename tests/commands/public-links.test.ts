import { GroupGrants, groupAccess } from "../../src/services/group-access.js";
import { CommandTrace } from "../../src/services/health/command-trace.js";
import { CommandPerf } from "../../src/services/health/command-perf.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createMediaFireCommand } from "../../src/commands/downloader/mediafire.js";
import { createTeraBoxCommand } from "../../src/commands/downloader/terabox.js";
import { createTeleStickerCommand } from "../../src/commands/downloader/telesticker.js";
import { createTtStickerCommand } from "../../src/commands/downloader/ttsticker.js";
import { parseEnv } from "../../src/config/env.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import { activeTempPaths, withTempFiles } from "../../src/services/active-temp.js";
import { CommandJobs, JobCancelledError } from "../../src/services/command-jobs.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { mediaFireButton, teraBox } from "../../src/services/downloader/shared-files.js";
import { renderSticker } from "../../src/services/downloader/sticker-packs.js";
import { StickerService } from "../../src/services/media/sticker-service.js";

vi.mock("node:dns/promises", () => ({ default: { lookup: async () => [{ address: "8.8.8.8", family: 4 }] } }));
const mf = "https://www.mediafire.com/file/abcdefgh12345/demo.txt/file";
const tt = "https://www.tiktok.com/@name/video/1234567891234567890";
const tg = "https://t.me/addstickers/Test_Pack";
const box = "https://1024terabox.com/s/1abcdefgh";
const button = '<a href="https://download1.mediafire.com/test/demo.txt" id="downloadButton">';
const listing = { errno: 0, list: [{ isdir: "0", server_filename: "demo.txt", size: "4" }] };
const token = "123456:" + "X".repeat(32);
const fetcher = vi.fn<typeof fetch>();
let root: string;
let db: BotDatabase;
let dl: DownloaderService;
let stickers: StickerService;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "public-links-"));
  const env = parseEnv({ OWNER_NUMBERS: "6281234567890", DB_PATH: join(root, "db"), MAX_MEDIA_MB: "5" });
  db = new BotDatabase(":memory:");
  const log = pino({ level: "silent" });
  dl = new DownloaderService(env, db, log);
  stickers = new StickerService(env, log);
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  db.close();
  const left = readdirSync(join(root, "tmp"));
  rmSync(root, { force: true, recursive: true });
  expect(left).toEqual([]);
});

function fixture() {
  const sent: Buffer[] = [];
  const reply = vi.fn(async (message: string) => "sent");
  const sendMedia = vi.fn(async (media: OutboundMediaPayload, options: unknown): Promise<string | undefined> => {
    expect(options).toEqual({ requireAck: true });
    expect(activeTempPaths().has(media.filePath)).toBe(true);
    sent.push(readFileSync(media.filePath));
    return "id";
  });
  const ctx = { chatId: "one@g.us", isGroup: true, senderId: "alice", reply, sendMedia } as unknown as BotContext;
  return { sent, reply, sendMedia, ctx };
}
const run = (command: ReturnType<typeof createMediaFireCommand>, ctx: BotContext, ...args: string[]) =>
  withTempFiles(() => command.run(ctx, args, args.join(" ")));
const incoming = (...responses: Response[]) => {
  for (const response of responses) fetcher.mockResolvedValueOnce(response);
};
const listingJson = (items: object[]) => Response.json({ ok: true, result: { stickers: items } });

it("downloads only the real MediaFire button and counts a confirmed document", async () => {
  const f = fixture();
  incoming(new Response('<a href="https://evil.example">ad</a>' + button), new Response("test"));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(f.sent[0]?.toString()).toBe("test");
  expect(db.getUserDownloadStats("alice")[0]?.platform).toBe("mediafire");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(() => mediaFireButton(button.replace("mediafire.com", "mediafire.com.evil.test"))).toThrow();
});

const challenge = () => new Response("Just a moment...", { status: 403, headers: { "cf-mitigated": "challenge" } });
const key = "abcdefgh12345";
const info = (overrides = {}) => Response.json({ response: { result: "Success", file_info: {
  quickkey: key, filename: "demo.txt", ready: "yes", privacy: "public", password_protected: "no",
  size: "4", hash: createHash("sha256").update("test").digest("hex"), ...overrides,
} } });
const backup = (overrides = {}) => Response.json({
  status: true, type: "file", file_key: key, download_url: "https://download1.mediafire.com/token/" + key + "/demo.txt",
  ...overrides,
});

it("falls back on a Cloudflare challenge using only the verified public key", async () => {
  const f = fixture();
  incoming(challenge(), info(), backup(), new Response("test"));
  const trace = new CommandTrace("mediafire");
  await new CommandPerf().track("mediafire", () => run(createMediaFireCommand(dl), f.ctx,
    "https://www.mediafire.com/download_repair.php?qkey=" + key + "&dkey=private"), undefined, trace);
  expect(trace.result().outcome).toBe("fallback");
  expect(trace.attempts.map(a => a.provider)).toEqual(["MediaFire","Prexzy"]);
  expect(trace.confirmed).toBe(1);
  expect(JSON.stringify(trace)).not.toMatch(/private|demo\.txt|https:/);
  const requests = fetcher.mock.calls.map(([url]) => String(url));
  expect(requests[0]).toBe("https://www.mediafire.com/file/" + key + "/");
  expect(requests.join(" ")).not.toMatch(/private|jerexd/i);
  expect(new URL(requests[2]!).hostname).toBe("prexzyapis.com");
  expect(new URL(requests[2]!).searchParams.get("url")).toBe(requests[0]);
  expect(f.sent[0]?.toString()).toBe("test");
  expect(db.getUserDownloadStats("alice")[0]?.platform).toBe("mediafire");
});

it.each([{ size: true }, { privacy: "private" }, { password_protected: "yes" }, { filename: "bad.exe" },
  { quickkey: "another" }, { hash: "" }])("does not share unverified files %o", async change => {
  const f = fixture();
  incoming(challenge(), info(change));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(f.sent).toHaveLength(0);
});

it("stops at the official size check on a regular MediaFire link", async () => {
  const f = fixture();
  incoming(challenge(), info({ size: "4161479760" }));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(f.reply.mock.calls[0]?.[0]).toContain("3968.7 MiB");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(db.getUserDownloadStats("alice")).toHaveLength(0);
});

it.each([403, 404, 429])("does not treat ordinary HTTP %i as a challenge", async status => {
  incoming(new Response(null, { status }));
  await run(createMediaFireCommand(dl), fixture().ctx, mf);
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it.each([{ file_key: "other" }, { download_url: "https://download1.mediafire.com/other/file" },
  { download_url: "https://example.org/" + key + "/demo.txt" }])(
  "rejects unrelated backup responses %o", async change => {
    const f = fixture();
    incoming(challenge(), info(), backup(change));
    await run(createMediaFireCommand(dl), f.ctx, mf);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(f.sent).toHaveLength(0);
  });

const cdnUrl = "https://download2389.mediafire.com/token/" + key + "/demo.txt";
it.each(["http", "timeout", "empty", "declined"])("uses DavidCyrilTech after Prexzy %s with only a public file ID", async mode => {
  const f = fixture();
  const jere = vi.spyOn(dl, "publicBackup");
  incoming(challenge(), info());
  if (mode === "timeout") fetcher.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
  else incoming(mode === "http" ? new Response(null, { status: 500 }) :
    mode === "empty" ? new Response("{}") : backup({ status: false }));
  incoming(Response.json({ downloadLink: cdnUrl, filename: "unsafe.exe", owner: "ignored" }), new Response("test"));
  await run(createMediaFireCommand(dl), f.ctx, mf + "?secret=private");
  const requests = fetcher.mock.calls.map(([url]) => String(url));
  const next = new URL(requests[3]!);
  expect(next.origin + next.pathname).toBe("https://apis.davidcyriltech.my.id/mediafire");
  expect([...next.searchParams]).toEqual([["url", "https://www.mediafire.com/file/" + key + "/"]]);
  expect(requests.join(" ")).not.toMatch(/private|jerexd/i);
  expect(requests[4]).toBe(cdnUrl);
  expect(jere).not.toHaveBeenCalled();
  expect(f.sendMedia.mock.calls[0]?.[0]).toMatchObject({ fileName: "demo.txt" });
  expect(db.getUserDownloadStats("alice")).toHaveLength(1);
});

const missingDavid = () => new Response(null, { status: 404 });

it("uses BTCH after DavidCyrilTech returns no link", async () => {
  const f = fixture();
  const jere = vi.spyOn(dl, "publicBackup");
  incoming(challenge(), info(), new Response(null, { status: 500 }), missingDavid(),
    Response.json({ status: true, url: cdnUrl }), new Response("test"));
  await run(createMediaFireCommand(dl), f.ctx, mf + "?secret=private");
  const url = new URL(String(fetcher.mock.calls[4]?.[0]));
  expect(url.origin + url.pathname).toBe("https://backend1.tioo.eu.org/api/downloader/mediafire");
  expect([...url.searchParams]).toEqual([["url", "https://www.mediafire.com/file/" + key + "/"]]);
  expect(jere).not.toHaveBeenCalled();
  expect(f.sent[0]?.toString()).toBe("test");
});

it("uses JereXD last when BTCH returns success without a URL", async () => {
  const f = fixture();
  const jere = vi.spyOn(dl, "publicBackup").mockResolvedValue({
    statusCode: 200, status: true, data: { link: cdnUrl },
  });
  incoming(challenge(), info(), new Response(null, { status: 500 }), missingDavid(), Response.json({ status: true }), new Response("test"));
  await run(createMediaFireCommand(dl), f.ctx, mf + "?dkey=private");
  expect(jere).toHaveBeenCalledExactlyOnceWith("mediafire", "https://www.mediafire.com/file/" + key + "/");
  expect(fetcher.mock.calls[5]?.[0]).toBe(cdnUrl);
  expect(f.sent[0]?.toString()).toBe("test");
  expect(db.getUserDownloadStats("alice")).toHaveLength(1);
});

it.each(["wrong-key", "other-host", "failed"])("rejects JereXD %s without leaking upstream errors", async mode => {
  const f = fixture();
  const jere = vi.spyOn(dl, "publicBackup");
  if (mode === "failed") jere.mockRejectedValue(new Error("secret"));
  else jere.mockResolvedValue({ statusCode: 200, status: true, data: {
    link: mode === "wrong-key" ? cdnUrl.replace(key, "other") : cdnUrl.replace("mediafire.com", "other.test"),
  } });
  incoming(challenge(), info(), new Response(null, { status: 500 }), missingDavid(), Response.json({ status: true }));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(fetcher).toHaveBeenCalledTimes(5);
  expect(f.reply.mock.calls[0]?.[0]).not.toContain("secret");
  expect(f.sent).toHaveLength(0);
  expect(db.getUserDownloadStats("alice")).toHaveLength(0);
});

it.each([{}, { url: cdnUrl.replace(key, "wrong") }, { url: cdnUrl.replace("https:", "http:") },
  { url: cdnUrl.replace("mediafire.com", "mediafire.com.example") }, { url: cdnUrl, status: false }])(
  "rejects an incomplete or untrusted BTCH response %o", async payload => {
    const f = fixture();
    incoming(challenge(), info(), new Response(null, { status: 500 }), missingDavid(), Response.json({ status: true, ...payload }));
    await run(createMediaFireCommand(dl), f.ctx, mf);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(f.sent).toHaveLength(0);
    expect(db.getUserDownloadStats("alice")).toHaveLength(0);
  });

it("keeps the official checksum on BTCH and never follows a provider redirect", async () => {
  const f = fixture();
  incoming(challenge(), info(), new Response(null, { status: 302, headers: { location: "https://prexzyapis.com/other" } }),
    missingDavid(), Response.json({ status: true, url: cdnUrl }), new Response("fake"));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(fetcher).toHaveBeenCalledTimes(6);
  expect(fetcher.mock.calls[5]?.[0]).toBe(cdnUrl);
  expect(f.sent).toHaveLength(0);
});

it("rejects substituted content of the same size without counting it", async () => {
  const f = fixture();
  incoming(challenge(), info(), backup(), new Response("fake"));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(fetcher).toHaveBeenCalledTimes(4);
  expect(f.sent).toHaveLength(0);
  expect(db.getUserDownloadStats("alice")).toHaveLength(0);
});

it.each(["https://mediafire.com/folder/test", "https://evilmediafire.com/file/test", "http://localhost/file/demo",
  "https://user@www.mediafire.com/file/abcdefgh"])("rejects invalid file URL %s", async url => {
  await run(createMediaFireCommand(dl), fixture().ctx, url);
  expect(fetcher).not.toHaveBeenCalled();
});

it.each(["https://example.com/file", "http://download1.mediafire.com/file", "https://127.0.0.1/file"])(
  "checks every redirect and rejects %s", async location => {
    const f = fixture();
    incoming(new Response(button), new Response(null, { status: 302, headers: { location } }));
    await run(createMediaFireCommand(dl), f.ctx, mf);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(f.sent).toHaveLength(0);
  });

it.each(["", "<html>pay</html>", "MZprogram", '{"error":"invalid"}'])("rejects empty or fake data %s", async data => {
  const f = fixture();
  incoming(new Response(button), new Response(data, { headers: { "Content-Type": "application/octet-stream" } }));
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(f.sent).toHaveLength(0);
});

it("rejects too many streamed bytes and does not count a missing ACK", async () => {
  const f = fixture();
  const cmd = createMediaFireCommand(dl);
  incoming(new Response(button), new Response(new Uint8Array(5242881)), new Response(button), new Response("test"));
  await run(cmd, f.ctx, mf);
  expect(f.reply.mock.calls[0]?.[0]).toContain("5 MB");
  f.sendMedia.mockResolvedValueOnce(undefined);
  await run(cmd, f.ctx, mf);
  expect(f.reply.mock.calls[1]?.[0]).toContain("belum dikonfirmasi");
  expect(db.getUserDownloadStats("alice")).toEqual([]);
});

it("uses a direct TeraBox URL when supplied and shares no link without opt-in", async () => {
  const backup = vi.spyOn(dl, "publicBackup");
  const f = fixture();
  incoming(Response.json(listing), Response.json({ errno: 0, list: [{ ...listing.list[0], dlink: "https://cdn.terabox.com/file" }] }), new Response("test"));
  await run(createTeraBoxCommand(dl), f.ctx, box);
  expect(f.reply.mock.calls[0]?.[0]).toContain(".terabox api");
  await run(createTeraBoxCommand(dl), f.ctx, "api", box);
  expect(backup).not.toHaveBeenCalled();
  expect(f.sent[0]?.toString()).toBe("test");
});

it("never sends locked shares, folders, multiple files or oversized files to backup", async () => {
  const backup = vi.fn();
  await expect(teraBox(box + "?pwd=x", 1, backup)).rejects.toThrow();
  for (const data of [{ errno: -9 }, { errno: 0, list: [{ ...listing.list[0], isdir: "1" }] },
    { errno: 0, list: [...listing.list, ...listing.list] }, listing]) {
    incoming(Response.json(data));
    await expect(teraBox(box, 1, backup)).rejects.toThrow();
  }
  expect(backup).not.toHaveBeenCalled();
});

it("strips tracking parameters and verifies backup file length against the official metadata", async () => {
  const backup = vi.spyOn(dl, "publicBackup").mockResolvedValue({ data: { response: [
    { file_size_bytes: 4, download_url: "https://flowvideoplayer.com/file" },
  ] } });
  const f = fixture();
  incoming(Response.json(listing), new Response("123"));
  await run(createTeraBoxCommand(dl), f.ctx, "api", box + "?tracking=123");
  expect(backup).toHaveBeenCalledWith("terabox", "https://www.terabox.com/s/1abcdefgh");
  expect(f.sent).toHaveLength(0);
});

it("extracts real TikTok sticker fields only, deduplicates and scopes choices by chat and user", async () => {
  const item = { cmt_sticker_struct: { id: "abc", animated_url: { high_resolution_url: {
    url_list: ["https://p16.ibyteimg.com/example.webp"],
  } } } };
  const photo = await sharp({ create: { width: 90, height: 60, channels: 3, background: "red" } }).webp().toBuffer();
  incoming(Response.json({ comments: [item, item, { image_list: [{}] }] }), new Response(new Uint8Array(photo)));
  const f = fixture();
  const cmd = createTtStickerCommand(dl, stickers);
  await run(cmd, f.ctx, tt);
  expect(f.reply.mock.calls[0]?.[0]).toContain("1 stiker");
  await run(cmd, { ...f.ctx, chatId: "other@g.us" }, "1");
  await run(cmd, { ...f.ctx, senderId: "bob" }, "1");
  for (const ids of [["1", "1"], ["2"], ["1", "2", "3", "4", "5", "6"]]) await run(cmd, f.ctx, ...ids);
  expect(fetcher).toHaveBeenCalledTimes(1);
  await run(cmd, f.ctx, "1");
  const info = await sharp(f.sent[0]).metadata();
  expect([info.width, info.height]).toEqual([512, 512]);
});

it("never spends JereXD automatically and invalidates the old list when changing packs", async () => {
  const f = fixture();
  const backup = vi.spyOn(dl, "publicBackup").mockResolvedValue({ data: { stickers: [{ url: "https://worker.z.tools/sticker" }] } });
  const cmd = createTeleStickerCommand(dl, stickers);
  await run(cmd, f.ctx, tg);
  expect(backup).not.toHaveBeenCalled();
  await run(cmd, f.ctx, "api", tg);
  expect(backup).toHaveBeenCalledOnce();
  await run(cmd, f.ctx, "api", "https://t.me/addstickers/invalid!");
  await run(cmd, f.ctx, "1");
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain("Belum ada");
  expect(fetcher).not.toHaveBeenCalled();
});

it("handles Telegram file IDs without leaking a token and skips TGS", async () => {
  const f = fixture();
  const cmd = createTeleStickerCommand(dl, stickers, token);
  incoming(listingJson([{ is_animated: true, file_id: "a" }, { file_id: "b" }]),
    Response.json({ ok: true, result: { file_path: "../bad" } }));
  await run(cmd, f.ctx, tg);
  expect(f.reply.mock.calls[0]?.[0]).toContain("Dilewati 1");
  await run(cmd, f.ctx, "1");
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.reply.mock.calls)).not.toContain(token);
});

it("converts a silent WebM sticker with the existing media queue", async () => {
  const file = join(root, "test.webm");
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
    "testsrc2=size=120x120:duration=1:rate=10", "-c:v", "libvpx-vp9", "-threads", "2", file]);
  const f = fixture();
  const cmd = createTeleStickerCommand(dl, stickers, token);
  incoming(listingJson([{ is_video: true, file_id: "xyz" }]), Response.json({ ok: true, result: {
    file_path: "stickers/file_1.webm",
  } }), new Response(new Uint8Array(readFileSync(file))));
  await run(cmd, f.ctx, tg);
  await run(cmd, f.ctx, "1");
  expect(f.sent).toHaveLength(1);
  expect((await sharp(f.sent[0]).metadata()).pages).toBeGreaterThan(1);
}, 20000);

it("preserves animated WebP frames", async () => {
  const file = join(root, "test.webp");
  const frames = await Promise.all(["blue", "red"].map(background => sharp({
    create: { width: 96, height: 96, channels: 3, background },
  }).png().toBuffer()));
  await sharp(frames, { join: { animated: true } }).webp({ delay: [200, 300] }).toFile(file);
  const result = await renderSticker(file, stickers.defaultPackMeta);
  expect(result.animated).toBe(true);
  expect((await sharp(result.webp).metadata()).pages).toBe(2);
});

it("allows cancelling before download and cleans up", async () => {
  const jobs = new CommandJobs();
  let release!: () => void;
  const active = dl.queuePublic(() => new Promise<void>(resolve => { release = resolve; }), () => {});
  try {
    const f = fixture();
    const queued = jobs.run("owner", ".mediafire", () => run(createMediaFireCommand(dl), f.ctx, mf));
    const id = jobs.list("owner")[0]!.id;
    expect(jobs.cancel("owner", id)).toBe("cancelled");
    await expect(queued).rejects.toBeInstanceOf(JobCancelledError);
    expect(fetcher).not.toHaveBeenCalled();
  } finally { release(); await active; }
});

it("expires a sticker list after five minutes without contacting the CDN", async () => {
  const f = fixture();
  const cmd = createTeleStickerCommand(dl, stickers, token);
  const now = vi.spyOn(performance, "now").mockReturnValue(100);
  incoming(listingJson([{ file_id: "demo" }]));
  await run(cmd, f.ctx, tg);
  now.mockReturnValue(300101);
  await run(cmd, f.ctx, "1");
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain("Belum ada");
  expect(fetcher).toHaveBeenCalledOnce();
});

it("stops a partial batch without incrementing stats and reports which index failed", async () => {
  const f = fixture();
  const cmd = createTeleStickerCommand(dl, stickers, token);
  const photo = await sharp({ create: { width: 80, height: 90, channels: 3, background: "green" } }).webp().toBuffer();
  incoming(listingJson([{ file_id: "a" }, { file_id: "b" }, { file_id: "c" }]),
    Response.json({ ok: true, result: { file_path: "stickers/a.webp" } }),
    new Response(new Uint8Array(photo)), new Response(null, { status: 429 }));
  await run(cmd, f.ctx, tg);
  await run(cmd, f.ctx, "1", "3", "2");
  expect(f.sent).toHaveLength(1);
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain("1 dari 3 stiker terkonfirmasi. Berhenti di nomor 3");
  expect(db.getUserDownloadStats("alice")).toEqual([]);
  expect(fetcher).toHaveBeenCalledTimes(4);
});

it("charges public bytes through ACK without occupying a network slot", async () => {
  const f = fixture();
  let release!: () => void;
  f.sendMedia.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve("ack"); }));
  incoming(new Response(button), new Response("test", { headers: { "Content-Length": "4" } }),
    new Response(button), new Response("next"));
  const first = run(createMediaFireCommand(dl), f.ctx, mf);
  try {
    await vi.waitFor(() => expect(f.sendMedia).toHaveBeenCalled());
    expect(dl.tempBudget.snapshot()).toMatchObject({ total: 4, reserved: 4 });
    expect(dl.getQueueStats().running).toBe(0);
    await run(createMediaFireCommand(dl), fixture().ctx, mf);
    expect(dl.tempBudget.snapshot()).toMatchObject({ total: 4, peaks: { total: 8 } });
  } finally { release?.(); await first; }
  expect(dl.tempBudget.snapshot().reserved).toBe(0);
});

const partSize = 5 * 1024 * 1024;
function splitSource(data: Buffer, direct = false) {
  const meta = info({ size: String(data.length), filename: "demo.zip",
    hash: createHash("sha256").update(data).digest("hex") });
  if (direct) {
    incoming(new Response(button.replace("/test/", "/" + key + "/")),
      new Response("", { headers: { "content-length": String(data.length) } }), meta);
  } else incoming(challenge(), meta, backup());
}

function sliceResponse(data: Buffer, i: number, overrides: Record<string, string> = {}) {
  const first = i * partSize, end = Math.min(first + partSize, data.length);
  return new Response(new Uint8Array(data.subarray(first, end)), { status: 206, headers: {
    "content-range": `bytes ${first}-${end - 1}/${data.length}`, ...overrides,
  } });
}

it.each(["direct", "prexzy", "btch"])("sends ordered MediaFire parts one at a time and counts once via %s", async method => {
  const data = Buffer.alloc(2 * partSize + 111, 1);
  data.write("PK"); data.write("<not a header>", partSize);
  if (method === "btch") {
    incoming(challenge(), info({ size: String(data.length), filename: "demo.zip",
      hash: createHash("sha256").update(data).digest("hex") }), new Response(null, { status: 500 }),
      missingDavid(), Response.json({ status: true, url: cdnUrl }));
  } else splitSource(data, method === "direct");
  incoming(...[0, 1, 2].map(i => sliceResponse(data, i)));
  const f = fixture();
  const paths: string[] = [];
  const joined = createHash("sha256");
  f.sendMedia.mockImplementation(async (payload, options) => {
    const i = paths.length;
    expect(options).toEqual({ requireAck: true });
    expect(payload).toMatchObject({ kind: "document", fileName: "demo.zip.00" + (i + 1) });
    expect(paths.some(p => existsSync(p))).toBe(false);
    expect(activeTempPaths().has(payload.filePath)).toBe(true);
    expect(dl.getQueueStats().running).toBe(0);
    expect(dl.tempBudget.snapshot().files).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes((method === "btch" ? 6 : 4) + i);
    const h = new Headers(fetcher.mock.calls.at(-1)![1]?.headers);
    expect(h.get("range")).toBe(`bytes=${i * partSize}-${Math.min((i + 1) * partSize, data.length) - 1}`);
    expect(h.get("accept-encoding")).toBe("identity");
    joined.update(readFileSync(payload.filePath));
    paths.push(payload.filePath);
    return "ack";
  });
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(paths).toHaveLength(3);
  expect(joined.digest("hex")).toBe(createHash("sha256").update(data).digest("hex"));
  expect(dl.tempBudget.snapshot()).toMatchObject({ total: 0, peaks: { total: partSize } });
  expect(db.getUserDownloadStats("alice")).toHaveLength(1);
});

it.each(["full", "shifted", "short", "encoded", "bad-header", "overrun"])(
  "fails closed before sending an invalid MediaFire range (%s)", async mode => {
    const data = Buffer.alloc(partSize + 1);
    if (mode !== "bad-header") data.write("PK");
    splitSource(data);
    const headers = { "content-range": `bytes 0-${partSize - 1}/${data.length}` };
    incoming(mode === "full" ? new Response("full body") :
      mode === "shifted" ? sliceResponse(data, 0, { "content-range": "bytes 1-2/3" }) :
      mode === "encoded" ? sliceResponse(data, 0, { "content-encoding": "gzip" }) :
      mode === "bad-header" ? sliceResponse(data, 0) :
      new Response(mode === "short" ? "PK" : new Uint8Array(data), { status: 206, headers }));
    const f = fixture();
    await run(createMediaFireCommand(dl), f.ctx, mf);
    expect(f.sendMedia).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(dl.tempBudget.snapshot().reserved).toBe(0);
    expect(db.getUserDownloadStats("alice")).toHaveLength(0);
  });

it.each(["hash", "ack", "cdn"])("stops partial delivery on %s failure", async mode => {
  const data = Buffer.alloc(partSize + 1);
  data.write("PK");
  splitSource(data);
  incoming(sliceResponse(data, 0));
  data[partSize] = 1;
  incoming(mode === "cdn" ? new Response(null, { status: 403 }) : sliceResponse(data, 1));
  const f = fixture();
  const record = vi.spyOn(dl, "recordDelivery");
  if (mode === "ack") f.sendMedia.mockResolvedValueOnce(undefined);
  await run(createMediaFireCommand(dl), f.ctx, mf);
  expect(f.sendMedia).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledTimes(mode === "ack" ? 4 : 5);
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain(mode === "ack" ? "0/2" : "1/2");
  expect(record).toHaveBeenCalledWith("alice", "mediafire", mode === "ack" ? 0 : 1, 2, true);
  expect(db.getUserDownloadStats("alice")).toHaveLength(0);
  expect(dl.tempBudget.snapshot().reserved).toBe(0);
});

it("keeps the multipart slot through ACK, releases it on failure and lets small files through", async () => {
  const cmd = createMediaFireCommand(dl);
  const data = Buffer.alloc(partSize + 10);
  data.write("PK");
  const a = fixture(), b = fixture(), c = fixture();
  let release!: () => void;
  a.sendMedia.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(undefined); }));
  splitSource(data);
  incoming(sliceResponse(data, 0));
  const pending = run(cmd, a.ctx, mf);
  try {
    await vi.waitFor(() => expect(a.sendMedia).toHaveBeenCalledOnce());
    splitSource(data);
    await run(cmd, { ...b.ctx, chatId: "b@g.us" }, mf);
    expect(b.reply.mock.calls[0]?.[0]).toContain("masih berjalan");
    expect(b.sendMedia).not.toHaveBeenCalled();
    incoming(new Response(button), new Response("small"));
    await run(cmd, { ...c.ctx, chatId: "c@g.us" }, mf);
    expect(c.sent[0]?.toString()).toBe("small");
  } finally {
    release?.();
    await pending;
  }
  splitSource(data);
  incoming(sliceResponse(data, 0), sliceResponse(data, 1));
  await run(cmd, b.ctx, mf);
  expect(b.sent).toHaveLength(2);
  expect(dl.tempBudget.snapshot().files).toBe(0);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

const partTicket = (f: ReturnType<typeof fixture>) => {
  const text = f.reply.mock.calls.at(-1)?.[0] ?? "";
  expect(text).toMatch(/\.mediafire lanjut [a-f0-9]{12}/);
  return text.match(/lanjut ([a-f0-9]{12})/)![1]!;
};

it("Bot 2 resumes only the confirmed prefix, with a fresh CDN, live ETA and per-chat single-use tickets", async () => {
  const data = Buffer.alloc(partSize * 2 + 12, 1);
  data.write("PK");
  const cmd = createMediaFireCommand(dl);
  const f = fixture(), other = fixture();
  const jobs = new CommandJobs();
  const progress: string[] = [];
  const hash = createHash("sha256").update(data).digest("hex");
  splitSource(data);
  incoming(sliceResponse(data, 0), sliceResponse(data, 1), new Response(null, { status: 403 }));
  f.sendMedia.mockImplementation(async media => {
    progress.push(jobs.list("A")[0]?.progress ?? "");
    f.sent.push(readFileSync(media.filePath));
    return "ok";
  });
  await jobs.run("A", ".mediafire", () => run(cmd, f.ctx, mf));
  expect(progress).toEqual(["konfirmasi • 0/3 terkonfirmasi", "konfirmasi • 1/3 terkonfirmasi"]);
  expect(jobs.list("A")).toEqual([]);
  const code = partTicket(f);
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain("403");
  expect(db.getUserDownloadStats("alice")).toEqual([]);
  for (const overrides of [{ chatId: "b@g.us" }, { senderId: "bob" }]) {
    await run(cmd, { ...other.ctx, ...overrides }, "lanjut", code);
    expect(other.reply.mock.calls.at(-1)?.[0]).toContain("tidak tersedia");
  }
  expect(fetcher).toHaveBeenCalledTimes(6);
  incoming(info({ filename: "demo.zip", size: data.length, hash }),
    new Response(button.replace("/test/", "/fresh/" + key + "/")), sliceResponse(data, 2));
  await Promise.all([run(cmd, f.ctx, "lanjut", code), run(cmd, f.ctx, "lanjut", code)]);
  expect(fetcher).toHaveBeenCalledTimes(9);
  expect(String(fetcher.mock.calls.at(-1)![0])).toContain("/fresh/");
  expect(new Headers(fetcher.mock.calls.at(-1)![1]?.headers).get("range")).toBe(`bytes=${2 * partSize}-${data.length - 1}`);
  expect(f.sent).toHaveLength(3);
  expect(createHash("sha256").update(Buffer.concat(f.sent)).digest("hex")).toBe(hash);
  expect(db.getUserDownloadStats("alice")).toHaveLength(1);
  expect(dl.tempBudget.snapshot().reserved).toBe(0);
  await run(cmd, f.ctx, "lanjut", code);
  expect(fetcher).toHaveBeenCalledTimes(9);
});

it.each(["changed", "ack", "expired", "revoked", "range", "hash", "lost"] as const)(
  "guards MediaFire continuation on %s", async mode => {
    const data = Buffer.alloc(partSize + 10);
    data.write("PK");
    const cmd = createMediaFireCommand(dl);
    const f = fixture();
    const grants = new GroupGrants();
    const request = (...args: string[]) => groupAccess.run(grants.capture(f.ctx.chatId), () => run(cmd, f.ctx, ...args));
    splitSource(data);
    incoming(sliceResponse(data, 0));
    if (mode === "ack") {
      incoming(sliceResponse(data, 1));
      f.sendMedia.mockResolvedValueOnce("ack").mockResolvedValueOnce(undefined);
    } else if (mode === "lost") {
      const stream = new ReadableStream({
        start(c) { c.enqueue(new Uint8Array([1,2,3])); },
        pull(c) { c.error(new Error("ECONNRESET")); },
      });
      incoming(new Response(stream, { status: 206, headers: { "content-range": `bytes ${partSize}-${data.length - 1}/${data.length}` } }));
    } else incoming(new Response(null, { status: 410 }));
    await request(mf);
    if (mode === "ack") {
      expect(f.reply.mock.calls.at(-1)?.[0]).toContain("Periksa chat");
    } else {
      const code = partTicket(f);
      if (mode === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 901000);
      if (mode === "revoked") grants.revoke(f.ctx.chatId);
      const hash = createHash("sha256").update(data).digest("hex");
      incoming(info({ size: data.length, filename: "demo.zip", hash: mode === "changed" ? "0".repeat(64) : hash }),
        new Response(button.replace("/test/", "/" + key + "/")));
      if (mode === "hash") data[partSize] = 1;
      incoming(mode === "range" ? new Response("full") : sliceResponse(data, 1));
      await request("lanjut", code);
      expect(fetcher).toHaveBeenCalledTimes(["revoked", "expired"].includes(mode) ? 5 : mode === "changed" ? 6 : 8);
      if (mode === "lost") {
        expect(f.sent).toHaveLength(2);
        expect(db.getUserDownloadStats("alice")).toHaveLength(1);
        return;
      }
      expect(f.sendMedia).toHaveBeenCalledOnce();
    }
    expect(f.reply.mock.calls.at(-1)?.[0]).not.toContain(".mediafire lanjut");
    expect(db.getUserDownloadStats("alice")).toEqual([]);
  });

it("Bot 2 shares one verified transfer across three groups, isolates cancellation, ACKs and statistics", async () => {
  const jobs = new CommandJobs();
  const cmd = createMediaFireCommand(dl);
  const a = fixture(), b = fixture(), c = fixture();
  const later = deferred<Response>();
  fetcher.mockImplementationOnce(() => later.promise);
  incoming(info(), backup(), new Response("test"));
  const request = (f: ReturnType<typeof fixture>, who: string) => jobs.run(who, ".mediafire",
    () => run(cmd, { ...f.ctx, senderId: who, chatId: who + "@g.us" }, mf));
  const one = request(a, "aa");
  const two = request(b, "bb");
  const three = request(c, "cc");
  const ticket = jobs.list("cc")[0]!;
  expect(ticket.progress).toBe("menunggu sumber");
  expect(jobs.cancel("aa", ticket.id)).toBe("missing");
  expect(jobs.cancel("cc", ticket.id)).toBe("cancelled");
  await expect(three).rejects.toBeInstanceOf(JobCancelledError);
  const ack = deferred<string>();
  b.sendMedia.mockImplementationOnce(() => ack.promise);
  a.sendMedia.mockResolvedValueOnce(undefined);
  later.resolve(challenge());
  try {
    await vi.waitFor(() => expect(b.sendMedia).toHaveBeenCalledOnce());
    expect(a.sendMedia.mock.calls[0]?.[0].filePath).toBe(b.sendMedia.mock.calls[0]?.[0].filePath);
    expect(dl.tempBudget.snapshot().total).toBe(4);
    expect(fetcher).toHaveBeenCalledTimes(4);
  } finally { ack.resolve("ok"); await Promise.all([one, two]); }
  expect(db.getUserDownloadStats("aa")).toEqual([]);
  expect(db.getUserDownloadStats("bb")).toHaveLength(1);
  expect(c.sendMedia).not.toHaveBeenCalled();
  expect(dl.tempBudget.snapshot().total).toBe(0);
});

it("never coalesces signed input or unverified sources", async () => {
  const cmd = createMediaFireCommand(dl);
  for (const url of [mf + "?signature=test", mf]) {
    incoming(new Response(button), new Response("first"), new Response(button), new Response("second"));
    const a = fixture(), b = fixture();
    await Promise.all([run(cmd, a.ctx, url), run(cmd, { ...b.ctx, chatId: "b@g.us" }, url)]);
    expect(a.sent[0]?.toString()).toBe("first");
    expect(b.sent[0]?.toString()).toBe("second");
  }
  expect(fetcher).toHaveBeenCalledTimes(8);
});


it("Bot 2 resumes part 23 of 32 with one range per confirmed part and no repeated bytes", async () => {
  const size = 1024;
  vi.spyOn(dl, "maxWhatsappMb", "get").mockReturnValue(size / 1048576);
  const data = Buffer.alloc(32 * size);
  data.write("PK");
  const meta = () => info({ size: data.length, filename: "demo.zip",
    hash: createHash("sha256").update(data).digest("hex") });
  const jobs = new CommandJobs();
  const cmd = createMediaFireCommand(dl);
  const f = fixture();
  const headers: string[] = [];
  const ranges = (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const start = i * size, end = start + size - 1;
      fetcher.mockImplementationOnce(async (_, init) => {
        headers.push(new Headers(init?.headers).get("range")!);
        return new Response(new Uint8Array(data.subarray(start, end + 1)), {
          status: 206, headers: { "content-range": `bytes ${start}-${end}/${data.length}` },
        });
      });
    }
  };
  const progress: string[] = [];
  f.sendMedia.mockImplementation(async media => {
    progress.push(jobs.list("owner")[0]?.progress ?? "");
    expect(jobs.list("other")).toEqual([]);
    f.sent.push(readFileSync(media.filePath));
    return "sent";
  });
  incoming(challenge(), meta(), backup());
  ranges(0, 22);
  incoming(new Response(null, { status: 403 }));
  await jobs.run("owner", ".mediafire", () => run(cmd, f.ctx, mf));
  const id = partTicket(f);
  expect(progress[2]).toContain("2/32 terkonfirmasi • estimasi");
  expect(f.reply.mock.calls.at(-1)?.[0]).toContain("Lanjut bagian 23");
  incoming(meta(), challenge(), backup());
  ranges(22, 32);
  await jobs.run("owner", ".mediafire", () => run(cmd, f.ctx, "lanjut", id));
  expect(progress[22]).toContain("22/32 terkonfirmasi");
  expect(headers).toEqual(Array.from({ length: 32 }, (_, i) => `bytes=${i * size}-${(i + 1) * size - 1}`));
  expect(Buffer.concat(f.sent).equals(data)).toBe(true);
  expect(f.sent).toHaveLength(32);
  expect(dl.tempBudget.snapshot().peaks.total).toBe(size);
  expect(jobs.list("owner")).toEqual([]);
});


it("honors MediaFire backup Retry-After and measures confirmed files without promoting paid routes", async () => {
  const cmd = createMediaFireCommand(dl);
  const jere = vi.spyOn(dl, "publicBackup");
  incoming(challenge(), info(), new Response(null, { status: 429, headers: { "retry-after": "120" } }),
    Response.json({ downloadLink: cdnUrl }), new Response("test"),
    challenge(), info(), Response.json({ downloadLink: cdnUrl }), new Response("test"));
  const a = fixture(), b = fixture();
  await run(cmd, a.ctx, mf);
  await run(cmd, { ...b.ctx, chatId: "b@g.us" }, mf);
  expect(a.sent.length + b.sent.length).toBe(2);
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("prexzyapis"))).toHaveLength(1);
  expect(jere).not.toHaveBeenCalled();
  expect(dl.providerReport()).toMatch(/Prexzy .*http_429.*\d+ dtk/);
  expect(dl.providerReport()).toMatch(/DavidCyrilTech .*2\/2\/2\/2/);
  expect(dl.providerReport()).not.toContain(key);
});

it("keeps a follower alive when the queued leader cancels in another group", async () => {
  const busy = deferred<void>();
  const active = dl.queuePublic(() => busy.promise, () => {});
  const jobs = new CommandJobs();
  const cmd = createMediaFireCommand(dl);
  const a = fixture(), b = fixture();
  const leader = jobs.run("A", ".mediafire", () => run(cmd, a.ctx, mf));
  const follower = jobs.run("B", ".mediafire", () => run(cmd, { ...b.ctx, chatId: "b@g.us" }, mf));
  incoming(new Response(button), new Response("test"));
  try {
    const id = jobs.list("A")[0]!.id;
    expect(jobs.cancel("A", id)).toBe("cancelled");
    await expect(leader).rejects.toBeInstanceOf(JobCancelledError);
  } finally {
    busy.resolve();
    await Promise.all([active, follower]);
  }
  expect(a.sent).toEqual([]);
  expect(b.sent[0]?.toString()).toBe("test");
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("promotes free MediaFire results only after validated bytes and ACK, keeping JereXD last", async () => {
  const cmd = createMediaFireCommand(dl);
  const jere = vi.spyOn(dl, "publicBackup");
  for (let i = 0; i < 6; ++i) {
    incoming(challenge(), info());
    if (i < 5) incoming(Response.json({ status: true }));
    incoming(Response.json({ downloadLink: cdnUrl }), new Response("test"));
    const f = fixture();
    await run(cmd, { ...f.ctx, chatId: (i % 3) + "@g.us" }, mf);
    expect(f.sent).toHaveLength(1);
  }
  expect(fetcher.mock.calls.filter(([url]) => String(url).includes("prexzyapis"))).toHaveLength(5);
  expect(jere).not.toHaveBeenCalled();
  expect(dl.providerReport()).toMatch(/DavidCyrilTech .*6\/6\/6\/6/);
});
