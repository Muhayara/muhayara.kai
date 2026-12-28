import { PerformanceHistory } from "../../src/services/health/history.js";
import { expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { CommandRegistry } from "../../src/core/registry.js";
import { snapshot, dashboardSnapshot, readIssues } from "../../src/dashboard/data.js";
import { CommandRouter } from "../../src/core/router.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { DeliveryError } from "../../src/core/delivery.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { CommandTrace } from "../../src/services/health/command-trace.js";
import { IncidentJournal } from "../../src/services/health/incidents.js";
import { createErrorsCommand } from "../../src/commands/owner/errors.js";
import { createDlCommand } from "../../src/commands/downloader/dl.js";
import type { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { JobCancelledError } from "../../src/services/command-jobs.js";
import { MediaQueueFullError } from "../../src/services/media-job-queue.js";
import { ProviderMetrics, beginProvider, providerDelivered, providerFormat } from "../../src/services/downloader/provider-metrics.js";
import { ProviderHealth } from "../../src/services/downloader/provider-health.js";
import { currentTrace, markCommandFailure, measure } from "../../src/services/health/command-perf.js";

const day = 86400000;
const secret = "sensitive-sample.zip";
const id = (text: string) => text.match(/\bE[A-Z0-9]{3,}\b/)![0];

it("Bot 2 • three groups, four attempts per request, one private incident and no unsolicited DMs", async () => {
  const root = mkdtempSync(join(tmpdir(), "bot2-incidents-"));
  const db = new BotDatabase(join(root, "bot.db"));
  const file = join(root, "diagnostics", "incidents.db");
  const history = new PerformanceHistory(root,"dev");
  const incidents = new IncidentJournal(file, "abc12345");
  try {
    const owner = "111111111";
    const member = "222222222";
    const pn = owner + "@s.whatsapp.net";
    const lid = "123@lid";
    db.upsertJidMapping(lid, pn);
    const groups = ["101@g.us", "102@g.us", "103@g.us"];
    for (const jid of groups) db.addWhitelistedGroup({ jid, name: "Simulasi", addedBy: pn });
    db.addWhitelistedUser({ pn: member, addedBy: pn });
    const registry = new CommandRegistry();
    const audit = new AuditService({ store: db });
    const notify = vi.fn();
    audit.setOwnerNotifier(notify);
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store: db, incidents, history, audit });
    const metrics = new ProviderMetrics();
    const replies: string[] = [];
    const reports: string[] = [];
    const trigger = (text: string, from = pn, group?: string) => router.dispatch(normalizeInboundMessage({
      msg: {
        key: { id: crypto.randomUUID(), remoteJid: group ?? from, participant: group ? from : undefined, fromMe: false },
        message: { conversation: text }
      },
      ownerNumbers: [owner], store: db, responder: {
        reply: async (_chat, body) => { replies.push(body); return "sent"; }, react: async () => { },
        sendMedia: async (_chat, media) => {
          if (media.kind === "document") reports.push(readFileSync(media.filePath, "utf8"));
          return "sent";
        },
      },
    })!);
    registry.register(createErrorsCommand(incidents, root, t => registry.get(t)?.name));
    registry.register(createDlCommand({} as DownloaderService));
    registry.register({
      name: "synthetic", category: "tools", description: "test", cooldownMs: 0,
      async run(_ctx, args) {
        const variant = args[0];
        if (variant === "queue") throw new MediaQueueFullError();
        if (variant === "cancel") throw new JobCancelledError();
        if (variant === "ack") throw new DeliveryError("unconfirmed");
        if (variant === "revoke") { db.removeWhitelistedGroup(_ctx.chatId); return; }
        if (variant === "partial") {
          currentTrace()!.expected = 4;
          currentTrace()!.confirmed = 2;
          markCommandFailure(new DeliveryError("unconfirmed"));
          return;
        }
        await measure("metadata", () => metrics.run("yt", async () => {
          for (const route of ["yt-public", "yt-alt", "yt-auth", "/api/downloader/ytmp4"]) {
            const finish = beginProvider(route);
            await Promise.resolve();
            if (variant === "recover" && route === "yt-alt") {
              finish?.();
              const file = {};
              providerFormat()(file);
              providerDelivered(file,true);
              return;
            }
            finish?.(new Error("HTTP 429 " + secret));
          }
          markCommandFailure();
        }));
      }
    });
    await Promise.all(Array.from({ length: 100 }, (_, i) => trigger(".synthetic fail " + secret, pn, groups[i % 3])));
    expect(replies).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(incidents.missed).toBe(0);
    expect(db.queryAuditLogs().total).toBe(100);
    history.sample(true);
    const trend = snapshot(root,false,1,"tools").history?.trend?.points;
    expect(trend?.reduce((sum,p)=>sum+p.failed,0)).toBe(100);
    expect(trend?.reduce((sum,p)=>sum+p.timed,0)).toBe(100);
    await trigger(".errors", lid);
    const summary = replies.at(-1)!;
    expect(summary).toContain("100 insiden");
    expect(summary).toContain("100×");
    expect(summary.match(/\.synthetic/g)).toHaveLength(1);
    const key = id(summary);
    const {data: panel, scope} = dashboardSnapshot(root, false, 1, "tools");
    expect(panel.issues?.rows).toMatchObject([{ id: key, n: 100, resolved: false, code: "http_429" }]);
    expect(panel.issues?.rows[0]).not.toHaveProperty("events");
    const detail = readIssues(root, scope, key);
    expect(detail).toMatchObject({ current: { n: 100, total: 100 } });
    if (!detail || !("events" in detail)) throw Error();
    expect(detail.events).toHaveLength(3);
    expect(detail.events[0]?.detail?.attempts).toHaveLength(4);
    expect(JSON.stringify(detail)).not.toMatch(/@g\.us|@lid|@s\.whatsapp|sensitive-sample|111111111/);
    expect(panel.top).toEqual([["synthetic", 100]]);
    expect(panel.series?.reduce((n,p) => n + p.failed, 0)).toBe(100);
    expect(panel.p95).toEqual(expect.any(Number));
    expect(JSON.stringify(panel)).not.toMatch(/@g\.us|@lid|@s\.whatsapp|sensitive-sample|111111111/);
    await trigger(".errors " + key);
    expect(replies.at(-1)!.match(/cadangan/g)).toHaveLength(3);
    expect(replies.at(-1)).toContain("metadata");
    await trigger(".errors selesai " + key, lid, groups[0]);
    expect(replies.at(-1)).toContain("DM Owner");
    await trigger(".errors export 7d", member + "@s.whatsapp.net");
    expect(replies.at(-1)).toMatch(/khusus Owner/);
    expect(reports).toHaveLength(0);
    await trigger(".errors selesai " + key);
    expect(snapshot(root,false,1,"tools").issues?.open).toBe(0);
    await trigger(".errors synthetic");
    expect(replies.at(-1)).toContain("selesai");
    await trigger(".synthetic fail");
    await trigger(".errors " + key);
    expect(replies.at(-1)).toContain("terbuka");
    expect(snapshot(root,false,1,"tools").issues?.open).toBe(1);
    await Promise.all(["queue", "cancel", "ack", "partial", "recover"].map((v, i) => trigger(".synthetic " + v, pn, groups[i % 3])));
    expect(metrics.requestSnapshot()).toEqual([{platform:"YouTube",requests:100,calls:398,fallback:100,sent:1,files:1}]);
    expect(metrics.snapshot(new ProviderHealth())[1]).toMatchObject({calls:100,sent:1,files:1,failed:99});
    await trigger(".synthetic revoke", pn, groups[2]);
    await trigger(".dl");
    await trigger(".errors 7d");
    expect(replies.at(-1)).toContain("104 insiden");
    for (const label of ["Berhasil lewat cadangan", "Akses ditolak", "Dibatalkan", "Antrean penuh", "Parsial", "Input keliru", "Belum terkonfirmasi"])
      expect(replies.at(-1)).toContain(label);
    await trigger(".errors export 7d", lid);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toContain("http_429,101");
    expect(reports[0]).not.toContain(",errors,");
    const partial = reports[0]!.split("\r\n").find(r => r.includes(",unconfirmed,"));
    expect(partial).toContain(",2,");
    expect(readdirSync(root).sort()).toEqual(["bot.db", "bot.db-shm", "bot.db-wal", "diagnostics"]);
    expect(notify).not.toHaveBeenCalled();
    const disk = readdirSync(join(root, "diagnostics")).map(p => readFileSync(join(root, "diagnostics", p)).toString()).join("");
    for (const value of [secret, pn, lid, owner, member, ...groups]) {
      expect(disk.includes(value)).toBe(false);
      expect(reports[0]).not.toContain(value);
    }
  } finally { history.close(); incidents.close(); db.close(); rmSync(root, { recursive: true, force: true }); }
});

it("reclaims old trace pages, limits provider history and keeps DB plus WAL below 32 MiB", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-cap-"));
  const file = join(root, "incidents.db");
  let now = Date.UTC(2026, 1, 1);
  const journal = new IncidentJournal(file, "dev", () => now);
  try {
    let peak = 0;
    const bytes = () => readdirSync(root).reduce((sum, name) => sum + statSync(join(root, name)).size, 0);
    for (let i = 0; i < 13500; i++) {
      const trace = new CommandTrace("mediafire");
      for (let j = 0; j < 25; j++) trace.attempt("DavidCyrilTech", 5000, "timeout", true);
      trace.fail();
      journal.record(trace);
      if (i % 100 === 0) peak = Math.max(peak, bytes());
      now += 1000;
    }
    expect(journal.missed).toBe(0);
    expect(peak).toBeGreaterThan(20 * 1024 * 1024);
    expect(peak).toBeLessThan(32 * 1024 * 1024);
    const report = journal.report(false);
    const detail = journal.detail(parseInt(id(report).slice(1), 36));
    expect(detail).toContain("5 percobaan awal");
    expect(detail).not.toContain("13500×");
  } finally { journal.close(); rmSync(root, { recursive: true, force: true }); }
}, 20000);

it("preserves groups after restart, compares weeks and versions, expires old incidents", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-"));
  const file = join(root, "incidents.db");
  let now = Date.UTC(2026, 1, 1);
  let journal = new IncidentJournal(file, "abcdef1", () => now);
  try {
    const record = () => {
      const trace = new CommandTrace("mediafire");
      trace.attempt("Prexzy", 200, "timeout", true);
      trace.fail();
      journal.record(trace);
    };
    record();
    const key = id(journal.report(false));
    journal.close();
    now += 8 * day;
    journal = new IncidentJournal(file, "abcdef2", () => now);
    record();
    const trend = journal.report(true);
    expect(trend).toContain(key);
    expect(trend).toContain("berulang");
    expect(trend).toContain("sebelumnya • 1/1");
    expect(journal.detail(parseInt(key.slice(1), 36))).toContain("abcdef2 (1/1) ← abcdef1 (1/1)");
    now += 31 * day;
    expect(journal.report(true)).toContain("0 permintaan");
    expect(journal.detail(parseInt(key.slice(1), 36))).toContain("kedaluwarsa");
  } finally { journal.close(); rmSync(root, { recursive: true, force: true }); }
});

it("isolates journal failures and rolls back counters when SQLite refuses an insert", () => {
  const root = mkdtempSync(join(tmpdir(), "journal-"));
  const file = join(root, "incidents.db");
  const journal = new IncidentJournal(file, "dev");
  const control = new DatabaseSync(file);
  try {
    control.exec("CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'database or disk is full'); END");
    const run = new CommandTrace("test");
    run.fail();
    journal.record(run);
    expect(journal.health()).toContain("terlewat sejak mulai 1");
    expect(journal.report(false)).toContain("0 permintaan");
    control.exec("DROP TRIGGER full");
    journal.record(run);
    expect(journal.report(false)).toContain("1 insiden");
    const blocked = join(root, "file");
    writeFileSync(blocked, "x");
    const unavailable = new IncidentJournal(join(blocked, "db"), "dev");
    unavailable.record(run);
    expect(unavailable.missed).toBe(1);
    unavailable.close();
  } finally { control.close(); journal.close(); rmSync(root, { recursive: true, force: true }); }
});

it("expires reports immediately, purges bounded batches between requests and stops on close", () => {
  const root = mkdtempSync(join(tmpdir(),"bot2-purge-"));
  const file = join(root,"diagnostics","incidents.db");
  let now = Date.UTC(2026,9,1);
  vi.useFakeTimers();
  const journal = new IncidentJournal(file, "abcdef1", () => now);
  const db = new DatabaseSync(file);
  try {
    const fail = new CommandTrace("dl");
    fail.fail();
    journal.record(fail);
    const old = id(journal.report(false));
    const oldId = parseInt(old.slice(1),36);
    db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<299)
      INSERT INTO events SELECT n,'old','failed','test','{}',1 FROM seq;
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1199)
      INSERT INTO counts SELECT n,'dl','old','failed',1 FROM seq;`);
    now += 31*day;
    const sizes = () => db.prepare("SELECT count(*) events,(SELECT count(*) FROM counts) buckets FROM events").get();
    expect(journal.detail(oldId,true)).toContain("kedaluwarsa");
    expect(journal.report(false)).toContain("0 permintaan");
    expect(sizes()).toMatchObject({events:300,buckets:1200});
    journal.record(fail);
    const current = id(journal.report(false));
    expect(current).not.toBe(old);
    expect(journal.detail(oldId)).toContain("kedaluwarsa");
    expect(journal.detail(parseInt(current.slice(1),36))).toContain("abcdef1 (1/1)");
    const {scope} = dashboardSnapshot(root,false,1,"all",now);
    expect(readIssues(root,scope,current)).toMatchObject({versions:[{build:"abcdef1",n:1,total:1}]});
    expect(sizes()).toMatchObject({events:301,buckets:1201});
    vi.advanceTimersByTime(25);
    expect(sizes()).toMatchObject({events:173,buckets:689});
    journal.record(new CommandTrace("ping"));
    expect(journal.report(false)).toContain("2 permintaan");
    vi.advanceTimersByTime(100);
    expect(sizes()).toMatchObject({events:1,buckets:2});
    expect(journal.missed).toBe(0);
    now += 31*day;
    journal.close();
    vi.advanceTimersByTime(120000);
    expect(sizes()).toMatchObject({events:1,buckets:2});
  } finally {
    db.close();
    journal.close();
    vi.useRealTimers();
    rmSync(root,{recursive:true,force:true});
  }
});
