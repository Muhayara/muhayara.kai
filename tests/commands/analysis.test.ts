import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createImgPromptCommand } from "../../src/commands/ai/imgprompt.js";
import { createTranscribeCommand } from "../../src/commands/ai/transcribe.js";
import { createYtSummaryCommand } from "../../src/commands/ai/ytsummary.js";
import { CommandPerf } from "../../src/services/health/command-perf.js";
import { CommandTrace } from "../../src/services/health/command-trace.js";
import type { LocalMedia } from "../../src/commands/media/local-job.js";
import { parseEnv } from "../../src/config/env.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import { AiService } from "../../src/services/ai/ai-service.js";
import { cleanCaptions, videoUrl } from "../../src/services/ai/youtube-text.js";
import { BotDatabase } from "../../src/services/db/store.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "wa-analysis-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const id = "ABCDEFGHIJK";
const url = "https://youtu.be/" + id;
const canonical = "https://www.youtube.com/watch?v=" + id;

function fixture(kind = "audio") {
  const service: LocalMedia = {
    defaultPackMeta: { packName: "a", publisher: "b" },
    queueLocalMedia: (_, run) => run(dir),
  };
  const filePath = join(dir, "source");
  const cleanup = vi.fn();
  const reply = vi.fn(async (_text: string, _options?: unknown) => "id");
  const texts: string[] = [];
  const media = { kind, mimetype: kind + "/test", seconds: 5, fileLengthBytes: 10 };
  const downloadMedia = vi.fn(async () => ({ filePath, cleanup }));
  const ctx = { quoted: { media }, downloadMedia, reply,
    sendMedia: async (file: OutboundMediaPayload) => {
      texts.push(readFileSync(file.filePath, "utf8"));
      return "sent";
    },
  } as unknown as BotContext;
  const speech = vi.fn(async (_input: string, _out: string, _language: string) => "teks suara");
  const ai = { isConfigured: true, analyzeStateless: vi.fn(async (_mode: string, _data: string) => "hasil") };
  const get = vi.fn(async (_url: string, _audio?: string) => "teks subtitle");
  const yt = createYtSummaryCommand(service, ai, speech, ".", get);
  return { service, ctx, cleanup, media, filePath, reply, downloadMedia, speech, ai, texts, get, yt };
}

it("only accepts single video URLs and strips tracking", () => {
  expect(videoUrl(url + "?si=abc")).toBe(canonical);
  expect(videoUrl("https://www.youtube.com/shorts/" + id)).toBe(canonical);
  for (const bad of ["https://localhost/" + id, "https://youtu.be.invalid/" + id, "file:///test",
    "https://youtube.com/playlist?list=aaa", "https://youtube.com/watch?v=short"]) expect(videoUrl(bad)).toBeNull();
});

it("cleans multiline JSON3 segments and ignores duplicated lines", () => {
  const line = { segs: [{ utf8: "halo " }, { utf8: "\nbro" }] };
  expect(cleanCaptions({ events: [{}, line, line, { segs: [{ utf8: "tes" }] }] })).toBe("halo bro\ntes");
});

it("keeps transcript-only requests local to the subtitle path and removes long TXT after send", async () => {
  const f = fixture();
  f.ai.isConfigured = false;
  f.get.mockResolvedValueOnce("a".repeat(3400));
  await f.yt.run(f.ctx, ["transcript", url], "");
  expect(f.texts).toEqual(["a".repeat(3400)]);
  expect(readdirSync(dir)).toEqual([]);
  expect(f.ai.analyzeStateless).not.toHaveBeenCalled();
  expect(f.speech).not.toHaveBeenCalled();
});

it("offers an explicit audio step, never downloads audio automatically", async () => {
  const f = fixture();
  f.get.mockResolvedValue("");
  const trace = new CommandTrace("ytsummary");
  await new CommandPerf().track("ytsummary", async () => f.yt.run(f.ctx, [url], ""), undefined, trace);
  expect(trace.result()).toMatchObject({ outcome: "failed", code: "empty" });
  expect(f.get).toHaveBeenCalledWith(canonical, undefined);
  expect(f.reply.mock.calls[0]?.[0]).toContain(".ytsummary audio");
  expect(f.speech).not.toHaveBeenCalled();
  await f.yt.run(f.ctx, ["audio", url], "");
  expect(f.speech).toHaveBeenCalledOnce();
  expect(f.ai.analyzeStateless).toHaveBeenCalledWith("summary", "teks suara");
});

it("rejects excessive summary text, multiple links and private destinations", async () => {
  const f = fixture();
  f.get.mockResolvedValue("a".repeat(24001));
  for (const args of [[url, url], ["http://127.0.0.1/"], [url]]) await f.yt.run(f.ctx, args, "");
  expect(f.get).toHaveBeenCalledOnce();
  expect(f.ai.analyzeStateless).not.toHaveBeenCalled();
});

it("transcribes quoted audio without Gemini and suppresses link previews", async () => {
  const f = fixture();
  const cmd = createTranscribeCommand(f.service, f.speech);
  await cmd.run(f.ctx, [], "");
  expect(f.speech).toHaveBeenCalledWith(f.filePath, expect.stringMatching(/\.ogg$/), "id");
  expect(f.cleanup).toHaveBeenCalledOnce();
  expect(f.reply).toHaveBeenCalledWith("Transkrip\nteks suara", { linkPreview: false });
  expect(f.ai.analyzeStateless).not.toHaveBeenCalled();
});

it("rejects oversized or long input and unsupported languages before download", async () => {
  const f = fixture("video");
  const cmd = createTranscribeCommand(f.service, f.speech);
  await cmd.run(f.ctx, [], "--bad");
  f.media.seconds = 301;
  await cmd.run(f.ctx, [], "en");
  f.media.seconds = 1;
  f.media.fileLengthBytes = 36 * 1024 * 1024;
  await cmd.run(f.ctx, [], "auto");
  expect(f.downloadMedia).not.toHaveBeenCalled();
});

it("re-encodes a photo without EXIF and only sends the resized JPEG", async () => {
  const f = fixture("image");
  await sharp({ create: { width: 1600, height: 800, channels: 3, background: "blue" } })
    .jpeg().withMetadata().toFile(f.filePath);
  await createImgPromptCommand(f.service, f.ai).run(f.ctx, [], "");
  const sent = Buffer.from(f.ai.analyzeStateless.mock.calls[0]![1], "base64");
  const info = await sharp(sent).metadata();
  expect(info.width).toBe(1280);
  expect(info.exif).toBeUndefined();
  expect(f.cleanup).toHaveBeenCalledOnce();
});

it("keeps Gemini calls stateless with a bounded output budget", async () => {
  const db = new BotDatabase(":memory:");
  try {
    const create = vi.fn(async () => ({ output_text: "result" }));
    const ai = new AiService(parseEnv({ OWNER_NUMBERS: "6281234567890" }), db, pino({level:"silent"}),
      undefined, { interactions: { create } });
    await ai.analyzeStateless("summary", "content");
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      store: false, model: "gemini-3.5-flash-lite", input: "content", generation_config: expect.objectContaining({ max_output_tokens: 1500 }),
    }), expect.anything());
    expect(JSON.stringify(create.mock.calls)).not.toContain("previous_interaction_id");
  } finally { db.close(); }
});

it("redacts quota errors and does not pass a URL to the model", async () => {
  const f = fixture();
  f.ai.analyzeStateless.mockRejectedValueOnce(new Error("429 private-token"));
  await f.yt.run(f.ctx, [url], "");
  expect(f.ai.analyzeStateless).toHaveBeenCalledWith("summary", "teks subtitle");
  expect(f.reply.mock.calls[0]?.[0]).toContain("Kuota");
  expect(f.reply.mock.calls[0]?.[0]).not.toContain("private-token");
});

it("does not send an invalid image or download when Gemini is disabled", async () => {
  const f = fixture("image");
  const cmd = createImgPromptCommand(f.service, f.ai);
  await cmd.run(f.ctx, [], "");
  expect(f.cleanup).toHaveBeenCalledOnce();
  f.ai.isConfigured = false;
  await cmd.run(f.ctx, [], "");
  expect(f.downloadMedia).toHaveBeenCalledOnce();
  expect(f.ai.analyzeStateless).not.toHaveBeenCalled();
});

it("keeps subtitle commands available without Groq and refuses audio before downloading", async () => {
  const f = fixture();
  const yt = createYtSummaryCommand(f.service, f.ai, undefined, ".", f.get);
  await createTranscribeCommand(f.service, undefined).run(f.ctx, [], "");
  await yt.run(f.ctx, ["audio", url], "");
  expect(f.get).not.toHaveBeenCalled();
  expect(f.downloadMedia).not.toHaveBeenCalled();
  expect(f.reply.mock.calls.every(([text]) => text.includes("GROQ_API_KEY"))).toBe(true);
  await yt.run(f.ctx, [url], "");
  expect(f.ai.analyzeStateless).toHaveBeenCalledWith("summary", "teks subtitle");
});

it("shares the Groq queue between video and YouTube audio without using Gemini for transcript", async () => {
  const f = fixture("video");
  const queue = vi.spyOn(f.service, "queueLocalMedia");
  f.ai.isConfigured = false;
  f.speech.mockResolvedValueOnce("a".repeat(3201));
  await f.yt.run(f.ctx, ["transcript", "audio", url], "");
  expect(f.texts).toEqual(["a".repeat(3201)]);
  expect(f.speech).toHaveBeenCalledWith(expect.stringMatching(/\.audio$/), expect.stringMatching(/\.ogg$/), "auto");
  await createTranscribeCommand(f.service, f.speech).run(f.ctx, ["en"], "en");
  expect(queue.mock.calls.map(c => c[0])).toEqual(["speech", "speech"]);
  expect(f.speech).toHaveBeenLastCalledWith(f.filePath, expect.stringMatching(/\.ogg$/), "en");
  expect(f.ai.analyzeStateless).not.toHaveBeenCalled();
  expect(readdirSync(dir)).toEqual([]);
});

it("does not upload private audio when the Groq notice fails", async () => {
  const f = fixture();
  f.reply.mockRejectedValueOnce(new Error("offline"));
  await createTranscribeCommand(f.service, f.speech).run(f.ctx, [], "");
  expect(f.cleanup).toHaveBeenCalledOnce();
  expect(f.speech).not.toHaveBeenCalled();
});
