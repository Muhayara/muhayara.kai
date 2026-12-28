import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createMediaInfoCommand } from "../../src/commands/media/mediainfo.js";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type BotContext } from "../../src/core/types.js";
import { CommandJobs, JobCancelledError } from "../../src/services/command-jobs.js";
import * as mediaInfo from "../../src/services/media/media-info.js";
import { MediaJobQueue, MediaQueueFullError } from "../../src/services/media-job-queue.js";
import { formatMediaInfo, inspectMediaFile } from "../../src/services/media/media-info.js";

it("reads vertical, rotated silent and audio-only fixtures without exposing tags or paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mediainfo-"));
  const encode = (name: string, ...args: string[]) => {
    const out = path.join(dir, name);
    execFileSync("ffmpeg", ["-v", "error", ...args, "-metadata", "title=private-title", out]);
    return out;
  };
  try {
    const video = encode("clip.mp4", "-f", "lavfi", "-i", "color=s=180x320:r=30000/1001",
      "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "1", "-c:v", "libx264", "-c:a", "aac");
    const report = await inspectMediaFile(video);
    for (const text of ["180 × 320", "9:16", "FPS: 29.97", "H264", "AAC · mono · 48 kHz", "Durasi: 00:00:01", "Ukuran:"]) {
      expect(report).toContain(text);
    }
    expect(report).toMatch(/Bitrate total: \d+ kbps/);
    expect(report).toMatch(/Bitrate video: \d+ kbps/);
    expect(report).toMatch(/Bitrate audio: \d+ kbps/);
    expect(report).not.toMatch(/private-title|clip.mp4|mediainfo-/);
    // FFmpeg < 6 uses the rotate tag instead of the display_rotation input option.
    const version = execFileSync("ffmpeg", ["-version"], { encoding: "utf8" });
    const major = Number(/ffmpeg version n?(\d+)\./.exec(version)?.[1]);
    const silent = major < 6
      ? encode("rotated.mp4", "-i", video, "-an", "-c:v", "copy", "-metadata:s:v:0", "rotate=90")
      : encode("rotated.mp4", "-display_rotation:v:0", "90", "-i", video, "-an", "-c:v", "copy");
    const rotated = await inspectMediaFile(silent);
    expect(rotated).toContain("320 × 180");
    expect(rotated).toContain("Rasio: 16:9");
    expect(rotated).toContain("Audio: tidak ada");
    expect(rotated).toContain("rotasi");
    const audio = encode("voice.ogg", "-i", video, "-vn", "-c:a", "libopus");
    const voice = await inspectMediaFile(audio);
    expect(voice).toContain("OPUS");
    expect(voice).not.toMatch(/FPS|Resolusi/);
    fs.writeFileSync(video, "bad data");
    await expect(inspectMediaFile(video)).rejects.toThrow();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("ignores album art, selects default audio and respects anamorphic display ratios", () => {
  const format = { duration: "62.500", size: "125000" };
  const streams = [
    { codec_type: "video", disposition: { attached_pic: 1 } },
    { codec_type: "audio", codec_name: "aac" },
    { codec_type: "audio", codec_name: "flac", disposition: { default: 1 }, channels: 2 },
  ];
  const audio = formatMediaInfo({ format, streams });
  expect(audio).toContain("FLAC · stereo");
  expect(audio).toContain("00:01:02.500");
  expect(audio).toContain("16 kbps");
  expect(audio).not.toContain("FPS");
  const video = formatMediaInfo({ format, streams: [{
    codec_type: "video", width: 720, height: 576, display_aspect_ratio: "16:9",
    avg_frame_rate: "0/0", r_frame_rate: "25/1", tags: { rotate: "-90" },
  }] });
  expect(video).toContain("Rasio: 9:16");
  expect(video).toContain("FPS: 25");
});

function fixture() {
  const cleanup = vi.fn();
  const downloadMedia = vi.fn(async () => ({ filePath: "/private/file", cleanup }));
  const reply = vi.fn(async (_message: string) => "id");
  const quoted = { media: { kind: "document", mimetype: "video/mp4", fileLengthBytes: 42 } };
  return { ctx: { quoted, downloadMedia, reply } as unknown as BotContext, cleanup, downloadMedia, reply, quoted };
}

it("rejects invalid replies, oversized media and a full queue before downloading", async () => {
  const { ctx, quoted, downloadMedia, reply } = fixture();
  const service = { queueLocalMedia: vi.fn().mockRejectedValue(new MediaQueueFullError()) };
  const cmd = createMediaInfoCommand(service);
  await cmd.run({ ...ctx, quoted: null }, [], "");
  expect(reply).toHaveBeenLastCalledWith(expect.stringContaining(".mediainfo"));
  quoted.media.mimetype = "text/html";
  await cmd.run(ctx, [], "");
  quoted.media.mimetype = "audio/ogg";
  quoted.media.fileLengthBytes = DEFAULT_MAX_INBOUND_MEDIA_BYTES + 1;
  await cmd.run(ctx, [], "");
  expect(reply).toHaveBeenLastCalledWith(expect.stringContaining("35 MB"));
  quoted.media.fileLengthBytes = 42;
  expect(service.queueLocalMedia).not.toHaveBeenCalled();
  await cmd.run(ctx, [], "");
  expect(reply).toHaveBeenLastCalledWith(expect.stringContaining("Antrean penuh"));
  expect(downloadMedia).not.toHaveBeenCalled();
});

it("cleans up on success and failure without leaking ffprobe errors", async () => {
  const { ctx, cleanup, reply } = fixture();
  const inspect = vi.spyOn(mediaInfo, "inspectMediaFile").mockResolvedValueOnce("report").mockRejectedValueOnce(new Error("/private/file"));
  const cmd = createMediaInfoCommand({ queueLocalMedia: (_lane, task) => task("") });
  try {
    await cmd.run(ctx, [], "");
    expect(reply).toHaveBeenLastCalledWith("report",{linkPreview:false});
    await cmd.run(ctx, [], "");
    expect(reply).toHaveBeenLastCalledWith(expect.stringContaining("tidak dapat dibaca"));
    expect(JSON.stringify(reply.mock.calls)).not.toContain("private");
    expect(cleanup).toHaveBeenCalledTimes(2);
  } finally { inspect.mockRestore(); }
});

it("preserves cancellation and hides raw transfer errors before inspection", async () => {
  const { ctx, downloadMedia, cleanup, reply } = fixture();
  const cmd = createMediaInfoCommand({ queueLocalMedia: (_lane, task) => task("") });
  downloadMedia.mockRejectedValueOnce(new JobCancelledError()).mockRejectedValueOnce(new Error("/private/file"));
  await expect(cmd.run(ctx, [], "")).rejects.toBeInstanceOf(JobCancelledError);
  expect(reply).not.toHaveBeenCalled();
  await cmd.run(ctx, [], "");
  expect(reply).toHaveBeenCalledWith(expect.stringContaining("Unduhan gagal"));
  expect(JSON.stringify(reply.mock.calls)).not.toContain("private");
  expect(cleanup).not.toHaveBeenCalled();
});

it("cancels a waiting inspection without starting a download", async () => {
  const { ctx, cleanup, reply, downloadMedia } = fixture();
  const jobs = new CommandJobs();
  const queue = new MediaJobQueue(1);
  let release!: () => void;
  const running = queue.add(() => new Promise<void>(resolve => { release = resolve; }));
  const cmd = createMediaInfoCommand({ queueLocalMedia: (_, task, wait) => queue.add(() => task(""), wait) });
  const job = jobs.run("owner", ".mediainfo", () => cmd.run(ctx, [], ""));
  try {
    await new Promise(resolve => setImmediate(resolve));
    const ticket = jobs.list("owner")[0]!;
    expect(reply).toHaveBeenCalledWith(expect.stringContaining(ticket.id));
    expect(jobs.cancel("owner", ticket.id)).toBe("cancelled");
    await expect(job).rejects.toBeInstanceOf(JobCancelledError);
    expect(cleanup).not.toHaveBeenCalled();
    expect(downloadMedia).not.toHaveBeenCalled();
  } finally {
    release();
    await running;
  }
});
