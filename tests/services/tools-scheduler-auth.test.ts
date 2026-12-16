import type { WASocket } from "@whiskeysockets/baileys";
import { Sender } from "../../src/core/sender.js";
import { IntakeFilter } from "../../src/core/intake.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proto, useMultiFileAuthState } from "@whiskeysockets/baileys";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCalcCommand, evaluateSafeMathExpression } from "../../src/commands/tools/calc.js";
import { createRemindCommand } from "../../src/commands/tools/remind.js";
import { createTranslateCommand } from "../../src/commands/tools/translate.js";
import { hasEstablishedWaSession } from "../../src/core/auth/multifile-auth-provider.js";
import {
  migrateMultiFileAuthToSqlite,
  SqliteAuthProvider,
} from "../../src/core/auth/sqlite-auth-provider.js";
import type { BotContext } from "../../src/core/types.js";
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
      sendReminder: ({ chatId, text, mentions, canSend }) =>
        sender.replyWithMentions(chatId, text, mentions ?? [], undefined, canSend),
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
    expect(db.updateReminderStatus(due.id, "done")).toBe(false);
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
      sendReminder: async ({ chatId }) => {
        calls.push(chatId);
        db.cancelReminderById(cancelled.id, userId);
        return "sent";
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
      sendReminder: async () => messageId,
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
          delivered.push(payload);
          return "sent-id";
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
