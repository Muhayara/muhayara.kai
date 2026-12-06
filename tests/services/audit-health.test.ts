import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
      COOKIES_DIR: cookiesDir,
      GEMINI_API_KEY: "AIzaSyValidPlaceholderKeyForTesting12345",
    });

    const health = new HealthService({
      env,
      store: db,
      tmpRoot: tmpDir,
      getConnectionStatus: () => ({
        connected: true,
        botUserJid: "6285926531245@s.whatsapp.net",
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

    const swept = cleanStaleTempFiles(tmpDir, 30 * 60_000, nowMs);
    expect(swept.deletedFiles).toBe(1);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(freshFile)).toBe(true);
  });
});
