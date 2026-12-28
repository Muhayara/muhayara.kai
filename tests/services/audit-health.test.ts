import { groupAccess } from "../../src/services/group-access.js";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { backupReport } from "../../src/services/health/backup-status.js";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { createHealthCommand } from "../../src/commands/owner/health.js";
import { createLogExportCommand } from "../../src/commands/owner/logexport.js";
import { createLogsCommand } from "../../src/commands/owner/logs.js";
import { parseEnv } from "../../src/config/env.js";
import type { BotContext, OutboundMediaPayload } from "../../src/core/types.js";
import {
  AuditService,
  escapeCsvCell,
  sanitizeAuditDetail,
  sanitizeUrlDomain,
} from "../../src/services/audit/audit-service.js";
import { BotDatabase } from "../../src/services/db/store.js";
import {
  cleanStaleTempFiles,
  HealthService,
  inspectCookieFile,
  scanTempDir,
} from "../../src/services/health/health-service.js";

describe("AAA / Syslog AuditService & Auto Security Alert", () => {
  let db: BotDatabase;
  let tmpDir: string;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-audit-test-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("prunes only expired rows in batches across daily ticks, preserving the exact cutoff and live writes", () => {
    vi.useFakeTimers();
    const day = 86_400_000;
    const now = Date.now();
    const cutoff = now - 90 * day;
    const info = vi.fn();
    const audit = new AuditService({ store: db, logger: { info } as unknown as Logger });
    const batch = vi.spyOn(db, "purgeAuditBatch");
    const write = (tsMs: number) => db.insertAuditLog({ tsMs, actorId: "test", action: "COMMAND", status: "ok" });
    try {
      for (let i = 0; i < 601; i++) write(cutoff - 1);
      write(cutoff);
      write(cutoff + day);
      audit.startRetention();
      audit.startRetention();
      expect(batch).toHaveBeenCalledTimes(1);
      expect(db.queryAuditLogs().total).toBe(353);
      write(now);
      vi.advanceTimersByTime(25);
      expect(db.queryAuditLogs().total).toBe(104);
      vi.advanceTimersByTime(25);
      expect(db.queryAuditLogs().rows.map(r => r.tsMs)).toEqual([now, cutoff + day, cutoff]);
      expect(info).toHaveBeenCalledWith({ deleted: 601, retentionDays: 90, dbSizeBytes: 0, walSizeBytes: 0 }, expect.any(String));
      vi.advanceTimersByTime(day - 51);
      expect(db.queryAuditLogs().total).toBe(3);
      vi.advanceTimersByTime(1);
      expect(db.queryAuditLogs().rows.map(r => r.tsMs)).toEqual([now, cutoff + day]);
      vi.advanceTimersByTime(day);
      expect(db.queryAuditLogs().rows.map(r => r.tsMs)).toEqual([now]);
      audit.stopRetention();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      audit.stopRetention();
      batch.mockRestore();
      vi.useRealTimers();
    }
  });

  it("retries a failed audit sweep after an hour and cancels work before closing SQLite", () => {
    vi.useFakeTimers();
    const warn = vi.fn();
    const audit = new AuditService({ store: db, logger: { warn } as unknown as Logger });
    const batch = vi.spyOn(db, "purgeAuditBatch").mockImplementationOnce(() => { throw Error("private detail"); });
    try {
      for (let i = 0; i < 300; i++) db.insertAuditLog({ tsMs: 1, actorId: "test", action: "COMMAND", status: "ok" });
      audit.startRetention();
      expect(warn).toHaveBeenCalledOnce();
      expect(JSON.stringify(warn.mock.calls)).not.toContain("private detail");
      vi.advanceTimersByTime(3_599_999);
      expect(batch).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(1);
      expect(db.queryAuditLogs().total).toBe(50);
      audit.stopRetention();
      vi.advanceTimersByTime(86_400_000);
      expect(vi.getTimerCount()).toBe(0);
      expect(batch).toHaveBeenCalledTimes(2);
    } finally {
      audit.stopRetention();
      batch.mockRestore();
      vi.useRealTimers();
    }
  });

  function mockOwnerCtx(replies: string[], docs: OutboundMediaPayload[] = []): BotContext {
    return {
      raw: { key: { id: "m1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false } },
      msgId: "m1",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: null,
      pushName: "OwnerKai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text: ".logs",
      quoted: null,
      mentions: [],
      reply: async (t) => {
        replies.push(t);
        return "r1";
      },
      react: async () => {},
      sendMedia: async (m) => {
        docs.push(m);
        return "d1";
      },
    };
  }

  it("keeps audit reports in DM and masks legacy invitations without modifying history", async () => {
    const audit = new AuditService({ store: db });
    const code = "LegacyInviteTest123";
    const link = "https://chat.whatsapp.com/" + code;
    db.insertAuditLog({
      tsMs: Date.now(), actorId: "fixture", actorName: link, action: "GROUP_MOD", target: "a@g.us",
      status: "failed", severity: "error", detailJson: JSON.stringify({ matched: link, err: link }),
    });
    audit.record({ actorId: "test", action: "GROUP_MOD", status: "ok",
      detail: { note: "www.whatsapp.com/channel/NewInviteTest123" } });
    expect(JSON.stringify(db.queryAuditLogs({}))).not.toContain("NewInviteTest123");
    const docs: OutboundMediaPayload[] = [], replies: string[] = [];
    const group = { ...mockOwnerCtx(replies, docs), chatId: "b@g.us", isGroup: true };
    for (const cmd of [createLogsCommand(audit), createLogExportCommand(audit, tmpDir)]) {
      await cmd.run(group, [], "");
    }
    expect(docs).toHaveLength(0);
    expect(replies).toHaveLength(2);
    for (const text of replies) expect(text).toContain("DM Owner");
    expect(fs.readdirSync(tmpDir)).toEqual([]);
    const destPath = path.join(tmpDir, "test.csv");
    await audit.exportCsvToFile({ destPath });
    const csv = fs.readFileSync(destPath, "utf8");
    expect(csv).toContain("disamarkan");
    expect(csv).not.toContain(code);
    expect(JSON.stringify(audit.query())).not.toContain(code);
    expect(audit.formatExecutiveReport24h()).not.toContain(code);
    expect(JSON.stringify(db.queryAuditLogs({}))).toContain(code);
  });

  it("scrubs provider errors recursively on write and on legacy reads including CSV", async () => {
    const audit = new AuditService({store:db});
    const err = "HTTP 403 https://example.org/privateLeak?s=bad 123456789@lid /tmp/pathLeak/file " +
      'Bearer bearerLeak {"api_key":"jsonLeak"}\nCookie: sid=cookieLeak; other=hiddenLeak';
    const detail = {err, reasons:[err,{nested:[{token:"tokenLeak", message:err}]}], [err]:true, durationMs:33};
    const leaks = /Leak|example\.org|123456789/;
    audit.record({actorId:"actor",actorName:err,action:"COMMAND",target:err,status:"failed",detail});
    const raw = db.queryAuditLogs().rows[0]!;
    expect(JSON.stringify(raw)).not.toMatch(leaks);
    expect(JSON.parse(raw.detailJson)).toMatchObject({durationMs:33, err:expect.stringContaining("HTTP 403")});
    for (const detailJson of [JSON.stringify(detail),"{brokenLeak"]) {
      db.insertAuditLog({tsMs:Date.now(), actorId:"actor",actorName:err,action:"DOWNLOAD",target:err,status:"failed",detailJson});
    }
    expect(JSON.stringify(audit.query())).not.toMatch(leaks);
    const destPath = path.join(tmpDir,"filtered.csv");
    await audit.exportCsvToFile({destPath});
    expect(fs.readFileSync(destPath,"utf8")).not.toMatch(leaks);
    expect(JSON.stringify(db.queryAuditLogs())).toContain("brokenLeak");
  });

  it("removes an interrupted export and never overwrites an existing file", async () => {
    const audit = new AuditService({ store: db });
    audit.record({ actorId: "actor", action: "COMMAND", target: ".ping", status: "ok" });
    const destPath = path.join(tmpDir, "private.csv");
    const grant = db.grants.capture("test");
    const writing = groupAccess.run(grant, () => audit.exportCsvToFile({ destPath }));
    db.grants.revoke("test");
    await expect(writing).rejects.toThrow();
    expect(fs.existsSync(destPath)).toBe(false);
    fs.writeFileSync(destPath, "existing");
    await expect(audit.exportCsvToFile({ destPath })).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.readFileSync(destPath, "utf8")).toBe("existing");
  });

  it("sanitizes sensitive keys, strips URL paths/queries, and escapes CSV formula injection", () => {
    expect(sanitizeUrlDomain("https://www.instagram.com/reel/XYZ/?igsh=secret123")).toBe(
      "www.instagram.com",
    );

    const detail = sanitizeAuditDetail({
      apiKey: "AIzaSecret",
      sessionCookie: "sid=123",
      platform: "tiktok",
    });
    expect(detail.apiKey).toBe("[REDACTED]");
    expect(detail.sessionCookie).toBe("[REDACTED]");
    expect(detail.platform).toBe("tiktok");

    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe(`"'=CMD|' /C calc'!A0"`);
    expect(escapeCsvCell("+SUM(A1:A2)")).toBe(`"'+SUM(A1:A2)"`);
    expect(escapeCsvCell("-10+20")).toBe(`"'-10+20"`);
    expect(escapeCsvCell("@IMPORTXML()")).toBe(`"'@IMPORTXML()"`);
  });

  it("fires automatic WhatsApp security alert on 5th ACCESS_DENIED within 10m and enforces 30m cooldown", async () => {
    const ownerAlerts: string[] = [];
    const audit = new AuditService({
      store: db,
      notifyOwner: async (msg) => {
        ownerAlerts.push(msg);
      },
      deniedAlertThreshold: 5,
      deniedWindowMs: 10 * 60_000,
      alertCooldownMs: 30 * 60_000,
    });

    const baseTs = 1_770_000_000_000;
    for (let i = 1; i <= 4; i++) {
      audit.logAccessDenied({
        actorId: "628999000111@s.whatsapp.net",
        actorName: "Intruder",
        target: ".wl",
        reason: "owner_only_command",
        nowMs: baseTs + i * 1_000,
      });
    }
    expect(ownerAlerts).toHaveLength(0);

    // 5th attempt triggers SECURITY_ALERT
    audit.logAccessDenied({
      actorId: "628999000111@s.whatsapp.net",
      actorName: "Intruder",
      target: ".logs",
      reason: "owner_only_command",
      nowMs: baseTs + 5_000,
    });
    expect(ownerAlerts).toHaveLength(1);
    expect(ownerAlerts[0]).toContain("PERINGATAN KEAMANAN OTOMATIS");
    expect(ownerAlerts[0]).toContain("628999000111");

    // 6th attempt 1 minute later must be suppressed by 30m cooldown
    audit.logAccessDenied({
      actorId: "628999000111@s.whatsapp.net",
      actorName: "Intruder",
      target: ".health",
      reason: "owner_only_command",
      nowMs: baseTs + 65_000,
    });
    expect(ownerAlerts).toHaveLength(1);

    // Verify executive report & .logs / .logexport commands
    audit.record({
      actorId: "6281234567890@s.whatsapp.net",
      actorName: " (=EvilName)",
      action: "DOWNLOAD",
      target: "vt.tiktok.com",
      status: "failed",
      severity: "error",
      detail: { err: "Timeout TikWM" },
    });

    const replies: string[] = [];
    const sentDocs: OutboundMediaPayload[] = [];
    const ctx = mockOwnerCtx(replies, sentDocs);

    const logsCmd = createLogsCommand(audit, ".");
    await logsCmd.run(ctx, ["stats"], "stats");
    expect(replies.at(-1)).toContain("LAPORAN AUDIT & MASALAH (24 JAM TERAKHIR)");
    expect(replies.at(-1)).toContain("Timeout TikWM");

    const exportCmd = createLogExportCommand(audit, tmpDir, ".");
    let capturedCsvContent = "";
    const exportCtx: BotContext = {
      ...ctx,
      sendMedia: async (m) => {
        if (m.kind === "document") {
          capturedCsvContent = fs.readFileSync(m.filePath, "utf8");
        }
        sentDocs.push(m);
        return "doc_sent";
      },
    };
    await exportCmd.run(exportCtx, ["all"], "all");
    expect(sentDocs).toHaveLength(1);
    expect(capturedCsvContent).toContain("SECURITY_ALERT");
  });
});

describe("Operational HealthService & Temp Sweeper", () => {
  let db: BotDatabase;
  let tmpRoot: string;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-health-test-"));
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("does not expose paths or attacker-controlled backup fields", async () => {
    const env = { dbPath: path.join(tmpRoot, "dummy.db"), backupDir: tmpRoot };
    const file = env.dbPath + ".backup-status.json";
    expect(await backupReport(env)).toContain("Belum ada catatan");
    const snapshot = { name: "bot-20260101-120000.db.gz", drive: "skipped", size: 1, verifiedAt: 1 };
    const saved = { updatedAt: 2, failed: false, snapshot };
    fs.writeFileSync(file, JSON.stringify(saved));
    expect(await backupReport(env)).toContain("unggahan dilewati");
    for (const value of ["secret", "x".repeat(4097), JSON.stringify({ ...saved, updatedAt: Date.now() + 1e6 }),
      JSON.stringify({ ...saved, snapshot: { ...snapshot, name: "../secret" } }),
      JSON.stringify({ ...saved, snapshot: { ...snapshot, drive: "secret" } })]) {
      fs.writeFileSync(file, value);
      const result = await backupReport(env);
      expect(result).toContain("tidak dapat divalidasi");
      expect(result).not.toContain(tmpRoot);
      expect(result).not.toContain("secret");
    }
  });

  it("inspects cookie expiry, checks SQLite integrity, and cleans only stale temp files", async () => {
    const cookiesDir = path.join(tmpRoot, "cookies");
    const tmpDir = path.join(tmpRoot, "tmp");
    const authDir = path.join(tmpRoot, "auth");
    fs.mkdirSync(cookiesDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(authDir, { recursive: true });
    fs.writeFileSync(path.join(authDir, "creds.json"), "{}");

    const nowMs = Date.now();
    const threeDaysLaterSec = Math.floor((nowMs + 3 * 86_400_000) / 1000);
    const cookiePath = path.join(cookiesDir, "youtube_cookies.txt");
    fs.writeFileSync(
      cookiePath,
      `# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t${threeDaysLaterSec}\tSID\tabc123\n`,
    );

    const cookieInfo = inspectCookieFile(cookiePath, nowMs);
    expect(cookieInfo.present).toBe(true);
    expect(cookieInfo.earliestExpiryDays).toBe(3);

    // Create 1 stale temp file (2 hours old) and 1 fresh temp file
    const staleFile = path.join(tmpDir, "old_job.mp4");
    const freshFile = path.join(tmpDir, "active_job.mp4");
    fs.writeFileSync(staleFile, Buffer.alloc(2048, 1));
    fs.writeFileSync(freshFile, Buffer.alloc(1024, 2));
    const twoHoursAgo = new Date(nowMs - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleFile, twoHoursAgo, twoHoursAgo);

    const beforeScan = scanTempDir(tmpDir, nowMs);
    expect(beforeScan.totalFiles).toBe(2);
    expect(beforeScan.staleFiles).toBe(1);

    const env = parseEnv({
      OWNER_NUMBERS: "6281234567890",
      AUTH_DIR: authDir,
      AUTH_DB_PATH: path.join(tmpRoot, "auth.db"),
      COOKIES_DIR: cookiesDir,
      GEMINI_API_KEY: "synthetic-health-secret",
    });

    const health = new HealthService({
      env,
      store: db,
      tmpRoot: tmpDir,
      getDeliveryStats: () => ({ pendingAcks: 3, waitingBytes: 2048, bytes: 4096, outstanding: 2, waiting: 1 }),
      getConnectionStatus: () => ({
        connected: true,
        botUserJid: "12025550120@s.whatsapp.net",
        reconnectCount: 0,
      }),
    });

    const report = await health.checkAll();
    expect(report.database.ok).toBe(true);
    expect(report.connection.credsPresent).toBe(true);
    expect(report.integrations.geminiConfigured).toBe(true);

    const replies: string[] = [];
    const cmd = createHealthCommand(health);
    const ctx: BotContext = {
      raw: { key: { id: "h1", remoteJid: "6281234567890@s.whatsapp.net" } },
      msgId: "h1",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: null,
      pushName: "Kai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text: ".health",
      quoted: null,
      mentions: [],
      reply: async (t) => {
        replies.push(t);
        return "h_sent";
      },
      react: async () => {},
      sendMedia: async () => undefined,
    };

    await cmd.run(ctx, [], "");
    expect(replies[0]).toContain("HEALTH CHECK OPERASIONAL BOT");
    expect(replies[0]).not.toMatch(/sisa disk|kapasitas disk/i);

    expect(replies[0]).toContain("creds.json");
    expect(replies[0]).toContain("ACK WhatsApp tertunda • 3");
    expect(replies[0]).toContain("Menunggu unggah • 2.0 KB");
    expect(replies[0]).not.toContain("12025550120");
    Object.assign(env, { authStorage: "sqlite" });
    const auth = new DatabaseSync(env.authDbPath);
    try {
      auth.exec("CREATE TABLE creds(key TEXT PRIMARY KEY, value TEXT)");
      await cmd.run(ctx, [], "");
      expect(replies.at(-1)).toContain("SQLite • baris kredensial • ❌");
      auth.exec("INSERT INTO creds VALUES ('__creds__', 'secret')");
      await cmd.run(ctx, [], "");
      expect(replies.at(-1)).toContain("SQLite • baris kredensial • ✅");
      expect(replies.at(-1)).not.toMatch(/creds.json|secret|auth.db/);
    } finally { auth.close(); }

    const swept = cleanStaleTempFiles(tmpDir, 30 * 60_000, nowMs);
    expect(swept.deletedFiles).toBe(1);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
  });
});
