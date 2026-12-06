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
});
