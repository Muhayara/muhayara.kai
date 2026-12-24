import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createViewOnceCommand } from "../../src/commands/media/rvo.js";
import { DeliveryError } from "../../src/core/delivery.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import type { BotContext } from "../../src/core/types.js";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { BotDatabase } from "../../src/services/db/store.js";

let store: BotDatabase;
let audit: AuditService;
let router: CommandRouter;
let dir: string;
const privateText = "https://example.invalid/private?token=private-fixture";
const fail = async (): Promise<never> => { throw new Error(privateText); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rvo-audit-"));
  store = new BotDatabase(":memory:");
  audit = new AuditService({ store });
  const registry = new CommandRegistry();
  registry.register(createViewOnceCommand({ audit, requestViewOnceResend: fail }));
  router = new CommandRouter({ registry, store, audit, prefixes: ["."], accessMode: "whitelist" });
});

afterEach(() => {
  try { store.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
});

function fixture(group = 1) {
  const chatId = group + "@g.us";
  store.addWhitelistedGroup({ jid: chatId, name: "test", addedBy: "fixture" });
  const filePath = join(dir, String(group));
  writeFileSync(filePath, "test");
  const cleanup = vi.fn(() => rmSync(filePath, { force: true }));
  const reply = vi.fn(async (_text: string) => "notice");
  const sendMedia = vi.fn(async () => "confirmed");
  const ctx = {
    chatId, isGroup: true, isWhitelisted: true, senderId: "user" + group, msgId: "same-id",
    raw: { key: {} }, text: ".rvo", react: async () => {}, reply, sendMedia,
    viewOnceMedia: { kind: "image", hasDownloadKeys: true, caption: privateText, rawMediaMessage: {} },
    downloadMedia: async () => ({ filePath, cleanup }),
  };
  return { ctx, cleanup, filePath, reply, sendMedia };
}

const dispatch = (ctx: object) => router.dispatch(ctx as BotContext);

function check(outcome: string, success = false) {
  const status = success ? "ok" : "failed";
  const { rows } = audit.query();
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toContain("private-fixture");
  const event = rows.find(r => r.action === "VIEW_ONCE")!;
  const summary = rows.find(r => r.action === "COMMAND")!;
  expect(event.status).toBe(status);
  expect(summary.status).toBe(status);
  expect(JSON.parse(event.detailJson)).toMatchObject({ outcome });
  expect(JSON.parse(summary.detailJson).auditId).toBe(event.id);
  expect(store.getCommandStats().find(s => s.command === "rvo")?.count ?? 0).toBe(success ? 1 : 0);
}

it.each(["missing_input", "unavailable", "module_unavailable", "availability_failed",
  "invalid_destination", "download_failed", "empty_file"] as const)("audits %s before sending", async outcome => {
  const { ctx, reply, filePath, sendMedia, cleanup } = fixture();
  const restricted = { ...ctx.viewOnceMedia, hasDownloadKeys: false };
  const cases = {
    missing_input: { viewOnceMedia: null },
    unavailable: { viewOnceMedia: restricted },
    module_unavailable: { downloadMedia: undefined },
    availability_failed: { quoted: { stanzaId: "fixture", viewOnceMedia: restricted } },
    invalid_destination: { text: ".rvo dm", senderId: ctx.chatId },
    download_failed: { downloadMedia: fail },
    empty_file: {},
  };
  if (outcome === "empty_file") writeFileSync(filePath, "");
  await dispatch({ ...ctx, ...cases[outcome] });
  expect(reply).toHaveBeenCalledOnce();
  expect(JSON.stringify(reply.mock.calls)).not.toMatch(/private-fixture|mediaKey|fanout/);
  expect(sendMedia).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledTimes(outcome === "empty_file" ? 1 : 0);
  check(outcome);
});

it.each(["send_failed", "unconfirmed", "rejected"] as const)("sanitizes %s and cleans once", async outcome => {
  const { ctx, reply, cleanup } = fixture();
  const sendMedia = async () => {
    if (outcome === "rejected") throw new DeliveryError("rejected");
    if (outcome === "unconfirmed") return undefined;
    return fail();
  };
  await dispatch({ ...ctx, sendMedia });
  expect(reply).toHaveBeenCalledOnce();
  expect(JSON.stringify(reply.mock.calls)).not.toContain("private-fixture");
  expect(cleanup).toHaveBeenCalledOnce();
  check(outcome);
});

it("keeps the initial failure when the error notification also fails", async () => {
  await dispatch({ ...fixture().ctx, downloadMedia: fail, reply: fail });
  check("download_failed");
});

it("does not turn a cleanup error into another send after confirmation", async () => {
  const { ctx, filePath, sendMedia } = fixture();
  await dispatch({ ...ctx, downloadMedia: async () => ({
    filePath, cleanup() { throw new Error(privateText); },
  }) });
  expect(sendMedia).toHaveBeenCalledOnce();
  check("confirmed", true);
  expect(JSON.parse(audit.query({ actions: ["VIEW_ONCE"] }).rows[0]!.detailJson).cleanupFailed).toBe(true);
});

it("keeps three simultaneous groups isolated and counts only confirmed results", async () => {
  const [a, b, c] = [fixture(1), fixture(2), fixture(3)] as const;
  await Promise.all([
    dispatch(a.ctx),
    dispatch({ ...b.ctx, text: ".vo", downloadMedia: fail }),
    dispatch({ ...c.ctx, text: ".buka", sendMedia: async () => undefined }),
  ]);
  expect(store.getCommandStats()).toMatchObject([{ command: "rvo", count: 1 }]);
  const { rows } = audit.query();
  expect(rows).toHaveLength(6);
  for (const row of rows.filter(r => r.action === "COMMAND")) {
    const event = rows.find(e => e.id === JSON.parse(row.detailJson).auditId);
    expect(event).toMatchObject({ actorId: row.actorId, action: "VIEW_ONCE", status: row.status });
  }
  expect(router.perf.report(".", "rvo")).toContain("• 3 • 2");
});

it("stops silently if group access is revoked during transfer", async () => {
  const { ctx, reply, sendMedia, cleanup, filePath } = fixture();
  await dispatch({
    ...ctx,
    downloadMedia: async () => {
      store.removeWhitelistedGroup(ctx.chatId);
      return { filePath, cleanup };
    },
  });
  expect(reply).not.toHaveBeenCalled();
  expect(sendMedia).not.toHaveBeenCalled();
  expect(cleanup).toHaveBeenCalledOnce();
  expect(store.getCommandStats()).toHaveLength(0);
  const rows = audit.query({ actions: ["VIEW_ONCE"] }).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]!.status).toBe("failed");
  expect(JSON.parse(rows[0]!.detailJson)).toMatchObject({ outcome: "revoked" });
});

it("attempts PDO recovery when quoted View-Once message is completely stripped but marked as restricted stub", async () => {
  const localRegistry = new CommandRegistry();
  const requestResend = vi.fn(async () => null);
  localRegistry.register(
    createViewOnceCommand({
      audit,
      waBrowserProfile: "android",
      wasWebRestrictedStub: (_chat, id) => id === "STRIPPED_STUB_1",
      requestViewOnceResend: requestResend,
    }),
  );
  const localRouter = new CommandRouter({
    registry: localRegistry,
    store,
    audit,
    prefixes: ["."],
    accessMode: "whitelist",
  });

  const { ctx, reply, sendMedia } = fixture();
  await localRouter.dispatch({
    ...ctx,
    viewOnceMedia: null,
    quoted: {
      stanzaId: "STRIPPED_STUB_1",
      senderId: "628777000111@s.whatsapp.net",
      text: "",
      rawMessage: {},
      viewOnceMedia: null,
    },
  } as unknown as BotContext);

  expect(requestResend).toHaveBeenCalledOnce();
  expect(sendMedia).not.toHaveBeenCalled();
  expect(reply).toHaveBeenCalledOnce();
  const detail = JSON.parse(audit.query({ actions: ["VIEW_ONCE"] }).rows[0]!.detailJson);
  expect(detail).toMatchObject({
    outcome: "unavailable",
    profile: "android",
    webRestricted: true,
  });
});

it("cancels ViewOnceCache.waitFor immediately when AbortSignal fires", async () => {
  const { ViewOnceCache } = await import("../../src/services/media/view-once.js");
  const cache = new ViewOnceCache();
  const controller = new AbortController();
  const pending = cache.waitFor("1@g.us", "ABORT_VO_1", 10_500, controller.signal);
  controller.abort();
  const result = await pending;
  expect(result).toBeNull();
});
