import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parseEnv } from "../../src/config/env.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { AiService, AiResetError, type InteractionClientLike } from "../../src/services/ai/ai-service.js";
import { ApiQuota } from "../../src/services/health/quota.js";
import { createLogger } from "../../src/utils/logger.js";

let db: BotDatabase;
const input = { chatId: "a", actorId: "user", actorName: "Test", prompt: "hello" };
const makeAi = (create: InteractionClientLike["interactions"]["create"], store = db) =>
  new AiService(parseEnv({ OWNER_NUMBERS: "12345678" }), store, createLogger("silent"), undefined, { interactions: { create } });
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

it.each(["1@g.us", "Grup A"])("forgets only the revoked grant on removal via %s, even after restart", async target => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wa-ai-revoke-"));
  const file = path.join(tmp, "test.db");
  const wait = barrier();
  const create = vi.fn<InteractionClientLike["interactions"]["create"]>(async req => {
    if (req.input === "late") await wait.promise;
    return { id: String(req.input), output_text: "answer" };
  });
  const a = "1@g.us", b = "2@g.us", dm = "1234@s.whatsapp.net";
  const grant = { jid: a, name: "Grup A", addedBy: "fixture" };
  let db = new BotDatabase(file);
  try {
    db.addWhitelistedGroup(grant);
    db.addWhitelistedGroup({ ...grant, jid: b, name: "Grup B" });
    const ai = makeAi(create, db);
    for (const chatId of [a, b, dm]) await ai.ask({ ...input, chatId, prompt: "first-" + chatId });
    const old = ai.ask({ ...input, chatId: a, prompt: "late" });
    const pending = ai.ask({ ...input, chatId: a, prompt: "queued" });
    const results = Promise.allSettled([old, pending]);
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(4));
    expect(db.removeWhitelistedGroup(target).removed?.jid).toBe(a);
    expect(db.getAiSession(a)).toBeNull();
    db.addWhitelistedGroup(grant);
    wait.release();
    expect((await results).map(item => item.status)).toEqual(["rejected", "rejected"]);
    expect(create).toHaveBeenCalledTimes(4);
    db.close();
    db = new BotDatabase(file);
    const restarted = makeAi(create, db);
    for (const chatId of [a, b, dm]) {
      await restarted.ask({ ...input, chatId, prompt: "new" });
      expect(create.mock.calls.at(-1)![0].previous_interaction_id).toBe(chatId === a ? undefined : "first-" + chatId);
      expect(db.getAiSession(chatId)?.turnsCount).toBe(chatId === a ? 1 : 2);
    }
  } finally {
    wait.release();
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it("rolls back whitelist removal when the session cannot be deleted", () => {
  const jid = "1@g.us";
  db.addWhitelistedGroup({ jid, name: "test", addedBy: "fixture" });
  const original = db.grants.capture(jid);
  vi.spyOn(db, "clearAiSession").mockImplementationOnce(() => { throw new Error("unavailable"); });
  expect(() => db.removeWhitelistedGroup(jid)).toThrow("unavailable");
  expect(db.isGroupWhitelisted(jid)).toBe(true);
  expect(original.signal.aborted).toBe(false);
});

it("revokes DM sessions and reminders by PN and LID through re-add and restart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "dm-revoke-"));
  const file = path.join(tmp, "test.db");
  let store = new BotDatabase(file);
  const pn = "11111111@s.whatsapp.net", lid = "22222222@lid";
  const user = { pn, lid, addedBy: "fixture" };
  const wait = barrier();
  try {
    store.addWhitelistedUser(user);
    const ai = makeAi(async req => {
      if (req.input === "late") await wait.promise;
      return { id: "fixture", output_text: "answer" };
    }, store);
    const chats = [pn, lid, "1@g.us", "2@g.us", "3@g.us", "33333333@s.whatsapp.net"];
    for (const chatId of chats) {
      await ai.ask({ ...input, chatId });
      store.createReminder({ chatId, userId: pn, message: "fixture", triggerAt: 1 });
    }
    const outstanding = store.createReminder({ chatId: lid, userId: pn, message: "sent", triggerAt: 1 });
    store.updateReminderStatus(outstanding.id, "unconfirmed");
    const late = ai.ask({ ...input, chatId: lid, prompt: "late" });
    const pending = Promise.allSettled([late]);
    await new Promise(resolve => setImmediate(resolve));
    expect(store.removeWhitelistedUser(pn)).toBe(true);
    expect(store.canSendDm(lid)).toBe(false);
    store.addWhitelistedUser(user);
    wait.release();
    expect((await pending)[0]?.status).toBe("rejected");
    store.close();
    store = new BotDatabase(file);
    expect(store.listDuePendingReminders(2, 20).map(r => r.chatId)).toEqual(chats.slice(2));
    expect(store.settleReminder(outstanding.id, "done")).toBe(true);
    expect(chats.map(id => Boolean(store.getAiSession(id)))).toEqual([false,false,true,true,true,true]);
  } finally {
    wait.release();
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
