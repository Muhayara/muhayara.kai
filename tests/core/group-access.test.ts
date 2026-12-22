import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import type { WASocket } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { draftKey } from "../../src/core/draft-key.js";
import { IntakeFilter } from "../../src/core/intake.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { Sender } from "../../src/core/sender.js";
import type { BotContext } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { YoutubeMetadataQueue } from "../../src/services/downloader/youtube-metadata-queue.js";
import { groupAccess } from "../../src/services/group-access.js";
import { reserveRequest } from "../../src/services/health/quota.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";
import { ViewOnceCache } from "../../src/services/media/view-once.js";

const a = "1@g.us", b = "2@g.us";
const allow = (jid: string) => db.addWhitelistedGroup({ jid, name: jid, addedBy: "test" });
let db: BotDatabase;
let registry: CommandRegistry;
let router: CommandRouter;
beforeEach(() => {
  db = new BotDatabase(":memory:");
  allow(a);
  allow(b);
  registry = new CommandRegistry();
  router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store: db });
});
afterEach(() => db.close());

function context(chatId: string) {
  return { chatId, senderId: "user", msgId: "id", isGroup: true, isWhitelisted: true,
    text: ".test", raw: { key: { fromMe: true } }, react: vi.fn(), reply: vi.fn() } as unknown as BotContext;
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it.each(["whitelist", "self"] as const)("drops queued work and rotates drafts on %s revocation even after re-add", async mode => {
  router = new CommandRouter({ prefixes: ["."], accessMode: mode, registry, store: db });
  const queue = new MediaJobQueue(1);
  const hold = gate();
  const busy = queue.add(() => hold.promise);
  const ran: string[] = [];
  const keys: string[] = [];
  registry.register({ name: "test", description: "queue", category: "media", cooldownMs: 0,
    async run(ctx) {
      keys.push(draftKey(ctx));
      await queue.add(async () => { ran.push(ctx.chatId); });
    },
  });
  const first = context(a);
  const work = [router.dispatch(first), router.dispatch(context(b))];
  expect(queue.size).toBe(2);
  if (mode === "self") db.addBlacklistedGroup({ jid: a, name: a, addedBy: "test" });
  else db.removeWhitelistedGroup(a);
  expect(queue.size).toBe(1);
  await router.dispatch(context(a));
  expect(queue.size).toBe(1);
  if (mode === "self") db.removeBlacklistedGroup(a);
  else allow(a);
  hold.release();
  await Promise.all([busy, ...work]);
  expect(ran).toEqual([b]);
  expect(first.reply).not.toHaveBeenCalled();
  expect(first.react).not.toHaveBeenCalled();
  await router.dispatch(context(a));
  expect(keys[2]).not.toEqual(keys[0]);
  expect(ran).toEqual([b, a]);
});

it("blocks a late API submission before reserving quota", async () => {
  const hold = gate();
  const submit = vi.fn();
  registry.register({ name: "test", description: "upload", category: "ai",
    async run() { await hold.promise; reserveRequest("gemini"); submit(); },
  });
  const work = router.dispatch(context(a));
  db.removeWhitelistedGroup(a);
  allow(a);
  hold.release();
  await work;
  expect(submit).not.toHaveBeenCalled();
  expect(router.quota.report()).toContain("Gemini 0/");
});

it("keeps a shared metadata fetch alive for subscribers in other groups", async () => {
  const queue = new YoutubeMetadataQueue(1);
  const hold = gate();
  const info = { title: "test", url: "fixture", options: [], unverified: true } as const;
  const busy = queue.lookup("busy", async () => { await hold.promise; return info; });
  const fetch = vi.fn(async () => info);
  const received: string[] = [];
  registry.register({ name: "test", description: "shared", category: "downloader", cooldownMs: 0,
    async run(ctx) { await queue.lookup("same", fetch); received.push(ctx.chatId); },
  });
  const work = [router.dispatch(context(a)), router.dispatch(context(b))];
  expect(router.jobs.list(draftKey(context(b)))).toHaveLength(1);
  db.removeWhitelistedGroup(a);
  hold.release();
  await Promise.all([busy, ...work]);
  expect(received).toEqual([b]);
  expect(fetch).toHaveBeenCalledOnce();
});

it("rechecks the original grant in the sender queue and isolates sent-message cache", async () => {
  const hold = gate();
  const sendMessage = vi.fn(async (chat: string) => {
    await hold.promise;
    return { key: { id: "same" }, message: { conversation: chat } };
  });
  const ws = Object.assign(new EventEmitter(), { isOpen: true });
  const sender = new Sender(() => ({ ws, sendMessage }) as unknown as WASocket,
    new IntakeFilter({ dmOnly: false }), pino({ level: "silent" }), tmpdir(), chat => db.mediaChatKey(chat));
  const busy = sender.reply(b, "hold");
  const pending = groupAccess.run(db.grants.capture(a), () => sender.reply(a, "stale"));
  db.removeWhitelistedGroup(a);
  allow(a);
  hold.release();
  await busy;
  expect(await pending).toBeUndefined();
  expect(sendMessage).toHaveBeenCalledOnce();
  expect(sender.getCachedSentMessage("same", a)).toBeUndefined();
  expect(sender.getCachedSentMessage("same", b)?.conversation).toBe(b);
});

it("isolates View-Once messages, stubs and resend waiters by peer and grant", async () => {
  const cache = new ViewOnceCache({ chatKey: chat => db.mediaChatKey(chat) });
  const media = (caption: string) => ({ imageMessage: {
    viewOnce: true, mediaKey: Buffer.alloc(32), directPath: "/fixture", caption,
  } });
  cache.markWebRestrictedStub(a, "id");
  expect(cache.wasWebRestrictedStub(b, "id")).toBe(false);
  const pending = cache.waitFor(a, "id");
  cache.remember(b, "id", media("B"));
  expect(cache.get(a, "id")).toBeUndefined();
  expect(cache.wasWebRestrictedStub(a, "id")).toBe(true);
  cache.remember(a, "id", media("A"));
  expect((await pending)?.caption).toBe("A");
  expect(cache.get(b, "id")?.caption).toBe("B");
  db.removeWhitelistedGroup(a);
  allow(a);
  expect(cache.get(a, "id")).toBeUndefined();
  const pn = "10000001@s.whatsapp.net";
  db.upsertJidMapping("123@lid", pn);
  cache.remember("123:4@lid", "id", media("dm"));
  expect(cache.get(pn, "id")?.caption).toBe("dm");
});

it("cancels queued DM jobs and leaves all three groups running", async () => {
  const pn = "11111111@s.whatsapp.net";
  const c = "3@g.us";
  allow(c);
  db.addWhitelistedUser({ pn, addedBy: "fixture" });
  const queue = new MediaJobQueue(1);
  const hold = gate();
  const busy = queue.add(() => hold.promise);
  const ran: string[] = [];
  registry.register({ name: "test", category: "media", description: "fixture", cooldownMs: 0,
    async run(ctx) { await queue.add(async () => { ran.push(ctx.chatId); }); },
  });
  const work = [a,b,c,pn].map(id => router.dispatch({ ...context(id), isGroup: id !== pn, senderId: pn }));
  expect(queue.size).toBe(4);
  db.removeWhitelistedUser(pn);
  db.addWhitelistedUser({ pn, addedBy: "fixture" });
  expect(queue.size).toBe(3);
  hold.release();
  await Promise.all([busy, ...work]);
  expect(ran).toEqual([a,b,c]);
});

it.each([true,false])("preserves independent access for owner or open mode (owner=%s)", owner => {
  const pn = "11111111@s.whatsapp.net";
  const store = new BotDatabase(":memory:", undefined, { whitelist: owner, isOwner: id => owner && id === pn });
  try {
    store.addWhitelistedUser({ pn, addedBy: "fixture" });
    const id = store.createReminder({ userId: pn, chatId: pn, message: "test", triggerAt: 1 }).id;
    store.removeWhitelistedUser(pn);
    expect(store.canSendDm(pn)).toBe(true);
    expect(store.isReminderPending(id)).toBe(true);
  } finally { store.close(); }
});
