import { ApiQuota } from "../../src/services/health/quota.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { groqSpeech } from "../../src/services/ai/transcribe.js";

vi.mock("node:dns/promises", () => ({
  default: { lookup: async () => [{ address: "8.8.8.8", family: 4 }] },
}));

const root = mkdtempSync(join(tmpdir(), "wa-groq-"));
const file = (name: string) => join(root, name);
const input = file("private.mp4");
const output = file("temp.ogg");
const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args]);
beforeAll(() => {
  ffmpeg("-f", "lavfi", "-i", "color=blue:s=160x90:d=1", "-f", "lavfi", "-i", "sine=d=1",
    "-metadata", "title=private-title", "-metadata:s:a", "title=private-audio",
    "-c:v", "libx264", "-threads", "1", "-c:a", "aac", input);
  ffmpeg("-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=1", file("silent.wav"));
  ffmpeg("-f", "lavfi", "-i", "sine=r=16000:d=301", file("long.wav"));
  writeFileSync(file("invalid"), "#EXTM3U\nhttps://example.invalid/media.mp3");
});
afterEach(() => { vi.unstubAllGlobals(); rmSync(output, { force: true }); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

it.each(["id", "en", "auto"] as const)("sends only anonymous audio to Groq in %s mode", async lang => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ text: "  tes suara  " }));
  vi.stubGlobal("fetch", fetcher);
  await expect(groqSpeech("test-key")!(input, output, lang)).resolves.toBe("tes suara");
  expect(fetcher).toHaveBeenCalledOnce();
  const [url, options] = fetcher.mock.calls[0]!;
  expect(url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
  expect(options).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: "Bearer test-key" } });
  const data = options?.body as FormData;
  expect(data.get("language")).toBe(lang === "auto" ? null : lang);
  expect(data.get("model")).toBe("whisper-large-v3-turbo");
  const audio = data.get("file") as File;
  expect(audio.name).toBe("audio.ogg");
  expect(audio.type).toBe("audio/ogg");
  expect(Buffer.from(await audio.arrayBuffer()).includes("private")).toBe(false);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-of", "json", output], { encoding: "utf8" }));
  expect(probe.streams).toMatchObject([{ codec_type: "audio", codec_name: "opus", channels: 1 }]);
});

it("rejects silent, invalid or overlong media before upload and requires a key", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  expect(groqSpeech(" ")).toBeUndefined();
  const speech = groqSpeech("test")!;
  await expect(speech(file("silent.wav"), file("silent.ogg"), "id")).rejects.toThrow("Tidak ada suara");
  await expect(speech(file("long.wav"), file("long.ogg"), "id")).rejects.toThrow("5 menit");
  await expect(speech(file("invalid"), output, "id")).rejects.toThrow("tidak dapat dibaca");
  expect(fetcher).not.toHaveBeenCalled();
});

it("respects retry-after for subsequent requests without repeating uploads", async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response("private", { status: 429, headers: { "retry-after": "30" } }));
  vi.stubGlobal("fetch", fetcher);
  const speech = groqSpeech("test")!;
  const db = new BotDatabase(":memory:");
  try {
    const ctx = { chatId: "group", senderId: "author", msgId: "job" };
    const quota = new ApiQuota(db);
    await expect(quota.run(ctx, () => speech(input, output, "id"))).rejects.toThrow("30 detik");
    expect(quota.report()).toContain("Groq 1/∞ • 1");
  } finally { db.close(); }
  expect(() => speech.checkAvailability?.()).toThrow("Kuota");
  await expect(speech(input, output, "auto")).rejects.toThrow("Kuota");
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each([401, 403, 413, 500])("does not expose raw errors or retry HTTP %i", async status => {
  const fetcher = vi.fn().mockResolvedValue(new Response("private", { status }));
  vi.stubGlobal("fetch", fetcher);
  await expect(groqSpeech("test")!(input, output, "id")).rejects.toThrow(/^(?!.*private).*Groq/);
  expect(fetcher).toHaveBeenCalledOnce();
});

it("rejects malformed, empty and timed-out responses", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ text: " " }))
    .mockResolvedValueOnce(Response.json({ text: 42 })).mockRejectedValueOnce(new Error("sensitive"));
  vi.stubGlobal("fetch", fetcher);
  const speech = groqSpeech("test")!;
  await expect(speech(input, file("empty.ogg"), "en")).rejects.toThrow("Tidak ada suara");
  await expect(speech(input, file("bad.ogg"), "en")).rejects.toThrow("tidak valid");
  await expect(speech(input, output, "en")).rejects.toThrow("tidak merespons");
});
