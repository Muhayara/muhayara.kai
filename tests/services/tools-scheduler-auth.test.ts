import { EventEmitter } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { WASocket } from "@whiskeysockets/baileys";
import { Sender } from "../../src/core/sender.js";
import { IntakeFilter } from "../../src/core/intake.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proto, useMultiFileAuthState } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCalcCommand, evaluateSafeMathExpression } from "../../src/commands/tools/calc.js";
import { createRemindCommand } from "../../src/commands/tools/remind.js";
import { createTranslateCommand } from "../../src/commands/tools/translate.js";
import { hasEstablishedWaSession } from "../../src/core/auth/multifile-auth-provider.js";
import {
  migrateMultiFileAuthToSqlite,
  SqliteAuthProvider,
} from "../../src/core/auth/sqlite-auth-provider.js";
import type { BotContext } from "../../src/core/types.js";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { BotDatabase } from "../../src/services/db/store.js";
import {
  MISSED_GRACE_WINDOW_MS,
  parseReminderCommandInput,
  SchedulerService,
} from "../../src/services/scheduler/scheduler-service.js";

const silentLogger = pino({ level: "silent" });

function makeToolCtx(
  replies: string[],
  overrides: Partial<BotContext> = {},
): BotContext {
  return {
    raw: { key: { id: "m_tool", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false } },
    msgId: "m_tool",
    chatId: "6281234567890@s.whatsapp.net",
    senderId: "6281234567890@s.whatsapp.net",
    senderPn: "6281234567890@s.whatsapp.net",
    senderLid: null,
    pushName: "Kai",
    isGroup: false,
    isOwner: true,
    isWhitelisted: true,
    text: "",
    quoted: null,
    mentions: [],
    reply: async (text) => {
      replies.push(text);
      return "r_tool";
    },
    react: async () => {},
    sendMedia: async () => "m_media",
    ...overrides,
  };
}

describe("Slice 4 — Safe Calculator (.calc), Stateless Translator (.tr), & Reminder Scheduler (.remind)", () => {
  let db: BotDatabase;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  it("evaluates mathematical expressions safely without eval() and rejects malicious inputs", async () => {
    expect(evaluateSafeMathExpression("2 + 3 * 4")).toBe(14);
    expect(evaluateSafeMathExpression("(2 + 3) * 4")).toBe(20);
    // Right-associative exponentiation: 2^(3^2) = 2^9 = 512
    expect(evaluateSafeMathExpression("2^3^2")).toBe(512);
    expect(evaluateSafeMathExpression("sqrt(144) + max(3, 9, 5) - min(4, 2)")).toBe(19);
    expect(evaluateSafeMathExpression("0.1 + 0.2")).toBe(0.3);
    expect(evaluateSafeMathExpression("round(sin(pi / 2) * 100)")).toBe(100);

    expect(() => evaluateSafeMathExpression("10 / 0")).toThrow(/division by zero|nol/i);
    expect(() => evaluateSafeMathExpression("process.exit(1)")).toThrow();
    expect(() => evaluateSafeMathExpression("globalThis")).toThrow();

    const replies: string[] = [];
    const calcCmd = createCalcCommand(".");
    await calcCmd.run(makeToolCtx(replies), ["15%", "*", "50000"], "15% * 50000");
    expect(replies.at(-1)).toMatch(/7\.500/);
  });

  it("translates text statelessly via .tr (supports explicit language code & reply mode)", async () => {
    const calls: Array<{ text: string; targetLang: string }> = [];
    const fakeAi = {
      async translateStateless(params: { text: string; targetLanguage: string }) {
        calls.push({ text: params.text, targetLang: params.targetLanguage });
        return "Good morning friend";
      },
    };

    const replies: string[] = [];
    const trCmd = createTranslateCommand(fakeAi as never, ".");
    await trCmd.run(
      makeToolCtx(replies, {
        quoted: {
          stanzaId: "q1",
          senderId: "628111@s.whatsapp.net",
          text: "Selamat pagi kawan",
          rawMessage: {},
        },
      }),
      ["en"],
      "en",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.text).toBe("Selamat pagi kawan");
    expect(replies.at(-1)).toContain("Good morning friend");
  });

  it("parses complete duration units, composites and rejects leftover text", () => {
    const now = Date.UTC(2026, 11, 16);
    for (const [spec, seconds] of Object.entries({
      "15menit": 900, "2jam": 7200, "1hari": 86400, "30detik": 30, "10min": 600, "30sec": 30,
      "1h30m": 5400, "1JAM30menit10detik": 5410, "1d2j15m": 94500,
    })) {
      expect(parseReminderCommandInput(spec + " tes", now)).toEqual({ triggerAtMs: now + seconds * 1000, message: "tes" });
    }
    expect(parseReminderCommandInput("3jamx tes", now)).toBeNull();
    expect(() => parseReminderCommandInput("9detik tes", now)).toThrow(/minimal/);
  });

  it("rejects rolled-over calendar dates, including non-leap February, before saving", async () => {
    const now = Date.UTC(2026, 11, 16);
    for (const date of ["2027-02-29", "2027-02-30", "2027-04-31", "2027-11-31"]) {
      expect(() => parseReminderCommandInput(date + " 08:00 tes", now)).toThrow(/Tanggal/);
    }
    expect(parseReminderCommandInput("2028-02-29 00:15 tes", Date.UTC(2028, 0, 1))?.triggerAtMs)
      .toBe(Date.UTC(2028, 1, 28, 17, 15));
    const replies: string[] = [];
    await createRemindCommand(db).run(makeToolCtx(replies), ["2027-04-31", "08:00", "tes"], "2027-04-31 08:00 tes");
    expect(replies[0]).toContain("Tanggal");
    expect(db.listDuePendingReminders(Number.MAX_SAFE_INTEGER)).toHaveLength(0);
  });

  it.each(["accepted", "rejected", "disconnect", "timeout", "stalled", "wrong-id", "exception", "offline"])(
    "persists the correct reminder outcome for %s across restart", async mode => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-ack-"));
      const file = path.join(dir, "fixture.db");
      const now = Date.now();
      const userId = "fixture@s.whatsapp.net";
      const ws = Object.assign(new EventEmitter(), { isOpen: mode !== "offline" });
      let attempts = 0;
      const socket = {
        ws,
        async sendMessage(_chat: string, _content: unknown, { messageId }: { messageId: string }) {
          attempts++;
          if (attempts === 1 && mode === "stalled") return new Promise(() => {});
          if (attempts === 1 && mode === "exception") throw new Error("lost connection");
          if (attempts === 1 && mode === "disconnect") {
            ws.isOpen = false;
            ws.emit("close");
          } else if (attempts > 1 || mode !== "timeout") {
            ws.emit("TAG:" + messageId, { tag: "ack", attrs: {
              class: "message", id: mode === "wrong-id" ? "other" : messageId,
              error: attempts === 1 && mode === "rejected" ? "503" : undefined,
            } });
          }
          return { key: { id: messageId } };
        },
      } as unknown as WASocket;
      const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), silentLogger, dir);
      const run = async (first: boolean) => {
        const store = new BotDatabase(file);
        try {
          if (!first && mode === "rejected") {
            expect(store.listDuePendingReminders(now + 14999)).toEqual([]);
            expect(store.nextReminderAfter(now)).toBe(now + 15000);
          }
          if (first) store.createReminder({ userId, chatId: userId, triggerAt: now, message: "fixture" });
          const scheduler = new SchedulerService({
            store, tmpRoot: dir, logger: silentLogger, sendReminder: params => sender.sendReminder(params),
          });
          const tick = scheduler.processDueReminders(now + (first ? 0 : 15000));
          await vi.advanceTimersByTimeAsync(10001);
          return (await tick).sent;
        } finally {
          store.close();
        }
      };
      vi.useFakeTimers();
      try {
        const retry = mode === "offline" || mode === "rejected";
        expect(await run(true)).toBe(mode === "accepted" ? 1 : 0);
        const snapshot = new DatabaseSync(file, { readOnly: true });
        try {
          expect(snapshot.prepare("SELECT status FROM reminders").get()?.status)
            .toBe(retry ? "pending" : mode === "accepted" ? "done" : "unconfirmed");
        } finally {
          snapshot.close();
        }
        ws.isOpen = true;
        expect(await run(false)).toBe(retry ? 1 : 0);
        expect(attempts).toBe(mode === "rejected" ? 2 : 1);
        expect(ws.eventNames()).toEqual([]);
      } finally {
        vi.useRealTimers();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

  it("waits for an active reminder on shutdown and leaves the next row pending", async () => {
    for (const message of ["one", "two"]) {
      db.createReminder({ userId: "fixture", chatId: "fixture", triggerAt: 1, message });
    }
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const scheduler = new SchedulerService({
      store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
      sendReminder: async ({ claim }) => {
        if (!claim()) return "skipped";
        await hold;
        return "accepted";
      },
    });
    const tick = scheduler.processDueReminders(1);
    let idle = false;
    const stopped = scheduler.stop().then(() => { idle = true; });
    await Promise.resolve();
    expect(idle).toBe(false);
    release();
    await stopped;
    expect((await tick).sent).toBe(1);
    expect((await scheduler.processDueReminders(2)).sent).toBe(0);
    expect(db.listDuePendingReminders(2)).toHaveLength(1);
  });

  it("Bot 2: a full rejected batch in two groups leaves room for the third group, with bounded retries", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now(), groups = ["11@g.us", "12@g.us", "13@g.us"];
      for (const jid of groups) db.addWhitelistedGroup({ jid, name: "fixture", addedBy: "test" });
      for (let i = 0; i < 21; i++) {
        db.createReminder({ userId: String(i), chatId: groups[Math.floor(i / 10)]!, triggerAt: now, message: "test" });
      }
      const attempts: string[] = [];
      const scheduler = new SchedulerService({
        audit: new AuditService({ store: db }),
        store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
        sendReminder: async ({ chatId, claim }) => {
          if (!claim()) return "skipped";
          attempts.push(chatId);
          return chatId === groups[2] ? "accepted" : "rejected";
        },
      });
      expect((await scheduler.processDueReminders(now)).sent).toBe(0);
      expect(attempts).toHaveLength(20);
      expect(db.listDuePendingReminders(now + 14999).map(r => r.chatId)).toEqual([groups[2]]);
      expect(db.nextReminderAfter(now)).toBe(now + 15000);
      expect((await scheduler.processDueReminders(now + 15000)).sent).toBe(1);
      expect(attempts[20]).toBe(groups[2]);
      await scheduler.processDueReminders(now + 15000);
      expect(db.nextReminderAfter(now + 15000)).toBe(now + 45000);
      await scheduler.processDueReminders(now + 45000);
      expect(db.nextReminderAfter(now + 45000)).toBe(now + 105000);
      expect((await scheduler.processDueReminders(now + 900000)).missed).toBe(20);
      expect(attempts).toHaveLength(61);
      expect(db.getAuditSummary24h().byAction).toEqual({ REMINDER: 61 });
      expect(db.queryAuditLogs({ actions: ["REMINDER"], statuses: ["ok"] }).total).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("rechecks the original deadline when the Sender queue finally releases the claim", async () => {
    vi.useFakeTimers();
    try {
      const now = Date.now();
      db.createReminder({ userId: "fixture", chatId: "fixture", triggerAt: now, message: "test" });
      const scheduler = new SchedulerService({
        store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
        sendReminder: async ({ claim }) => {
          vi.advanceTimersByTime(900000);
          return claim() ? "accepted" : "skipped";
        },
      });
      expect(await scheduler.processDueReminders(now)).toEqual({ sent: 0, missed: 1 });
      expect(db.listDuePendingReminders(now + 900000)).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("does not requeue a rejected submission if its group was revoked and re-added", async () => {
    const group = { jid: "42@g.us", name: "Test", addedBy: "fixture" };
    db.addWhitelistedGroup(group);
    db.createReminder({ userId: "fixture", chatId: group.jid, message: "test", triggerAt: 1 });
    const scheduler = new SchedulerService({
      store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
      sendReminder: async ({ claim }) => {
        if (!claim()) return "skipped";
        db.removeWhitelistedGroup(group.jid);
        db.addWhitelistedGroup(group);
        return "rejected";
      },
    });
    await scheduler.processDueReminders(1);
    expect(db.listDuePendingReminders(2)).toHaveLength(0);
  });

  it.each(["42@g.us", "Grup Target", "Target"])("revokes queued and future reminders by %s even after re-adding", async query => {
    const now = Date.now();
    const userId = "user@s.whatsapp.net";
    const group = { jid: "42@g.us", name: "Grup Target", addedBy: userId };
    db.addWhitelistedGroup(group);
    const due = db.createReminder({ chatId: group.jid, userId, message: "due", triggerAt: now });
    db.createReminder({ chatId: group.jid, userId, message: "future", triggerAt: now + 5000 });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const calls: string[] = [];
    const socket = {
      ws: { isOpen: true },
      async sendMessage(chat: string) {
        calls.push(chat);
        await blocked;
        return { key: { id: "sent" } };
      },
    } as unknown as WASocket;
    const sender = new Sender(() => socket, new IntakeFilter({ dmOnly: false }), silentLogger, os.tmpdir());
    const first = sender.reply(userId, "block");
    const scheduler = new SchedulerService({
      store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
      sendReminder: params => sender.sendReminder(params),
    });
    const tick = scheduler.processDueReminders(now);
    try {
      expect(sender.getQueueStats()[0]?.queued).toBe(1);
      db.removeWhitelistedGroup(query);
      db.addWhitelistedGroup(group);
    } finally {
      release();
      await first;
    }
    expect(await tick).toEqual({ sent: 0, missed: 0 });
    expect(calls).toEqual([userId]);
    expect(db.countPendingRemindersForUser(userId)).toBe(0);
    expect(db.updateReminderStatus(due.id, "unconfirmed")).toBe(false);
  });

  it("rechecks pending status during a batch and skips a group already outside the whitelist", async () => {
    const now = Date.now();
    const userId = "user@s.whatsapp.net";
    const create = (chatId: string, offset: number) =>
      db.createReminder({ chatId, userId, message: "test", triggerAt: now + offset });
    create(userId, -3);
    const cancelled = create(userId, -2);
    create("47@g.us", -1);
    const calls: string[] = [];
    const scheduler = new SchedulerService({
      store: db, tmpRoot: os.tmpdir(), logger: silentLogger,
      sendReminder: async ({ chatId, claim }) => {
        if (!claim()) return "skipped";
        calls.push(chatId);
        db.cancelReminderById(cancelled.id, userId);
        return "accepted";
      },
    });
    expect(await scheduler.processDueReminders(now)).toEqual({ sent: 1, missed: 0 });
    expect(calls).toEqual([userId]);
    expect(db.countPendingRemindersForUser(userId)).toBe(0);
  });

  it("keeps a reminder pending when the sender loses its socket and retries on the next tick", async () => {
    const now = Date.now();
    const userId = "user@s.whatsapp.net";
    const row = db.createReminder({ chatId: userId, userId, message: "Cek oven", triggerAt: now });
    let messageId: string | undefined;
    const scheduler = new SchedulerService({
      store: db,
      tmpRoot: os.tmpdir(),
      logger: silentLogger,
      isConnected: () => true,
      sendReminder: async ({ claim }) => messageId && claim() ? "accepted" : "skipped",
    });

    expect(await scheduler.processDueReminders(now)).toEqual({ sent: 0, missed: 0 });
    expect(db.listDuePendingReminders(now, 1)[0]?.id).toBe(row.id);
    messageId = "sent-after-reconnect";
    expect(await scheduler.processDueReminders(now + 1000)).toEqual({ sent: 1, missed: 0 });
    expect(await scheduler.processDueReminders(now + 2000)).toEqual({ sent: 0, missed: 0 });
  });

  it("parses relative & WIB reminder times, enforces max 10 active reminders, delivers due items, and marks >=15m overdue as missed", async () => {
    // Fixed reference timestamp: 2026-12-08 01:00:00 UTC == 08:00:00 WIB
    const baseNowMs = Date.UTC(2026, 11, 8, 1, 0, 0, 0);

    const rel = parseReminderCommandInput("1h30m Matikan kompor", baseNowMs);
    expect(rel).toEqual({
      triggerAtMs: baseNowMs + 90 * 60_000,
      message: "Matikan kompor",
    });

    // 09:15 WIB on same day -> 02:15 UTC
    const sameDayWib = parseReminderCommandInput("09:15 Standup tim", baseNowMs);
    expect(sameDayWib?.triggerAtMs).toBe(Date.UTC(2026, 11, 8, 2, 15, 0, 0));

    // 07:30 WIB already passed at 08:00 WIB -> wraps cleanly to tomorrow 07:30 WIB!
    const nextDayWib = parseReminderCommandInput("07:30 Olahraga pagi", baseNowMs);
    expect(nextDayWib?.triggerAtMs).toBe(Date.UTC(2026, 11, 9, 0, 30, 0, 0));

    // Explicit date-time in WIB
    const explicitWib = parseReminderCommandInput("2026-12-20 19:45 Acara keluarga", baseNowMs);
    expect(explicitWib?.triggerAtMs).toBe(Date.UTC(2026, 11, 20, 12, 45, 0, 0));

    // Schedule via .remind command and enforce 10 active limit
    const replies: string[] = [];
    const remindCmd = createRemindCommand(db, ".");
    const userJid = "6281234567890@s.whatsapp.net";
    for (let i = 1; i <= 10; i += 1) {
      await remindCmd.run(makeToolCtx(replies), ["15m", `Tugas ${i}`], `15m Tugas ${i}`);
    }
    expect(db.countPendingRemindersForUser(userJid)).toBe(10);

    // 11th reminder must be blocked by per-user active cap
    await remindCmd.run(makeToolCtx(replies), ["15m", "Tugas 11"], "15m Tugas 11");
    expect(replies.at(-1)).toMatch(/maksimal 10/i);

    // Cancel #10, then test SchedulerService delivery & missed handling on an isolated store
    await remindCmd.run(makeToolCtx(replies), ["del", "10"], "del 10");
    expect(db.countPendingRemindersForUser(userJid)).toBe(9);

    const schedDb = new BotDatabase(":memory:");
    try {
      // Insert 2 controlled due reminders relative to baseNowMs:
      // - one due 2 minutes ago in a group (< 15m -> delivered with late badge + @mention -> status 'done')
      // - one due 20 minutes ago (>= 15m -> marked 'missed' without spamming chat)
      const groupJid = "120363012345678901@g.us";
      schedDb.addWhitelistedGroup({ jid: groupJid, name: "Group", addedBy: userJid });
      const dueRecent = schedDb.createReminder({
        chatId: groupJid,
        userId: userJid,
        message: "Cek backup database",
        triggerAt: baseNowMs - 2 * 60_000,
      });
      const dueMissed = schedDb.createReminder({
        chatId: userJid,
        userId: userJid,
        message: "Reminder lama saat server mati",
        triggerAt: baseNowMs - (MISSED_GRACE_WINDOW_MS + 5 * 60_000),
      });

      const delivered: Array<{ chatId: string; text: string; mentions?: readonly string[] }> = [];
      const scheduler = new SchedulerService({
        store: schedDb,
        tmpRoot: os.tmpdir(),
        logger: silentLogger,
        isConnected: () => true,
        sendReminder: async (payload) => {
          if (!payload.claim()) return "skipped";
          delivered.push(payload);
          return "accepted";
        },
      });

      const outcome = await scheduler.processDueReminders(baseNowMs);
      expect(outcome.sent).toBe(1);
      expect(outcome.missed).toBe(1);

      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.chatId).toBe(groupJid);
      expect(delivered[0]?.mentions).toEqual([userJid]);
      expect(delivered[0]?.text).toContain("(terlambat)");
      expect(delivered[0]?.text).toContain("Cek backup database");

      // Ensure neither dueRecent nor dueMissed remains pending
      const remainingIds = schedDb.listDuePendingReminders(baseNowMs + 60_000, 50).map((r) => r.id);
      expect(remainingIds).not.toContain(dueRecent.id);
      expect(remainingIds).not.toContain(dueMissed.id);
    } finally {
      schedDb.close();
    }
  });
});

describe("Slice 5 — SqliteAuthProvider (WAL Atomicity) & MultiFile -> SQLite 1:1 Migration", () => {
  it("migrates real useMultiFileAuthState credentials & Signal keys (including sender-key, app-state-sync-key, tctoken __index) to auth.db", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-auth-mig-"));
    const authDir = path.join(tmpRoot, "auth_files");
    const authDbPath = path.join(tmpRoot, "auth.db");

    try {
      // 1. Populate a realistic Baileys v7 MultiFile auth folder (QR companion session where registered=false + me.id set)
      const mf = await useMultiFileAuthState(authDir);
      mf.state.creds.me = { id: "6281234567890:12@s.whatsapp.net", name: "Muhayara.Kai" };
      await mf.saveCreds();

      const syncKeyId = "AAA/BBB+CCC="; // contains '/' which MultiFile mangles to '__'
      const senderKeyId = "1203630999-170000@g.us::6281234567890_0.0"; // contains '::' which MultiFile mangles to '--'
      const syncKeyProto = proto.Message.AppStateSyncKeyData.fromObject({
        keyData: Buffer.from("0123456789abcdef0123456789abcdef", "hex"),
        timestamp: 1700000000,
      });

      await mf.state.keys.set({
        "pre-key": {
          "1": {
            public: new Uint8Array([1, 2, 3, 4]),
            private: new Uint8Array([5, 6, 7, 8]),
          },
        },
        "sender-key": {
          [senderKeyId]: new Uint8Array([9, 10, 11]),
        },
        "app-state-sync-key": {
          [syncKeyId]: syncKeyProto,
        },
        "lid-mapping": {
          "6281234567890": "109876543210@lid",
        },
        tctoken: {
          __index: { token: Buffer.from("tctok_idx") },
        },
      });

      // 2. Run 1:1 migration to dedicated auth.db
      const result = await migrateMultiFileAuthToSqlite({
        authDir,
        authDbPath,
        deleteOldDir: false,
        logger: silentLogger,
      });

      expect(result.verified).toBe(true);
      expect(result.warnings).toEqual([]);
      expect(result.hasEstablishedSession).toBe(true);
      expect(result.totalKeysCopied).toBe(5);
      expect(fs.existsSync(path.join(authDir, "creds.json"))).toBe(true); // Old folder safely preserved

      // 3. Reload via SqliteAuthProvider and verify every record & Buffer/Protobuf hydration
      const provider = new SqliteAuthProvider(authDbPath, silentLogger);
      const loaded = await provider.load();
      try {
        expect(hasEstablishedWaSession(loaded.state.creds)).toBe(true);
        expect(loaded.state.creds.me?.id).toBe("6281234567890:12@s.whatsapp.net");

        const preKeys = await loaded.state.keys.get("pre-key", ["1"]);
        expect(Buffer.from(preKeys["1"]!.public)).toEqual(Buffer.from([1, 2, 3, 4]));

        const senderKeys = await loaded.state.keys.get("sender-key", [senderKeyId]);
        expect(Buffer.from(senderKeys[senderKeyId]!)).toEqual(Buffer.from([9, 10, 11]));

        const syncKeys = await loaded.state.keys.get("app-state-sync-key", [syncKeyId]);
        expect(syncKeys[syncKeyId]).toBeDefined();
        expect(Buffer.from(syncKeys[syncKeyId]!.keyData!)).toEqual(
          Buffer.from("0123456789abcdef0123456789abcdef", "hex"),
        );

        const tcTokens = await loaded.state.keys.get("tctoken", ["__index"]);
        expect(Buffer.from(tcTokens["__index"]!.token)).toEqual(Buffer.from("tctok_idx"));

        // Mutate & delete atomically inside SQLite
        await loaded.state.keys.set({
          "lid-mapping": {
            "6281234567890": null,
            "6289999999999": "99887766@lid",
          },
        });
        const lids = await loaded.state.keys.get("lid-mapping", [
          "6281234567890",
          "6289999999999",
        ]);
        expect(lids["6281234567890"]).toBeUndefined();
        expect(lids["6289999999999"]).toBe("99887766@lid");
      } finally {
        await loaded.close();
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

it("checks DM permission again at claim and never requeues an old rejection after re-add", async () => {
  const store = new BotDatabase(":memory:");
  try {
    const pn = "10000001@s.whatsapp.net", lid = "10000002@lid";
    const user = { pn, lid, addedBy: "fixture" };
    store.addWhitelistedUser(user);
    const create = () => store.createReminder({ chatId: lid, userId: pn, message: "test", triggerAt: 100 });
    const first = create();
    const scheduler = new SchedulerService({
      store, logger: silentLogger, tmpRoot: os.tmpdir(), canSendToDm: id => store.canSendDm(id),
      sendReminder: async delivery => {
        if (store.isReminderPending(first.id)) {
          store.removeWhitelistedUser(pn);
          store.addWhitelistedUser(user);
          expect(delivery.claim()).toBe(false);
          return "skipped";
        }
        expect(delivery.claim()).toBe(true);
        store.removeWhitelistedUser(pn);
        store.addWhitelistedUser(user);
        return "rejected";
      },
    });
    await scheduler.processDueReminders(101);
    expect(store.isReminderPending(first.id)).toBe(false);
    const second = create();
    await scheduler.processDueReminders(102);
    expect(store.isReminderPending(second.id)).toBe(false);
    expect(store.settleReminder(second.id, "pending")).toBe(false);
  } finally { store.close(); }
});

it("scopes reminder deletion to the user and current group, with global owner control only in DM", async () => {
  const store = new BotDatabase(":memory:");
  try {
    const cmd = createRemindCommand(store);
    const a = "1@g.us", b = "2@g.us", user = "10000001@s.whatsapp.net", other = "10000002@s.whatsapp.net";
    const add = (chatId: string, userId = user) =>
      store.createReminder({ chatId, userId, message: "private", triggerAt: 1 }).id;
    const cancel = async (chatId: string, id: number, senderId = user, isOwner = false, sub = "del") => {
      const replies: string[] = [];
      const ctx = makeToolCtx(replies, { chatId, isGroup: chatId.endsWith("@g.us"), senderId, isOwner });
      await cmd.run(ctx, [sub, "#" + id], sub + " #" + id);
      return replies[0]!.replace(/#\d+/, "#");
    };
    const own = add(a), foreign = add(b), dm = add(user), member = add(a, other), claimed = add(a);
    store.updateReminderStatus(claimed, "unconfirmed");
    const missing = await cancel(a, 999);
    for (const id of [foreign, dm, member, claimed]) {
      expect(await cancel(a, id)).toBe(missing);
      expect(await cancel(a, id, user, true, "hapus")).toBe(missing);
    }
    expect(await cancel(a, own, user, true, "batal")).toContain("berhasil");
    expect(await cancel(user, foreign, user, false, "cancel")).toContain("berhasil");
    expect(await cancel(user, member)).toBe(missing);
    expect(await cancel(user, member, user, true)).toContain("berhasil");
    expect(await cancel(user, claimed, user, true)).toBe(missing);
    expect(store.isReminderPending(dm)).toBe(true);
  } finally { store.close(); }
});

it("applies the same ten-second minimum to WIB clocks, dates, midnight and relative times", () => {
  const now = Date.parse("2026-12-28T07:29:53+07:00");
  for (const input of ["07:30 test", "07.30 test", "2026-12-28 07:30 test", "7s test"]) {
    expect(() => parseReminderCommandInput(input, now)).toThrow("10 detik");
  }
  for (const input of ["07:30 test", "2026-12-28 07:30 test", "10s test"])
    expect(parseReminderCommandInput(input, now - 3000)?.triggerAtMs).toBe(now + 7000);
  expect(() => parseReminderCommandInput("00:00 test", Date.parse("2026-12-28T23:59:53+07:00"))).toThrow("10 detik");
});

it("Bot 2: wakes for the nearest deadline across three groups, retries safely and stops", async () => {
  vi.useFakeTimers();
  const now = Date.parse("2026-12-28T07:29:53+07:00");
  vi.setSystemTime(now);
  const store = new BotDatabase(":memory:");
  const rooms = ["101@g.us","102@g.us","103@g.us"];
  const sent: [string, number][] = [];
  const scheduler = new SchedulerService({
    store, tmpRoot: os.tmpdir(), logger: silentLogger,
    sendReminder: async ({ chatId, claim }) => {
      if (!claim()) return "skipped";
      sent.push([chatId, Date.now()-now]);
      return sent.length === 3 ? "rejected" : "accepted";
    },
  });
  try {
    for (const jid of rooms) store.addWhitelistedGroup({ jid, name: "test", addedBy: "owner" });
    store.createReminder({ userId:"101@lid", chatId: rooms[0]!, message: "restart", triggerAt: now+13000 });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    const cmd = createRemindCommand(store, ".", scheduler.notifyReminder);
    const replies: string[] = [];
    for (const [i, time] of ["07:20", "10s", "14s"].entries()) {
      await cmd.run(makeToolCtx(replies, { chatId: rooms[i]!, isGroup:true }), [time,"test"], time+" test");
    }
    expect(replies[0]).toContain("(besok)");
    expect(replies[1]).not.toContain("(besok)");
    await vi.advanceTimersByTimeAsync(9999);
    expect(sent).toEqual([]);
    await vi.advanceTimersByTimeAsync(4001);
    expect(sent).toEqual([[rooms[1],10000],[rooms[0],13000],[rooms[2],14000]]);
    await vi.advanceTimersByTimeAsync(14999);
    expect(sent).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent[3]).toEqual([rooms[2],29000]);
    await scheduler.stop();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await scheduler.stop();
    store.close();
    vi.useRealTimers();
  }
});
