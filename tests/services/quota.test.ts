import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { ApiQuota, rateLimited, reserveRequest } from "../../src/services/health/quota.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";

let db: BotDatabase;
const ctx = { chatId: "group", msgId: "message", senderId: "user" };
const limits = { cloudconvert: 1, gemini: 2, groq: 1, iloveapi: 1 };
beforeEach(() => { db = new BotDatabase(":memory:"); });
afterEach(() => { vi.useRealTimers(); db.close(); });

it("shares a final slot across chats even when a provider hangs or fails", async () => {
  const quota = new ApiQuota(db, limits);
  const queue = new MediaJobQueue(2);
  const request = vi.fn(async () => { throw Error("timeout"); });
  const jobs = ["A", "B", "C"].map(chatId => quota.run({ ...ctx, chatId }, () =>
    queue.add(async () => { reserveRequest("cloudconvert"); await request(); })));
  await Promise.allSettled(jobs);
  expect(request).toHaveBeenCalledOnce();
  expect(quota.report()).toContain("CloudConvert 1/1");
  expect(quota.check("compress", [], true)).toContain("Batas harian");
  expect(quota.check("compresspdf", [], true)).toBeUndefined();
});

it("isolates services and chats, shares checks with YouTube audio and persists across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-"));
  const path = join(dir, "temp.db");
  try {
    const first = new BotDatabase(path);
    try {
      await new ApiQuota(first).run(ctx, async () => {
        reserveRequest("groq");
        reserveRequest("gemini");
      });
    } finally { first.close(); }
    const second = new BotDatabase(path);
    try {
      const quota = new ApiQuota(second);
      expect(quota.check("transcribe", [], true, ctx)).toContain("sudah diproses");
      await expect(quota.run(ctx, async () => reserveRequest("groq"))).rejects.toThrow("sudah diproses");
      await quota.run({ ...ctx, chatId: "other" }, async () => reserveRequest("groq"));
      expect(quota.report()).toContain("Groq 2/∞");
      const limited = new ApiQuota(second, limits);
      expect(limited.check("ytsummary", ["transcript", "audio", "url"], false)).toContain("Groq");
      expect(limited.check("ytsummary", ["transcript", "url"], false)).toBeUndefined();
      expect(limited.check("ai", ["reset"], false)).toBeUndefined();
    } finally { second.close(); }
  } finally { rmSync(dir, { force: true, recursive: true }); }
});

it("resets counters at midnight WIB while preserving outstanding retry-after and deduplication", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-01T16:59:55Z"));
  const quota = new ApiQuota(db);
  await quota.run(ctx, async () => {
    reserveRequest("iloveapi");
    rateLimited("iloveapi", new Date(Date.now() + 30_000).toUTCString());
  });
  expect(quota.report()).toContain("iLoveAPI 1/∞ • 1 • 30 dtk");
  vi.advanceTimersByTime(6000);
  expect(quota.report()).toContain("iLoveAPI 0/∞ • 0 • 24 dtk");
  expect(quota.check("pdf", ["api"], true)).toContain("24 detik");
  await expect(quota.run({ ...ctx, chatId: "B" }, async () => reserveRequest("iloveapi"))).rejects.toThrow("dibatasi");
  vi.advanceTimersByTime(25_000);
  await expect(quota.run(ctx, async () => reserveRequest("iloveapi"))).rejects.toThrow("sudah diproses");
  vi.advanceTimersByTime(86400_000);
  await quota.run(ctx, async () => reserveRequest("iloveapi"));
});

it("defaults to monitoring and validates daily limits", () => {
  const raw = { OWNER_NUMBERS: "12345678" };
  expect(parseEnv(raw).dailyLimits?.groq).toBe(0);
  expect(parseEnv({ ...raw, GROQ_DAILY_LIMIT: "3" }).dailyLimits?.groq).toBe(3);
  for (const bad of ["-1","0.1","x"]) expect(() => parseEnv({ ...raw, GEMINI_DAILY_LIMIT: bad })).toThrow();
});
