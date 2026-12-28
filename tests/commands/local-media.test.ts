import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createImgPromptCommand } from "../../src/commands/ai/imgprompt.js";
import { createBratCommand } from "../../src/commands/media/brat.js";
import { createBratVidCommand } from "../../src/commands/media/bratvid.js";
import * as cloud from "../../src/services/media/cloudconvert.js";
import { createCompressCommand } from "../../src/commands/media/compress.js";
import type { LocalMedia } from "../../src/commands/media/local-job.js";
import { createQrCommand } from "../../src/commands/tools/qr.js";
import { createScanQrCommand } from "../../src/commands/tools/scanqr.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { Sender } from "../../src/core/sender.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import { activeTempPaths, withTempFiles } from "../../src/services/active-temp.js";
import { CommandJobs, JobCancelledError } from "../../src/services/command-jobs.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";
import { readMediaInfo } from "../../src/services/media/media-info.js";
import { extractAnimatedWebpFrames } from "../../src/services/media/webp-exif.js";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "local-media-")); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });

function fixture(kind = "image", mimetype = "image/png") {
  const queue = new MediaJobQueue(1, 1);
  const service: LocalMedia = {
    defaultPackMeta: { packName: "test", publisher: "test" },
    queueLocalMedia: (_, task, wait) => queue.add(() => task(root), wait),
  };
  const input = join(root, "received");
  const cleanup = vi.fn();
  const reply = vi.fn(async (_text: string, _options?: unknown) => "sent");
  const downloadMedia = vi.fn(async () => ({ filePath: input, cleanup }));
  let bytes = Buffer.alloc(0);
  let protectedDuringSend = false;
  const sendMedia = vi.fn(async (media: OutboundMediaPayload, _options?: unknown): Promise<string | undefined> => {
    protectedDuringSend = activeTempPaths().has(media.filePath);
    bytes = readFileSync(media.filePath);
    return "sent";
  });
  const quoted = { text: "teks balasan", media: { kind, mimetype, fileLengthBytes: 123 } };
  const ctx = { quoted, reply, downloadMedia, sendMedia } as unknown as BotContext;
  return { ctx, service, input, cleanup, reply, downloadMedia, sendMedia, quoted, queue,
    bytes: () => bytes, protectedDuringSend: () => protectedDuringSend };
}

it("round-trips a QR through JPEG, suppresses URL previews and protects active output", async () => {
  const f = fixture("document", "image/jpeg");
  const text = "https://example.invalid/tes?abc=1&ok=2 🎵\n.ping";
  f.quoted.text = text;
  await withTempFiles(() => createQrCommand(f.service).run(f.ctx, [], ""));
  expect(f.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ kind: "image" }), { requireAck: true });
  expect(f.protectedDuringSend()).toBe(true);
  expect(readdirSync(root)).toEqual([]);
  await sharp(f.bytes()).resize(600).jpeg({ quality: 72 }).toFile(f.input);
  await createScanQrCommand(f.service).run(f.ctx, [], "");
  expect(f.reply).toHaveBeenCalledWith("Hasil QR\n" + text, { linkPreview: false });
  expect(f.cleanup).toHaveBeenCalledOnce();

  const sendMessage = vi.fn(async () => ({ key: { id: "sent" } }));
  const sender = new Sender(() => ({ sendMessage } as unknown as WASocket),
    new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), root);
  await sender.reply("test@g.us", text, undefined, { linkPreview: false });
  expect(sendMessage).toHaveBeenCalledWith("test@g.us", { text, linkPreview: null }, expect.anything());
});

it("keeps a dense QR readable at the byte limit after JPEG conversion", async () => {
  const f = fixture();
  const text = "a1b2zz!!".repeat(200);
  await createQrCommand(f.service).run(f.ctx, [], text);
  await sharp(f.bytes()).jpeg({ quality: 65 }).toFile(f.input);
  await createScanQrCommand(f.service).run(f.ctx, [], "");
  expect(f.reply).toHaveBeenCalledWith("Hasil QR\n" + text, { linkPreview: false });
});

it("handles a blank image, invalid file, missing input, and excessive UTF-8 bytes", async () => {
  const f = fixture();
  await sharp({ create: { width: 150, height: 150, channels: 3, background: "white" } }).png().toFile(f.input);
  const scan = createScanQrCommand(f.service);
  await scan.run(f.ctx, [], "");
  expect(f.reply.mock.calls[0]?.[0]).toContain("QR tidak ditemukan");
  writeFileSync(f.input, "<svg/>");
  await scan.run(f.ctx, [], "");
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining("WebP statis"));
  await scan.run({ ...f.ctx, quoted: null }, [], "");
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining(".scanqr"));
  await createQrCommand(f.service).run(f.ctx, [], "🎵".repeat(401));
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining("1.600"));
  expect(f.cleanup).toHaveBeenCalledTimes(2);
  expect(f.sendMedia).not.toHaveBeenCalled();
});

it.each([false, true])("makes opaque white Brat stickers, animated=%s", async animated => {
  const f = fixture();
  const cmd = (animated ? createBratVidCommand : createBratCommand)(f.service);
  await cmd.run(f.ctx, [], animated ? "ini & <abc>" : "");
  expect(f.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ kind: "sticker", isAnimated: animated }), { requireAck: true });
  const photo = sharp(f.bytes());
  const meta = await photo.metadata();
  expect(meta.width).toBe(512);
  expect(meta.height).toBe(512);
  expect(meta.pages ?? 1).toBe(animated ? 3 : 1);
  if (animated) expect(meta.delay).toEqual([260, 260, 1050]);
  const pixels = await photo.ensureAlpha().raw().toBuffer();
  expect([...pixels.subarray(0, 4)]).toEqual([255, 255, 255, 255]);
  expect(pixels.includes(0)).toBe(true);
  expect(f.bytes().length).toBeLessThan(animated ? 500000 : 100000);
  expect(readdirSync(root)).toEqual([]);
});

it.each([false, true])("left aligns every wrapped Brat line and frame, animated=%s", async animated => {
  const f = fixture();
  const cmd = (animated ? createBratVidCommand : createBratCommand)(f.service);
  // Capitals have no detached dots or descenders, so blank rows separate lines.
  for (const text of ["HI", "HI HOME HI"]) {
    f.quoted.text = text;
    await cmd.run(f.ctx, [], animated ? "" : text);
    const { data, info } = await sharp(f.bytes(), { animated: true })
      .removeAlpha().greyscale().raw().toBuffer({ resolveWithObject: true });
    const frames = info.height / 512;
    expect(frames).toBe(animated ? (text === "HI" ? 2 : 3) : 1);
    for (let frame = 0; frame < frames; frame++) {
      const starts: number[] = [];
      let inLine = false;
      for (let y = 0; y < 512; y++) {
        const offset = (frame * 512 + y) * info.width;
        const x = data.subarray(offset, offset + info.width).findIndex(value => value < 128);
        if (x >= 0) {
          if (!inLine) starts.push(x);
          else starts[starts.length - 1] = Math.min(starts.at(-1)!, x);
        }
        inLine = x >= 0;
      }
      expect(starts.length).toBeGreaterThan(text !== "HI" && frame === frames - 1 ? 1 : 0);
      for (const x of starts) {
        expect(x).toBeGreaterThanOrEqual(32);
        expect(x).toBeLessThanOrEqual(35);
      }
    }
  }
});

it.each([false, true])("keeps Brat words intact and readable, animated=%s", async animated => {
  const f = fixture();
  const cmd = (animated ? createBratVidCommand : createBratCommand)(f.service);
  for (const text of ["aku admin", "admin", "memerdekakan", "BULLSHIT"]) {
    await cmd.run(f.ctx, [], text);
    const frames = animated ? extractAnimatedWebpFrames(f.bytes()).frames.map(frame => frame.webpBytes) : [f.bytes()];
    expect(frames).toHaveLength(animated ? 2 : 1);
    for (const [i, frame] of frames.entries()) {
      const pixels = await sharp(frame).removeAlpha().greyscale().raw().toBuffer();
      const bands: number[] = [];
      let gap = 512;
      for (let y = 0; y < 512; y++) {
        const row = pixels.subarray(y * 512, (y + 1) * 512);
        if (!row.some(value => value < 128)) { gap++; continue; }
        // Ignore small gaps such as the dot on the i in admin.
        if (gap > 6) bands.push(y);
        gap = 0;
      }
      expect(bands.length, text).toBe(text === "aku admin" && i === frames.length - 1 ? 2 : 1);
    }
  }
  expect(f.sendMedia).toHaveBeenCalledTimes(4);
});

it.each([false, true])("wraps oversized Brat words instead of rejecting them, animated=%s", async animated => {
  const f = fixture();
  const cmd = (animated ? createBratVidCommand : createBratCommand)(f.service);
  const samples = ["fyicgjchkcgjcgkchkygxhfzdsrdi", "hdheuehebdjfjffjngfkfofnsnsj".repeat(2),
    "W".repeat(50), "W".repeat(200), "aku " + "W".repeat(50) + " admin"];
  for (const text of samples) {
    await cmd.run(f.ctx, [], text);
    expect(f.reply).not.toHaveBeenCalled();
    const frames = animated ? extractAnimatedWebpFrames(f.bytes()).frames.map(frame => frame.webpBytes) : [f.bytes()];
    expect(frames).toHaveLength(animated ? Math.max(2, text.split(" ").length) : 1);
    if (animated) expect(frames[0]!.equals(frames.at(-1)!)).toBe(false);
    const pixels = await sharp(frames.at(-1)!).removeAlpha().greyscale().raw().toBuffer();
    let lines = 0, ink = false;
    const widths: number[] = [];
    for (let y = 0; y < 512; y++) {
      const row = pixels.subarray(y * 512, (y + 1) * 512);
      const start = row.findIndex(v => v < 128);
      if (start >= 0) {
        if (!ink) { lines++; widths.push(0); }
        widths[lines - 1] = Math.max(widths.at(-1)!, row.findLastIndex(v => v < 128) - start);
        if (start < 32 || row.findLastIndex(v => v < 128) >= 480 || y < 32 || y >= 480)
          throw Error("Ink outside sticker margins");
      }
      ink = start >= 0;
    }
    expect(lines, text).toBeGreaterThan(1);
    if (text === samples[0]) expect(Math.min(...widths)).toBeGreaterThan(150);
  }
  expect(f.sendMedia).toHaveBeenCalledTimes(samples.length);
});

it.each([false, true])("only draws hyphens typed by the user in every Brat frame, animated=%s", async animated => {
  const f = fixture();
  const cmd = (animated ? createBratVidCommand : createBratCommand)(f.service);
  for (const text of ["BULLSHIT", "BULL-SHIT"]) {
    await cmd.run(f.ctx, [], text);
    const frames = animated ? extractAnimatedWebpFrames(f.bytes()).frames.map(frame => frame.webpBytes) : [f.bytes()];
    expect(frames).toHaveLength(animated ? 2 : 1);
    for (const frame of frames) {
      const pixels = await sharp(frame).removeAlpha().greyscale().raw().toBuffer();
      // These capitals each occupy one run of columns per line. A dash adds a run.
      const columns = new Uint8Array(512);
      let glyphs = 0;
      for (let y = 0; y <= 512; y++) {
        let blank = true;
        for (let x = 0; x < 512; x++) {
          if (y < 512 && pixels[y * 512 + x]! < 128) {
            columns[x] = 1;
            blank = false;
          }
        }
        if (!blank) continue;
        for (let x = 0; x < 512; x++) {
          if (columns[x] && !columns[x - 1]) glyphs++;
        }
        columns.fill(0);
      }
      expect(glyphs).toBe(text.length);
    }
  }
});

it("replaces every Brat frame with opaque pixels and ends exactly like the static sticker", async () => {
  const f = fixture();
  const text = "aku admin. kamu member";
  await createBratCommand(f.service).run(f.ctx, [], text);
  const still = await sharp(f.bytes()).ensureAlpha().raw().toBuffer();
  await createBratVidCommand(f.service).run(f.ctx, [], text);
  const { frames } = extractAnimatedWebpFrames(f.bytes());
  expect(frames).toHaveLength(4);
  const firstRow = (pixels: Buffer) => Math.floor(pixels.findIndex(value => value < 128) / (512 * 4));
  for (const frame of frames) {
    expect(frame).toMatchObject({ x: 0, y: 0, width: 512, height: 512, blend: false });
    const pixels = await sharp(frame.webpBytes).ensureAlpha().raw().toBuffer();
    expect(pixels.every((v, i) => i % 4 !== 3 || v === 255)).toBe(true);
    expect(firstRow(pixels)).toBe(firstRow(still));
  }
  const last = await sharp(f.bytes(), { page: 3 }).ensureAlpha().raw().toBuffer();
  expect(last.equals(still)).toBe(true);
});

it("animates one word and rejects overlong or invisible Brat input", async () => {
  const f = fixture();
  const cmd = createBratVidCommand(f.service);
  await cmd.run(f.ctx, [], "halo");
  expect((await sharp(f.bytes()).metadata()).pages).toBe(2);
  for (const text of ["a ".repeat(25), "a".repeat(201), "\u200b"]) await cmd.run(f.ctx, [], text);
  expect(f.sendMedia).toHaveBeenCalledOnce();
  expect(f.reply).toHaveBeenCalledTimes(3);
});

it("never submits an image to Gemini if the upload notice has no message ID", async () => {
  const f = fixture();
  await sharp({ create: { width: 12, height: 12, channels: 3, background: "white" } }).png().toFile(f.input);
  const analyzeStateless = vi.fn(async () => "test");
  const cmd = createImgPromptCommand(f.service, { isConfigured: true, analyzeStateless });
  const reply = vi.fn(async () => undefined);
  await cmd.run({ ...f.ctx, reply }, [], "");
  expect(reply).toHaveBeenCalledWith(expect.stringContaining("tidak diunggah"));
  expect(analyzeStateless).not.toHaveBeenCalled();
  expect(f.cleanup).toHaveBeenCalledOnce();
  await cmd.run(f.ctx, [], "");
  expect(analyzeStateless).toHaveBeenCalledOnce();
});

it("requires an API key and a successful notice before uploading", async () => {
  const f = fixture();
  const convert = vi.spyOn(cloud, "cloudConvert").mockResolvedValue(true);
  await createCompressCommand(f.service).run(f.ctx, [], "");
  expect(f.downloadMedia).not.toHaveBeenCalled();
  expect(f.reply).toHaveBeenCalledWith(expect.stringContaining("CLOUDCONVERT_API_KEY"));
  f.reply.mockRejectedValueOnce(new Error("connection lost"));
  await createCompressCommand(f.service, ".", "test").run(f.ctx, [], "");
  expect(convert).not.toHaveBeenCalled();
  expect(f.cleanup).toHaveBeenCalledOnce();
});

it.each([true, false])("compresses a photo, preserving transparency=%s", async alpha => {
  const f = fixture();
  await sharp({ create: { width: 120, height: 160, channels: alpha ? 4 : 3, background: { r: 75, g: 45, b: 18, alpha: 0.5 } } })
    .png({ compressionLevel: 0 }).toFile(f.input);
  const convert = vi.spyOn(cloud, "cloudConvert").mockImplementation(async (_, input, output, options) => {
    expect(options).toMatchObject({ engine: "imagemagick", input_format: "png", output_format: alpha ? "png" : "jpg", strip: true });
    await sharp(input).toFormat(alpha ? "png" : "jpeg").toFile(output);
    return true;
  });
  await createCompressCommand(f.service, ".", "fake-test").run(f.ctx, [], "");
  expect(convert).toHaveBeenCalledOnce();
  expect(f.sendMedia).toHaveBeenCalledWith(expect.objectContaining({
    kind: alpha ? "document" : "image", caption: expect.stringContaining("hemat"),
  }), { requireAck: true });
  const meta = await sharp(f.bytes()).metadata();
  expect(meta.hasAlpha).toBe(alpha);
  expect(meta.format).toBe(alpha ? "png" : "jpeg");
  expect(f.bytes().length).toBeLessThan(readFileSync(f.input).length);
  expect(f.cleanup).toHaveBeenCalledOnce();
});

it.each([[30, false, 30], [30, true, 24], [15, true, 15]] as const)(
  "preserves portrait video and optional audio at %i fps, cap=%s", async (fps, cap, expected) => {
    const f = fixture("document", "video/mp4");
    const audio = fps === 30;
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i",
      "testsrc2=size=270x480:duration=1:rate=" + fps, ...(audio ? ["-f", "lavfi", "-i", "sine=duration=1"] : []),
      "-c:v", "libx264", "-threads", "2", "-crf", "10", "-c:a", "aac", "-f", "mp4", f.input]);
    vi.spyOn(cloud, "cloudConvert").mockImplementation(async (_, input, output, options) => {
      expect(options).toMatchObject({ engine: "ffmpeg", input_format: "mp4", output_format: "mp4", crf: 28 });
      expect("fps" in options ? options.fps : undefined).toBe(cap && fps > 24 ? 24 : undefined);
      execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-i", input, "-c:v", "libx264", "-crf", "28",
        "-threads", "2", "-r", String(expected), "-c:a", "aac", output]);
      return true;
    });
    const flags = cap ? ["24fps", "doc"] : [];
    await createCompressCommand(f.service, ".", "fake-test").run(f.ctx, flags, flags.join(" "));
    expect(f.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ kind: cap ? "document" : "video" }), { requireAck: true });
    expect(f.bytes().length).toBeLessThan(readFileSync(f.input).length);
    const out = join(root, "check.mp4");
    writeFileSync(out, f.bytes());
    const info = await readMediaInfo(out);
    expect(info.streams[0]).toMatchObject({ width: 270, height: 480, codec_name: "h264", avg_frame_rate: expected + "/1" });
    expect(info.streams.some(s => s.codec_name === "aac")).toBe(audio);
    // The Live provider added two frames converting 30 to 24 FPS, without extending AAC.
    const tolerance = cap && fps > expected ? 2 / expected + 0.001 : 0.05;
    expect(Math.abs(info.format.duration - 1)).toBeLessThanOrEqual(tolerance);
    if (audio) expect(info.streams.find(s => s.codec_type === "audio")?.duration).toBeCloseTo(1, 1);
    expect(f.cleanup).toHaveBeenCalledOnce();
  });

it("does not forward a smaller photo if transparency disappeared", async () => {
  const f = fixture();
  await sharp({ create: { width: 96, height: 96, channels: 4, background: "#ffffff80" } })
    .png({ compressionLevel: 0 }).toFile(f.input);
  vi.spyOn(cloud, "cloudConvert").mockImplementation(async (_, input, output) => {
    await sharp(input).removeAlpha().png().toFile(output);
    return true;
  });
  await createCompressCommand(f.service, ".", "fake-test").run(f.ctx, ["doc"], "doc");
  expect(f.sendMedia).not.toHaveBeenCalled();
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining("format berubah"));
  expect(readdirSync(root)).toEqual(["received"]);
});

it("skips larger output and rejects bad flags, oversized input and unsupported documents", async () => {
  const f = fixture();
  const cmd = createCompressCommand(f.service, ".", "fake-test");
  vi.spyOn(cloud, "cloudConvert").mockResolvedValue(false);
  await sharp({ create: { width: 1, height: 1, channels: 3, background: "white" } }).png().toFile(f.input);
  await cmd.run(f.ctx, [], "");
  expect(f.reply).toHaveBeenCalledWith(expect.stringContaining("tidak lebih kecil"), { linkPreview: false });
  for (const flag of ["24fps", "x"]) await cmd.run(f.ctx, [flag], flag);
  f.quoted.media.fileLengthBytes = 36 * 1024 * 1024;
  await cmd.run(f.ctx, [], "");
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining("35 MB"));
  f.quoted.media.kind = "document";
  f.quoted.media.mimetype = "text/html";
  await cmd.run(f.ctx, [], "");
  expect(f.downloadMedia).toHaveBeenCalledOnce();
  expect(f.sendMedia).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual(["received"]);
});

it("cleans up failed sends and never claims an unacknowledged upload", async () => {
  const f = fixture();
  f.sendMedia.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("/private/file"));
  for (let i = 0; i < 2; i++) {
    await createBratCommand(f.service).run(f.ctx, [], "hai");
    expect(existsSync(f.sendMedia.mock.calls[i]![0].filePath)).toBe(false);
  }
  expect(f.reply.mock.calls[0]?.[0]).toContain("belum dikonfirmasi");
  expect(f.reply.mock.calls[1]?.[0]).toContain("gagal dikirim");
});

it("cancels or refuses waiting jobs without starting a media download", async () => {
  const f = fixture();
  const jobs = new CommandJobs();
  let release!: () => void;
  const running = f.queue.add(() => new Promise<void>(resolve => { release = resolve; }));
  const scan = createScanQrCommand(f.service);
  const job = jobs.run("owner", ".scanqr", () => scan.run(f.ctx, [], ""));
  try {
    await new Promise(resolve => setImmediate(resolve));
    const ticket = jobs.list("owner")[0]!;
    expect(f.reply).toHaveBeenCalledWith(expect.stringContaining(ticket.id));
    await scan.run(f.ctx, [], "");
    expect(f.reply).toHaveBeenCalledWith(expect.stringContaining("Antrean penuh"));
    expect(jobs.cancel("owner", ticket.id)).toBe("cancelled");
    await expect(job).rejects.toBeInstanceOf(JobCancelledError);
    expect(f.downloadMedia).not.toHaveBeenCalled();
  } finally {
    release();
    await running;
  }
});

it("ignores a forged video playlist and cleans up after an expired download", async () => {
  const f = fixture("video", "video/mp4");
  writeFileSync(f.input, "#EXTM3U\n#EXTINF:6,\nhttps://example.invalid/not-media\n");
  const cmd = createCompressCommand(f.service, ".", "fake-test");
  await cmd.run(f.ctx, [], "");
  expect(f.cleanup).toHaveBeenCalledOnce();
  expect(f.reply).toHaveBeenCalledWith(expect.stringContaining("Gagal memproses"));
  f.downloadMedia.mockRejectedValueOnce(new Error("expired private URL"));
  await cmd.run(f.ctx, [], "");
  expect(f.reply).toHaveBeenLastCalledWith(expect.stringContaining("Unduhan gagal"));
  expect(f.sendMedia).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual(["received"]);
});

it("reads a rotated, inverted code and makes hidden direction controls visible", async () => {
  const f = fixture();
  await createQrCommand(f.service).run(f.ctx, [], "hello\u202eworld");
  await sharp(f.bytes()).rotate(90).negate({ alpha: false }).png().toFile(f.input);
  await createScanQrCommand(f.service).run(f.ctx, [], "");
  expect(f.reply).toHaveBeenCalledWith("Hasil QR\nhello[U+202e]world", { linkPreview: false });
});
