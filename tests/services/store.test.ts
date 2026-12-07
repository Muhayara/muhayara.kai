import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotDatabase } from "../../src/services/db/store.js";

describe("BotDatabase (:memory:)", () => {
  let db: BotDatabase;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  it("stores and resolves LID <-> PN mappings bidirectionally", () => {
    db.upsertJidMapping("99887766@lid", "6281234567890@s.whatsapp.net");

    expect(db.getPnForLid("99887766@lid")).toBe("6281234567890@s.whatsapp.net");
    expect(db.getLidForPn("6281234567890@s.whatsapp.net")).toBe("99887766@lid");
  });

  it("manages whitelisted users and matches by either PN or LID", () => {
    db.addWhitelistedUser({
      pn: "628111222333@s.whatsapp.net",
      lid: null,
      note: "Teman kampus",
      addedBy: "6281234567890@s.whatsapp.net",
    });

    expect(db.isUserWhitelisted({ pn: "628111222333@s.whatsapp.net" })).toBe(true);
    expect(db.isUserWhitelisted({ lid: "55443322@lid" })).toBe(false);

    db.updateWhitelistedUserLid("628111222333@s.whatsapp.net", "55443322@lid");
    expect(db.isUserWhitelisted({ lid: "55443322@lid" })).toBe(true);

    const list = db.listWhitelistedUsers();
    expect(list).toHaveLength(1);
    expect(list[0]?.note).toBe("Teman kampus");

    expect(db.removeWhitelistedUser("628111222333")).toBe(true);
    expect(db.isUserWhitelisted({ pn: "628111222333@s.whatsapp.net" })).toBe(false);
  });

  it("tracks command execution counters atomically", () => {
    db.incrementCommandStat("ping");
    db.incrementCommandStat("ping");

    const stats = db.getCommandStats();
    expect(stats).toEqual([expect.objectContaining({ command: "ping", count: 2 })]);
  });

  it("manages whitelisted groups (Slice 2) including exact, unique-partial, ambiguous, and JID removals", () => {
    const saved1 = db.addWhitelistedGroup({
      jid: "120363001111@g.us",
      name: "Keluarga Besar",
      note: "Grup utama",
      addedBy: "6281234567890@s.whatsapp.net",
    });
    expect(saved1.name).toBe("Keluarga Besar");
    expect(db.isGroupWhitelisted("120363001111@g.us")).toBe(true);
    expect(db.isGroupWhitelisted("120363009999@g.us")).toBe(false);

    db.addWhitelistedGroup({
      jid: "120363002222@g.us",
      name: "Tim NOC Pusat",
      addedBy: "6281234567890@s.whatsapp.net",
    });
    db.addWhitelistedGroup({
      jid: "120363003333@g.us",
      name: "Tim NOC Cabang",
      addedBy: "6281234567890@s.whatsapp.net",
    });

    db.updateWhitelistedGroupName("120363001111@g.us", "Keluarga Besar Bahagia");
    expect(db.listWhitelistedGroups().find((g) => g.jid === "120363001111@g.us")?.name).toBe(
      "Keluarga Besar Bahagia",
    );
    expect(db.checkIntegrity().tableCounts.whitelistedGroups).toBe(3);

    // Ambiguous partial match ("Tim NOC" matches 2 groups) -> must NOT delete either
    const amb = db.removeWhitelistedGroup("tim noc");
    expect(amb.removed).toBeNull();
    expect(amb.ambiguous).toHaveLength(2);
    expect(db.listWhitelistedGroups()).toHaveLength(3);

    // Unique partial match ("Bahagia" matches 1 group) -> deletes cleanly
    const partialDel = db.removeWhitelistedGroup("bahagia");
    expect(partialDel.removed?.jid).toBe("120363001111@g.us");
    expect(db.isGroupWhitelisted("120363001111@g.us")).toBe(false);

    // Exact match -> deletes cleanly
    const exactDel = db.removeWhitelistedGroup("Tim NOC Pusat");
    expect(exactDel.removed?.jid).toBe("120363002222@g.us");

    // Explicit JID removal -> deletes cleanly
    const jidDel = db.removeWhitelistedGroup("120363003333@g.us");
    expect(jidDel.removed?.name).toBe("Tim NOC Cabang");
    expect(db.listWhitelistedGroups()).toHaveLength(0);
  });
});
