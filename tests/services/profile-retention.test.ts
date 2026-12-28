import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { BotDatabase, CONTACT_NAME_PRIORITY, PROFILE_NAME_PRIORITY } from "../../src/services/db/store.js";

const day = 86_400_000;
const pn = "12345678@s.whatsapp.net", lid = "111@lid";

it("Bot 2: 1,000 identical name updates write just two profile rows, changes and daily refresh still work", () => {
  const root = mkdtempSync(join(tmpdir(), "wa-profile-"));
  const file = join(root, "test.db");
  const store = new BotDatabase(file);
  const observer = new DatabaseSync(file);
  vi.useFakeTimers();
  try {
    observer.exec(`CREATE TABLE changes_seen (kind TEXT);
      CREATE TRIGGER count_add AFTER INSERT ON profile_names BEGIN INSERT INTO changes_seen VALUES('add'); END;
      CREATE TRIGGER count_update AFTER UPDATE ON profile_names BEGIN INSERT INTO changes_seen VALUES('update'); END;`);
    const changes = () => observer.prepare("SELECT count(*) n FROM changes_seen").get()?.n;
    store.upsertJidMapping(lid, pn);
    for (let i = 0; i < 1000; i++) {
      vi.advanceTimersByTime(100);
      store.upsertProfileNames(i % 2 ? [pn, lid] : [lid, pn], "Same", PROFILE_NAME_PRIORITY);
    }
    expect(changes()).toBe(2);
    store.upsertProfileNames([pn, lid], "Fallback", CONTACT_NAME_PRIORITY);
    expect(changes()).toBe(2);
    store.upsertProfileName(lid, "New");
    expect(changes()).toBe(4);
    expect(store.getProfileName(pn)).toBe("New");
    vi.advanceTimersByTime(day);
    store.upsertProfileName(pn, "New");
    expect(changes()).toBe(6);
    expect(store.getProfileName(lid)).toBe("New");
  } finally {
    vi.useRealTimers();
    observer.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("prunes terminal reminders and stale profiles in bounded daily batches with active identities protected", () => {
  const root = mkdtempSync(join(tmpdir(), "wa-retention-"));
  const file = join(root, "test.db");
  const owner = "33333333@s.whatsapp.net";
  const store = new BotDatabase(file, undefined, { whitelist: true, isOwner: jid => jid === owner });
  const audit = new AuditService({ store });
  const observer = new DatabaseSync(file);
  vi.useFakeTimers();
  try {
    const now = Date.now();
    const stale = now - 181 * day;
    const count = (table: "profile_names" | "reminders") => observer.prepare("SELECT count(*) n FROM " + table).get()?.n;
    const groups = ["1@g.us", "2@g.us", "3@g.us"];
    for (const jid of groups) store.addWhitelistedGroup({ jid, name: "test", addedBy: "fixture" });
    store.addWhitelistedUser({ pn, lid, addedBy: "fixture" });
    store.upsertJidMapping("333@lid", owner);
    const create = (userId: string, chatId: string) => store.createReminder({ chatId, userId, triggerAt: stale, message: "test" });
    const pending = create("444@lid", groups[0]!);
    const waiting = create("555@lid", groups[1]!);
    store.updateReminderStatus(waiting.id, "unconfirmed");
    store.upsertJidMapping("444@lid", "44444444@s.whatsapp.net");
    store.upsertAiSession({ chatId: "666@lid", lastInteractionId: "test", model: "test" });
    const protectedIds = [pn, lid, owner, "333@lid", "444@lid", "44444444@s.whatsapp.net", "555@lid", "666@lid", ...groups];
    for (const id of protectedIds) store.upsertProfileName(id, "Keep");
    for (let i=0; i<225; i++) store.upsertProfileName("799" + i + "@lid", "Expired");
    observer.prepare("UPDATE profile_names SET updated_at=?").run(stale);
    store.upsertProfileName("888@lid", "Cutoff");
    observer.prepare("UPDATE profile_names SET updated_at=? WHERE jid='888@lid'").run(now - 180 * day);

    vi.setSystemTime(now - 31 * day);
    for (let i=0; i<501; i++) {
      const row = create("fixture", groups[i % 3]!);
      if (i % 3 === 0) {
        store.updateReminderStatus(row.id, "unconfirmed");
        store.settleReminder(row.id, "done");
      } else if (i % 3 === 1) store.updateReminderStatus(row.id, "missed");
      else store.cancelReminderById(row.id, "fixture");
    }
    vi.setSystemTime(now - 30 * day);
    store.updateReminderStatus(create("fixture", groups[0]!).id, "missed");
    vi.setSystemTime(now);
    // An old trigger time is not a reason to delete a reminder just cancelled.
    store.cancelReminderById(create("fixture", groups[2]!).id, "fixture");
    audit.startRetention();
    expect(count("reminders")).toBe(255);
    vi.advanceTimersByTime(25);
    expect(count("reminders")).toBe(5);
    vi.advanceTimersByTime(25);
    expect(count("reminders")).toBe(4);
    expect(count("profile_names") as number).toBeGreaterThan(100);
    store.upsertProfileName("79999@lid", "Recently changed");
    vi.advanceTimersByTime(100);
    expect(count("profile_names")).toBe(protectedIds.length + 2);
    expect(store.isReminderPending(pending.id)).toBe(true);
    expect(observer.prepare("SELECT status FROM reminders WHERE id=?").get(waiting.id)?.status).toBe("unconfirmed");
    for (const id of protectedIds) expect(store.getProfileName(id)).toBe("Keep");
    expect(store.getProfileName("888@lid")).toBe("Cutoff");
    vi.advanceTimersByTime(day);
    expect(count("reminders")).toBe(3);
    expect(store.getProfileName("888@lid")).toBeNull();
    expect(store.getProfileName("79999@lid")).toBe("Recently changed");
    expect(store.getPnForLid(lid)).toBe(pn);
  } finally {
    audit.stopRetention();
    vi.useRealTimers();
    observer.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps active and recently scheduled legacy reminders with no completion time", () => {
  const root = mkdtempSync(join(tmpdir(), "wa-legacy-"));
  const file = join(root, "test.db");
  const store = new BotDatabase(file);
  const db = new DatabaseSync(file);
  try {
    const now = Date.now();
    const insert = db.prepare(`INSERT INTO reminders(chat_id,user_id,message,trigger_at,created_at,status)
        VALUES('room','actor','fixture',?,?,?)`);
    for (const status of ["done","missed","cancelled","pending","unconfirmed"])
      insert.run(now - 31 * day, now - 40 * day, status);
    insert.run(now - 30 * day, now - 40 * day, "done");
    insert.run(now + day, now - 40 * day, "cancelled");
    expect(store.purgeInactiveData(now).next().done).toBe(true);
    expect(db.prepare("SELECT status FROM reminders ORDER BY id").all().map(row => row.status))
      .toEqual(["pending", "unconfirmed", "done", "cancelled"]);
  } finally {
    db.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
