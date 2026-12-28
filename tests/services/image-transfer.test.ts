import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppEnv } from "../../src/config/env.js";
import { JereXdKeyPool } from "../../src/services/downloader/jerexd-client.js";
import { FileTooLargeError } from "../../src/services/downloader/url-guard.js";
import { StickerService } from "../../src/services/media/sticker-service.js";

let root: string;
let png: Buffer;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "bot-image-"));
  png = await sharp({ create: { width: 32, height: 32, channels: 3, background: "red" } }).png().toBuffer();
  writeFileSync(join(root, "source.png"), png);
  vi.stubGlobal("fetch", fetchMock.mockReset());
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
});

function upload(maxBytes = 65536) {
  return new JereXdKeyPool(["test"]).uploadImageAndSaveOutput({
    path: "/api/tools/hd2", inputFilePath: join(root,"source.png"), destFilePath: join(root,"result"), maxBytes,
  });
}

function largeResponse(headers: Record<string,string>) {
  const cancel = vi.fn();
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= 4 * 1024 * 1024) { controller.close(); return; }
      const chunk = Buffer.alloc(16384);
      if (pulled === 0) png.copy(chunk);
      pulled += chunk.length;
      controller.enqueue(chunk);
    },
    cancel,
  }, { highWaterMark: 0 });
  fetchMock.mockResolvedValueOnce(new Response(body, { headers }));
  return { cancel, pulled: () => pulled };
}

it.each([
  ["image/png", "4194304", 0],
  ["image/png", "", 81920],
  ["image/png", "1024", 81920],
  ["application/json", "4194304", 0],
  ["application/json", "", 278528],
] as const)("stops oversized %s with declared length '%s' before buffering a 4 MiB response", async (type, length, bytes) => {
  const fixture = largeResponse({ "content-type": type, ...(length && { "content-length": length }) });
  await expect(upload(type === "application/json" ? 4000000 : 65536)).rejects.toBeInstanceOf(FileTooLargeError);
  expect(fixture.pulled()).toBe(bytes);
  expect(fixture.cancel).toHaveBeenCalledOnce();
  expect(readdirSync(root)).toEqual(["source.png"]);
});

it("replays the file on key failover and follows a guarded image URL from JSON", async () => {
  const uploads: Buffer[] = [];
  fetchMock.mockImplementation(async (_url, options) => {
    if (options?.method === "GET") return new Response(new Uint8Array(png));
    const file = (options?.body as FormData).get("file") as File;
    expect(file.name).toBe("upload.png");
    uploads.push(Buffer.from(await file.arrayBuffer()));
    if (uploads.length === 1) return new Response(null, {status:429});
    return Response.json({ result: { image_url:"https://8.8.8.8/fixture.png" } });
  });
  const destFilePath = join(root,"result");
  const result = await new JereXdKeyPool(["one","two"]).uploadImageAndSaveOutput({
    path:"/api/tools/hd2", inputFilePath: join(root,"source.png"), destFilePath,
  });
  expect(result.meta.keyIndex).toBe(2);
  expect(uploads).toEqual([png,png]);
  expect(readFileSync(destFilePath)).toEqual(png);
});

it("rejects truncated files, invalid binary data and private redirects without leaving partial files", async () => {
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(png), { headers: { "content-length": "8192" } }))
    .mockResolvedValueOnce(new Response("<html>invalid</html>", { headers: { "content-type": "image/png" } }))
    .mockResolvedValueOnce(Response.json({url: "https://8.8.8.8/fixture"}))
    .mockResolvedValueOnce(new Response(null, {status:302, headers:{location:"http://127.0.0.1/image"}}));
  await expect(upload()).rejects.toThrow("tidak lengkap");
  await expect(upload()).rejects.toThrow("Format gambar");
  await expect(upload()).rejects.toThrow("SSRF");
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(readdirSync(root)).toEqual(["source.png"]);
});

it("Bot 2: quote avatars fall back to initials for blocked redirects and oversize images, then clean up", async () => {
  const service = new StickerService({ dbPath:join(root,"bot.db"), stickerPackName:"test", stickerAuthor:"test" } as AppEnv, pino({level:"silent"}));
  const render = async (avatarUrl?: string) => {
    const sticker = await service.createQuoteChatSticker({
      actorId:"test", senderName:"test", text:"fixture", timeLabel:"09:10", avatarUrl,
    });
    try {
      return await sharp(sticker.filePath).raw().toBuffer();
    } finally { sticker.cleanup(); }
  };
  const plain = await render();
  const url = "https://8.8.8.8/fixture";
  fetchMock.mockResolvedValueOnce(new Response(null,{status:302, headers:{location:"http://localhost/test"}}));
  expect((await render(url)).equals(plain)).toBe(true);
  const fixture = largeResponse({"content-length":"6000000"});
  expect((await render(url)).equals(plain)).toBe(true);
  expect(fixture.pulled()).toBe(0);
  expect(fixture.cancel).toHaveBeenCalledOnce();
  fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(png), {headers:{"content-type":"image/png"}}));
  expect((await render(url)).equals(plain)).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(readdirSync(join(root,"tmp"))).toEqual([]);
}, 15000);
