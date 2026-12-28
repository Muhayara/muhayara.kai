import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { AdaptiveResourceGuard } from "../../src/services/health/resource-guard.js";
import { MediaCapacity } from "../../src/services/media-capacity.js";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { LocalMedia } from "../../src/commands/media/local-job.js";
import { createCompressPdfCommand } from "../../src/commands/tools/compresspdf.js";
import { createMergePdfCommand } from "../../src/commands/tools/mergepdf.js";
import { createPdfCommand } from "../../src/commands/tools/pdf.js";
import { PdfBatches } from "../../src/commands/tools/pdf-batch.js";
import type { BotContext, Command, OutboundMediaPayload } from "../../src/core/types.js";
import { activeTempPaths, withTempFiles } from "../../src/services/active-temp.js";
import { GroupGrants, groupAccess } from "../../src/services/group-access.js";
import { CommandJobs, JobCancelledError } from "../../src/services/command-jobs.js";
import { cleanStaleTempFiles } from "../../src/services/health/health-service.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";
import { PDF_BYTES, processPdf } from "../../src/services/media/pdf.js";
import type { PdfApi } from "../../src/services/media/ilovepdf.js";
import { LocalMediaError } from "../../src/services/media/local-media.js";

const python = existsSync(".venv/bin/python") ? ".venv/bin/python" : "python3";
const root = mkdtempSync(join(tmpdir(), "wa-pdf-"));
const path = (name: string) => join(root, name);
beforeAll(() => { execFileSync(python, ["-I", "tests/fixtures/pdf.py", root]); });
afterEach(() => {
  vi.useRealTimers();
  expect(readdirSync(root).filter(name => /^(local_|received-)/.test(name))).toEqual([]);
  expect([...activeTempPaths()].filter(name => name.startsWith(root))).toEqual([]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function inspect(file: string) {
  const json = execFileSync(python, ["-I", "-c", `
import json, pikepdf, sys
with pikepdf.open(sys.argv[1]) as doc:
    print(json.dumps([[int(page.mediabox[2]),int(page.mediabox[3]),page.Contents.read_bytes().decode()] for page in doc.pages]))
`, file], { encoding: "utf8" });
  return JSON.parse(json) as [number, number, string][];
}

function fixture(downloadDir = root, api?: PdfApi) {
  const queue = new MediaJobQueue(1);
  const lanes: string[] = [];
  const service: LocalMedia = {
    defaultPackMeta: { publisher: "test", packName: "test" },
    queueLocalMedia: (lane, task, onWait) => {
      lanes.push(lane);
      if (!api) expect(lane).toBe("heavy");
      return queue.add(() => task(root), onWait);
    },
  };
  const batches = new PdfBatches(service, ".", api);
  const pdf = createPdfCommand(batches);
  const merge = createMergePdfCommand(batches);
  const compress = createCompressPdfCommand(service, ".", api);
  const output = path("sent.pdf");
  const sent = vi.fn(async (media: OutboundMediaPayload, options: unknown): Promise<string | undefined> => {
    expect(options).toEqual({ requireAck: true });
    expect(media).toMatchObject({ kind: "document", mimetype: "application/pdf" });
    expect(activeTempPaths().has(media.filePath)).toBe(true);
    copyFileSync(media.filePath, output);
    return "ack";
  });
  const replies: string[] = [];
  const download = vi.fn((name: string) => {
    const filePath = join(downloadDir, "received-" + download.mock.calls.length);
    copyFileSync(path(name), filePath);
    return { filePath, cleanup: () => rmSync(filePath, { force: true }) };
  });
  const run = (cmd: Command, args = "", name = "", group = "a", senderId = "alice", size = 50) => {
    const image = /png|jpg/.test(name);
    const media = { kind: image ? "image" : "document", fileName: name,
      mimetype: image ? "image/png" : "application/pdf", fileLengthBytes: size };
    const ctx = {
      chatId: group + "@g.us", isGroup: true, senderId, quoted: name ? { media } : null,
      downloadMedia: async () => download(name),
      reply: async (text: string) => { replies.push(text); return "text"; }, sendMedia: sent,
    } as unknown as BotContext;
    return withTempFiles(() => cmd.run(ctx, args ? [args] : [], args));
  };
  return { pdf, merge, compress, sent, output, run, replies, queue, download, lanes };
}

it("Bot 2 binds queued PDF consent before preflight and blocks heavy inputs without blocking controls", async () => {
  const api = vi.fn<PdfApi>(async () => 1);
  const f = fixture(root, api);
  const registry = new CommandRegistry();
  registry.register(f.pdf);
  registry.register(f.merge);
  const store = new BotDatabase(":memory:");
  const guard = new AdaptiveResourceGuard();
  const mediaCapacity = new MediaCapacity(undefined, 6, undefined, guard);
  const observe = (host: number) => guard.observe({host, service: 0, cpu: 0, lag: 0});
  let resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  const preflight = vi.fn(async (_name:string, args:string[], ctx:BotContext) => {
    if (ctx.chatId === "2@g.us" && args[0] === "selesai") await pause;
    return undefined;
  });
  const router = new CommandRouter({ registry, store, accessMode:"whitelist", prefixes:["."], mediaCapacity, preflight });
  const send = (chatId:string, text:string, name?:string) => router.dispatch({
    chatId, text, isOwner:true, isGroup:true, senderId:"owner", msgId:crypto.randomUUID(), raw:{key:{}},
    quoted: name ? {media:{kind:name.endsWith("png") ? "image" : "document", fileName:name, mimetype:"application/pdf"}} : null,
    downloadMedia: async () => f.download(name!), react: async () => {},
    reply: async (msg:string) => { f.replies.push(msg); return "ok"; }, sendMedia:f.sent,
  } as unknown as BotContext);
  const a="1@g.us", b="2@g.us", c="3@g.us";
  for (const jid of [a,b,c]) store.addWhitelistedGroup({ jid, name:"fixture", addedBy:"owner" });
  const waiting: Promise<void>[] = [];
  try {
    await send(a, ".pdf tambah", "portrait.png");
    await send(b, ".mergepdf", "first.pdf");
    await send(b, ".mergepdf tambah", "second.pdf");
    waiting.push(send(b, ".mergepdf selesai api"));
    await send(b, ".mergepdf tambah", "first.pdf");
    resume();
    await waiting[0];
    expect(api).not.toHaveBeenCalled();
    observe(75);
    waiting.push(send(a, ".pdf selesai api"));
    await vi.waitFor(() => expect(mediaCapacity.snapshot().waiting).toBe(1));
    await send(c, ".pdf mulai");
    await send(a, ".pdf status");
    expect(f.replies.at(-1)).toContain("portrait.png");
    await send(a, ".pdf batal");
    expect(mediaCapacity.snapshot().waiting).toBe(0);
    waiting.push(send(a, ".pdf tambah", "portrait.png"));
    await vi.waitFor(() => expect(mediaCapacity.snapshot().waiting).toBe(1));
    expect(f.download).toHaveBeenCalledTimes(4);
    observe(90);
    preflight.mockClear();
    for (const text of [".mergepdf", ".mergepdf tambah", ".mergepdf mulai", ".pdf mulai", ".pdf tambah"]) {
      await send(c, text, text.startsWith(".pdf") ? "portrait.png" : "first.pdf");
      expect(f.replies.at(-1)).toContain("Memori");
    }
    expect(preflight).not.toHaveBeenCalled();
    expect(f.download).toHaveBeenCalledTimes(4);
    for (let i=0;i<6;i++) observe(0);
    await Promise.all(waiting);
    await send(a, ".pdf status");
    expect(f.replies.at(-1)).toContain("1/10");
    expect(api).not.toHaveBeenCalled();
    expect(f.sent).not.toHaveBeenCalled();
    expect(router.jobs.snapshot()).toEqual([]);
  } finally {
    resume();
    for (let i=0;i<9;i++) observe(0);
    await Promise.allSettled(waiting);
    for (const jid of [a,b,c]) store.removeWhitelistedGroup(jid);
    store.close();
  }
});

it("makes a direct PDF and a protected batch, preserving input order and orientation", async () => {
  const f = fixture();
  await f.run(f.pdf, "", "portrait.png");
  expect(inspect(f.output)[0]?.slice(0, 2)).toEqual([595, 842]);
  await f.run(f.pdf, "mulai");
  await f.run(f.pdf, "tambah", "landscape.jpg");
  await f.run(f.pdf, "tambah", "portrait.png");
  expect(activeTempPaths().has(path("received-2"))).toBe(true);
  await f.run(f.pdf, "selesai");
  expect(inspect(f.output).map(page => page.slice(0, 2))).toEqual([[842, 595], [595, 842]]);
  expect(f.sent).toHaveBeenCalledTimes(2);
});

it("keeps chat, sender and mode separate and preserves real PDF text on merge", async () => {
  const f = fixture();
  await f.run(f.merge, "", "second.pdf");
  await f.run(f.merge, "selesai");
  expect(f.replies.at(-1)).toContain("minimal 2 PDF");
  await f.run(f.merge, "status", "", "b");
  expect(f.replies.at(-1)).toContain("Belum ada");
  await f.run(f.merge, "batal", "", "a", "bob");
  expect(f.replies.at(-1)).toContain("Belum ada");
  await f.run(f.pdf, "status");
  expect(f.replies.at(-1)).toContain("Belum ada");
  await f.run(f.merge, "tambah", "first.pdf");
  await f.run(f.merge, "status");
  expect(f.replies.at(-1)).toMatch(/1\. second.pdf.*\n2\. first.pdf/);
  await f.run(f.merge, "selesai");
  const pages = inspect(f.output);
  expect(pages).toHaveLength(2);
  expect(pages[0]?.[2]).toContain("(second) Tj");
  expect(pages[1]?.[2]).toContain("(first) Tj");
});

it("retains the draft on missing ACK, retries it and clears it after confirmation", async () => {
  const f = fixture();
  await f.run(f.pdf, "mulai", "portrait.png");
  f.sent.mockResolvedValueOnce(undefined);
  await f.run(f.pdf, "selesai");
  expect(f.replies.at(-1)).toContain("belum dikonfirmasi");
  expect(existsSync(path("received-1"))).toBe(true);
  await f.run(f.pdf, "selesai");
  await f.run(f.pdf, "status");
  expect(f.replies.at(-1)).toContain("Belum ada");
});

it("rejects oversize content before downloading and does not reset a batch on failure", async () => {
  const f = fixture();
  await f.run(f.merge, "mulai", "wide.pdf");
  await f.run(f.merge, "tambah", "first.pdf", "a", "alice", PDF_BYTES);
  expect(f.replies.at(-1)).toContain("30 MB");
  expect(f.download).toHaveBeenCalledOnce();
  await f.run(f.merge, "tambah", "first.pdf");
  expect(f.replies.at(-1)).toContain("100 halaman");
  await f.run(f.merge, "tambah", "fake.pdf");
  await f.run(f.merge, "mulai");
  expect(f.replies.at(-1)).toContain("masih aktif");
  await f.run(f.merge, "status");
  expect(f.replies.at(-1)).toContain("1/10");
  await f.run(f.merge, "batal");
});

it("expires idle drafts after five minutes", async () => {
  const f = fixture();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await f.run(f.pdf, "tambah", "portrait.png");
  vi.advanceTimersByTime(299999);
  expect(existsSync(path("received-1"))).toBe(true);
  vi.advanceTimersByTime(1);
  await f.run(f.pdf, "status");
  expect(f.replies.at(-1)).toContain("Belum ada");
});

it("serializes draft changes, releases a cancelled wait and keeps the previous input", async () => {
  const f = fixture();
  await f.run(f.pdf, "tambah", "portrait.png");
  const jobs = new CommandJobs();
  let release!: () => void;
  const running = f.queue.add(() => new Promise<void>(resolve => { release = resolve; }));
  try {
    const queued = jobs.run("alice", ".pdf", () => f.run(f.pdf, "tambah", "landscape.jpg"));
    await f.run(f.pdf, "selesai");
    expect(f.replies.some(text => text.includes("masih diproses"))).toBe(true);
    expect(jobs.cancel("alice", jobs.list("alice")[0]!.id)).toBe("cancelled");
    await expect(queued).rejects.toBeInstanceOf(JobCancelledError);
    expect(f.download).toHaveBeenCalledOnce();
  } finally { release(); await running; }
  await f.run(f.pdf, "selesai");
  expect(inspect(f.output)).toHaveLength(1);
});

it.each([
  ["signed", "tanda tangan"], ["locked", "terenkripsi"], ["empty-pass", "terenkripsi"],
  ["active", "aksi aktif"], ["form", "formulir"], ["fake", "rusak"], ["broken", "rusak"], ["many", "100 halaman"],
])("rejects %s without sending a partial document", async (name, message) => {
  const f = fixture();
  await f.run(f.compress, "", name + ".pdf");
  expect(f.replies.at(-1)).toContain(message);
  expect(f.sent).not.toHaveBeenCalled();
});

it("compresses streams, preserves text and suppresses a larger or identical file", async () => {
  const f = fixture();
  await f.run(f.compress, "", "first.pdf");
  expect(statSync(f.output).size).toBeLessThan(statSync(path("first.pdf")).size);
  expect(inspect(f.output)[0]?.[2]).toContain("(first) Tj");
  await f.run(f.compress, "", "sent.pdf");
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.replies.at(-1)).toContain("tidak menjadi lebih kecil");
});

it.each(["noise.pdf", "wrapped.pdf"])("recompresses a photographic PDF %s and verifies it can be reopened", async name => {
  const f = fixture();
  await f.run(f.compress, "", name);
  expect(f.sent.mock.calls[0]?.[0]).toMatchObject({ caption: expect.stringContaining("Foto dikompresi ulang") });
  expect(statSync(f.output).size).toBeLessThan(statSync(path(name)).size);
  expect(await processPdf("inspect", [f.output])).toMatchObject({ pages: 1 });
});

it("declines explicit API requests without a key before fetching media", async () => {
  const f = fixture();
  await f.run(f.compress, "api", "first.pdf");
  await f.run(f.pdf, "api", "portrait.png");
  await f.run(f.merge, "selesai api");
  expect(f.download).not.toHaveBeenCalled();
  expect(f.replies.filter(x => x.includes("belum dikonfigurasi"))).toHaveLength(3);
});

it("requires explicit API selection per operation and suppresses equal size results", async () => {
  const api = vi.fn<PdfApi>(async (_, files, out) => {
    copyFileSync(path("first.pdf"), out);
    return files.length;
  });
  const f = fixture(root, api);
  await f.run(f.compress, "", "first.pdf");
  await f.run(f.pdf, "", "portrait.png");
  await f.run(f.pdf, "tambah", "landscape.jpg");
  expect(api).not.toHaveBeenCalled();
  await f.run(f.pdf, "selesai api");
  await f.run(f.pdf, "API", "portrait.png");
  await f.run(f.compress, "api", "first.pdf");
  expect(f.replies.at(-1)).toContain("tidak menjadi lebih kecil");
  await f.run(f.compress, "api", "noise.pdf");
  expect(api.mock.calls.map(([tool]) => tool)).toEqual(["imagepdf", "imagepdf", "compress", "compress"]);
  expect(f.sent).toHaveBeenCalledTimes(5);
  expect(f.sent.mock.calls.at(-1)?.[0]).toMatchObject({ caption: expect.stringContaining("iLoveAPI") });
  expect(f.lanes).toEqual(["heavy", "heavy", "heavy", "analysis", "analysis", "analysis", "analysis"]);
});

it("keeps merge inputs after an API failure for local completion without another upload", async () => {
  const api = vi.fn<PdfApi>().mockRejectedValue(new LocalMediaError("Kredit habis"));
  const f = fixture(root, api);
  await f.run(f.merge, "", "first.pdf");
  await f.run(f.merge, "", "second.pdf");
  await f.run(f.merge, "selesai api");
  expect(f.replies.at(-1)).toContain("Kredit habis");
  expect(api.mock.calls[0]?.slice(0, 2)).toEqual(["merge", [path("received-1"), path("received-2")]]);
  await f.run(f.merge, "selesai");
  expect(api).toHaveBeenCalledOnce();
  expect(inspect(f.output)).toHaveLength(2);
});

it("protects all ten inputs during health clean all and refuses an eleventh before download", async () => {
  const temp = mkdtempSync(path("sweep-"));
  const f = fixture(temp);
  for (let i = 0; i < 11; i++) await f.run(f.pdf, "tambah", "portrait.png");
  expect(f.download).toHaveBeenCalledTimes(10);
  expect(f.replies.at(-1)).toContain("10 berkas");
  copyFileSync(path("first.pdf"), join(temp, "stale.pdf"));
  expect(cleanStaleTempFiles(temp, 0).deletedFiles).toBe(1);
  expect(readdirSync(temp)).toHaveLength(10);
  await f.run(f.pdf, "selesai");
  expect(inspect(f.output)).toHaveLength(10);
  expect(readdirSync(temp)).toEqual([]);
}, 15000);

it("respects EXIF orientation, rejects animation and refuses an invalid MIME before download", async () => {
  const f = fixture();
  await f.run(f.pdf, "", "rotated.jpg");
  expect(inspect(f.output)[0]?.slice(0, 2)).toEqual([842, 595]);
  await f.run(f.pdf, "", "animated.png");
  expect(f.replies.at(-1)).toContain("statis");
  await f.run(f.pdf, "", "fake.pdf");
  await f.run(f.compress, "", "portrait.png");
  expect(f.sent).toHaveBeenCalledOnce();
  expect(f.download).toHaveBeenCalledTimes(2);
});

it("releases all slots on revoke but keeps active inputs through a pending ACK", async () => {
  const dir = mkdtempSync(path("busy-"));
  const f = fixture(dir);
  const grants = new GroupGrants();
  const run = (action: string, name = "", sender = "alice") =>
    groupAccess.run(grants.capture("a@g.us"), () => f.run(f.pdf, action, name, "a", sender));
  await run("mulai", "portrait.png");
  for (let i = 1; i < 12; i++) await run("mulai", "", String(i));
  let release!: () => void;
  const ack = new Promise<string>(resolve => { release = () => resolve("ok"); });
  f.sent.mockImplementationOnce(() => ack);
  const sending = run("selesai");
  try {
    await vi.waitFor(() => expect(f.sent).toHaveBeenCalled());
    grants.revoke("a@g.us");
    cleanStaleTempFiles(dir, 0);
    expect(existsSync(join(dir, "received-1"))).toBe(true);
    for (let i = 0; i < 12; i++) await f.run(f.pdf, "mulai", "", "b", String(i));
    expect(f.replies.at(-1)).toContain("Draf .pdf");
    await run("status");
    expect(f.replies.at(-1)).toContain("Belum ada");
  } finally { release(); await sending; }
  expect(existsSync(join(dir, "received-1"))).toBe(false);
});

it("removes the downloaded input if permission is revoked before inspection", async () => {
  const grants = new GroupGrants();
  const f = fixture();
  const adding = groupAccess.run(grants.capture("a@g.us"), () => f.run(f.pdf, "mulai", "portrait.png"));
  expect(f.download).toHaveBeenCalledOnce();
  grants.revoke("a@g.us");
  await expect(adding).rejects.toBeInstanceOf(JobCancelledError);
  expect(existsSync(path("received-1"))).toBe(false);
  await groupAccess.run(grants.capture("a@g.us"), () => f.run(f.pdf, "status"));
  expect(f.replies.at(-1)).toContain("Belum ada");
});
