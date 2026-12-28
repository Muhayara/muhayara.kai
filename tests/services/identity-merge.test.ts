import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { createMystatsCommand } from "../../src/commands/downloader/mystats.js";
import { createRemindCommand } from "../../src/commands/tools/remind.js";
import type { BotContext } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";

const lid = "101@lid", pn = "12345678@s.whatsapp.net", other = "202@lid";
const rooms = ["1@g.us", "2@g.us", "3@g.us"];

it("Bot 2: unifies download counts and reminder ownership across three groups without moving destinations", async () => {
  const db = new BotDatabase(":memory:");
  try {
    const reminders = rooms.map((chatId, i) => {
      db.addWhitelistedGroup({ jid: chatId, name: "Test", addedBy: "test" });
      return db.createReminder({ userId: i ? lid : pn, chatId, triggerAt: 10 + i, message: "fixture" });
    });
    const dm = db.createReminder({ userId: lid, chatId: lid, triggerAt: 13, message: "direct" });
    const pending = db.createReminder({ userId: lid, chatId: rooms[0]!, triggerAt: 14, message: "waiting" });
    db.updateReminderStatus(pending.id, "unconfirmed");
    db.incrementDownloadStat(lid, "yt");
    db.incrementDownloadStat(pn, "yt");
    db.incrementDownloadStat(lid, "ig");
    db.incrementDownloadStat(other, "fb");
    db.upsertJidMapping(lid, pn);
    db.upsertJidMapping(lid, pn);
    db.incrementDownloadStat(lid, "yt"); // download started before linking
    expect(db.getUserDownloadStats(pn).map(r => [r.platform, r.count])).toEqual([["yt", 3], ["ig", 1]]);
    expect(db.getUserDownloadStats(lid)).toEqual(db.getUserDownloadStats(pn));
    expect(db.getUserDownloadStats(other)).toHaveLength(1);
    expect(db.listPendingRemindersForUser(pn).map(r => r.chatId)).toEqual([...rooms, lid]);
    expect(db.listDuePendingReminders(20).map(r => r.userId)).toEqual([pn, pn, pn, pn]);
    expect(db.settleReminder(pending.id, "pending")).toBe(true);
    expect(db.cancelReminderById(pending.id, other)).toBe(false);
    expect(db.cancelReminderById(dm.id, pn, { group: rooms[0] })).toBe(false);
    expect(db.cancelReminderById(reminders[1]!.id, pn, { group: rooms[0] })).toBe(false);
    expect(db.cancelReminderById(reminders[1]!.id, pn, { group: rooms[1] })).toBe(true);
    expect(db.cancelReminderById(reminders[2]!.id, lid, { group: rooms[2] })).toBe(true);
    for (let i = 0; i < 7; i++) db.createReminder({ chatId: rooms[2]!, userId: lid, triggerAt: 100+i, message: "third" });
    const replies: string[] = [];
    const ctx = { chatId: rooms[0], senderId: pn, isGroup: true, pushName: "Test",
      reply: async (s: string) => { replies.push(s); return "ok"; } } as BotContext;
    await createMystatsCommand(db, "Test", ".").run(ctx, [], "");
    expect(replies[0]).toContain("Total: 4 unduhan");
    const cmd = createRemindCommand(db);
    await cmd.run(ctx, ["list"], "list");
    expect(replies[1]).toContain("fixture");
    expect(replies[1]).not.toMatch(/direct|third/);
    await cmd.run(ctx, ["10m","extra"], "10m extra");
    expect(replies[2]).toContain("maksimal 10");
    expect(db.countPendingRemindersForUser(lid)).toBe(10);
    expect(db.countPendingRemindersForUser(other)).toBe(0);
  } finally { db.close(); }
});

it("repairs legacy owners once across restarts and rolls back an interrupted link", () => {
  const dir = mkdtempSync(join(tmpdir(), "wa-link-"));
  const file = join(dir, "bot.db");
  try {
    new BotDatabase(file).close();
    const raw = new DatabaseSync(file);
    try {
      raw.prepare("INSERT INTO jid_mappings VALUES(?,?,1)").run(lid, pn);
      const stat = raw.prepare("INSERT INTO download_stats VALUES(?,'yt',?,?)");
      stat.run(lid, 2, 30);
      stat.run(pn, 3, 10);
      raw.prepare("INSERT INTO reminders(chat_id,user_id,message,trigger_at,created_at) VALUES(?,?,'old',20,1)").run(lid,lid);
      raw.exec("CREATE TRIGGER fail_merge BEFORE UPDATE OF user_id ON reminders WHEN OLD.message='rollback' BEGIN SELECT RAISE(ABORT,'rollback fixture'); END");
      raw.exec("CREATE TRIGGER redundant_write BEFORE UPDATE ON jid_mappings WHEN OLD.pn=NEW.pn BEGIN SELECT RAISE(ABORT,'redundant write'); END");
    } finally { raw.close(); }
    for (let i = 0; i < 2; i++) {
      const db = new BotDatabase(file);
      try {
        db.upsertJidMapping(lid, pn);
        expect(db.getUserDownloadStats(pn)).toEqual([{ platform: "yt", count: 5, lastUsedAt: 30 }]);
        expect(db.listPendingRemindersForUser(pn)).toMatchObject([{ chatId: lid, userId: pn }]);
      } finally { db.close(); }
    }
    const db = new BotDatabase(file);
    try {
      db.incrementDownloadStat(other, "yt");
      db.createReminder({ chatId: rooms[0]!, userId: other, triggerAt: 20, message: "rollback" });
      expect(() => db.upsertJidMapping(other, pn)).toThrow("rollback fixture");
      expect(() => db.addWhitelistedUser({ pn, lid: other, addedBy: "test" })).toThrow("rollback fixture");
      expect(db.listWhitelistedUsers()).toEqual([]);
      expect(db.getPnForLid(other)).toBeNull();
      expect(db.countPendingRemindersForUser(other)).toBe(1);
      expect(db.getUserDownloadStats(other)[0]?.count).toBe(1);
      expect(db.getUserDownloadStats(pn)[0]?.count).toBe(5);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
