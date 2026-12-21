import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { AiService, AiResetError, type InteractionClientLike } from "../../src/services/ai/ai-service.js";
import { ApiQuota } from "../../src/services/health/quota.js";
import { createLogger } from "../../src/utils/logger.js";

let db: BotDatabase;
const input = { chatId: "a", actorId: "user", actorName: "Test", prompt: "hello" };
const makeAi = (create: InteractionClientLike["interactions"]["create"]) =>
  new AiService(parseEnv({ OWNER_NUMBERS: "12345678" }), db, createLogger("silent"), undefined, { interactions: { create } });
function barrier() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { release, promise };
}
beforeEach(() => { db = new BotDatabase(":memory:"); });
afterEach(() => { db.close(); });

it("discards an old answer and queued photo after reset without clearing another group's session", async () => {
  const wait = barrier();
  const create = vi.fn<InteractionClientLike["interactions"]["create"]>(async req => {
    if (req.input === "old") await wait.promise;
    return { id: String(req.input), output_text: "ok" };
  });
  const ai = makeAi(create);
  await ai.ask(input);
  const old = ai.ask({ ...input, prompt: "old" });
  const downloadImage = vi.fn(async () => ({ filePath: "unused", cleanup() {} }));
  const queued = ai.ask({ ...input, downloadImage });
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  await ai.ask({ ...input, chatId: "b" });
  expect(ai.resetSession("a")).toBe(true);
  const fresh = ai.ask({ ...input, prompt: "fresh" });
  const results = Promise.allSettled([old, queued, fresh]);
  wait.release();
  const [a, b, c] = await results;
  for (const result of [a,b]) expect(result).toMatchObject({ status: "rejected", reason: expect.any(AiResetError) });
  expect(c.status).toBe("fulfilled");
  expect(downloadImage).not.toHaveBeenCalled();
  expect(create.mock.calls.at(-1)![0].previous_interaction_id).toBeUndefined();
  expect(db.getAiSession("a")?.turnsCount).toBe(1);
  expect(db.getAiSession("b")?.turnsCount).toBe(1);
  expect(ai.getQueueStats()).toMatchObject({ queued: 0, running: 0 });
});

it("enforces chat and global capacity before downloading images, including stateless calls", async () => {
  const wait = barrier();
  let running = 0, peak = 0;
  const ai = makeAi(async () => {
    peak = Math.max(peak, ++running);
    await wait.promise;
    running--;
    return { output_text: "ok" };
  });
  const downloadImage = vi.fn(async () => ({ filePath: "unused", cleanup() {} }));
  const jobs = Array.from({ length: 3 }, () => ai.ask(input));
  try {
    await expect(ai.ask({ ...input, downloadImage })).rejects.toThrow("Antrean penuh");
    for (const chatId of ["B","C","D","E","F"]) jobs.push(ai.ask({ ...input, chatId }));
    await expect(ai.ask({ ...input, chatId: "G", downloadImage })).rejects.toThrow("Antrean penuh");
    await expect(ai.analyzeStateless("summary", "x")).rejects.toThrow("Antrean penuh");
    expect(downloadImage).not.toHaveBeenCalled();
    expect(ai.getQueueStats()).toMatchObject({ running: 2, queued: 6 });
  } finally {
    wait.release();
    await Promise.all(jobs);
  }
  expect(peak).toBe(2);
});

it("cleans up a download interrupted by reset without invoking Gemini", async () => {
  const wait = barrier();
  const create = vi.fn(async () => ({ output_text: "late" }));
  const ai = makeAi(create);
  const cleanup = vi.fn();
  const job = ai.ask({ ...input, downloadImage: async () => { await wait.promise; return { filePath: "discard", cleanup }; } });
  expect(ai.resetSession("a")).toBe(true);
  wait.release();
  await expect(job).rejects.toBeInstanceOf(AiResetError);
  expect(cleanup).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(db.getAiSession("a")).toBeNull();
});

it("marks Gemini 429 once, blocking new calls during cooldown", async () => {
  const quota = new ApiQuota(db);
  const create = vi.fn(async () => { throw Object.assign(new Error("quota"), { status: 429 }); });
  const ai = makeAi(create);
  await expect(quota.run({ chatId: "a", msgId: "m", senderId: "u" }, () => ai.ask(input))).rejects.toThrow("429");
  expect(quota.report()).toMatch(/Gemini 1\/∞ • 1 • \d+ dtk/);
  expect(quota.check("ai", ["reset"], false)).toBeUndefined();
  expect(quota.check("tr", ["en"], false)).toContain("dibatasi");
  expect(create).toHaveBeenCalledOnce();
});
