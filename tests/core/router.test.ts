import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHelpCommand } from "../../src/commands/general/help.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { createAddCommand } from "../../src/commands/owner/add.js";
import { createWhitelistCommand } from "../../src/commands/owner/whitelist.js";
import type { ParticipatingGroupSummary } from "../../src/core/connection.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("CommandRouter (DM + Slice 2 Group Whitelist interactions)", () => {
  let db: BotDatabase;
  let registry: CommandRegistry;
  let router: CommandRouter;
  let replies: Array<{ chatId: string; text: string }>;
  let participatingGroups: ParticipatingGroupSummary[];

  const ownerNumber = "6281234567890";

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    participatingGroups = [
      { jid: "120363001111@g.us", subject: "Keluarga Besar", participantsCount: 24 },
      { jid: "120363002222@g.us", subject: "Tim NOC Pusat", participantsCount: 12 },
      { jid: "120363003333@g.us", subject: "Tim NOC Regional", participantsCount: 18 },
    ];

    const groupProviders = {
      listParticipatingGroups: async () => participatingGroups,
      getGroupSummary: async (groupJid: string) =>
        participatingGroups.find((g) => g.jid === groupJid) ?? null,
    };

    registry = new CommandRegistry();
    registry.register(pingCommand);
    registry.register(createHelpCommand(registry));
    registry.register(createAddCommand(db, undefined, undefined, ".", groupProviders));
    registry.register(createWhitelistCommand(db, undefined, undefined, ".", groupProviders));

    router = new CommandRouter({
      prefixes: [".", "!"],
      accessMode: "whitelist",
      registry,
      store: db,
    });

    replies = [];
  });

  afterEach(() => {
    db.close();
  });

  function makeCtx(senderJid: string, text: string, groupJid?: string) {
    const ctx = normalizeInboundMessage({
      msg: {
        key: {
          id: `id_${Math.random()}`,
          remoteJid: groupJid ?? senderJid,
          participant: groupJid ? senderJid : undefined,
          fromMe: false,
        },
        message: { conversation: text },
      },
      ownerNumbers: [ownerNumber],
      store: db,
      responder: {
        reply: async (chatId, replyText) => {
          replies.push({ chatId, text: replyText });
          return "sent_id";
        },
        react: async () => {},
      },
    });
    if (!ctx) throw new Error("Expected normalized context");
    return ctx;
  }

  it("reports receive-to-handler time independently of the WhatsApp timestamp", async () => {
    const ctx = makeCtx(`${ownerNumber}@s.whatsapp.net`, ".ping");
    const clock = vi.spyOn(performance, "now").mockReturnValue(1012.5);
    try {
      await router.dispatch({ ...ctx, receivedAtMonotonicMs: 1000 });
      expect(replies.at(-1)?.text).toContain("proses lokal sebelum balas: 12.5 ms");
    } finally {
      clock.mockRestore();
    }
  });

  it("ignores strangers in whitelist mode, allows Owner to add a friend via !wl, and then allows that friend to run !ping and !help", async () => {
    // 1. Stranger tries !ping -> silently ignored
    await router.dispatch(makeCtx("628555666777@s.whatsapp.net", "!ping"));
    expect(replies).toHaveLength(0);

    // 2. Owner adds friend via !wl add
    await router.dispatch(makeCtx(`${ownerNumber}@s.whatsapp.net`, "!wl add 628555666777 Teman dekat"));
    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toMatch(/628555666777/);

    // 3. Whitelisted friend now runs .ping -> gets reply
    await router.dispatch(makeCtx("628555666777@s.whatsapp.net", ".ping"));
    expect(replies.length).toBeGreaterThanOrEqual(2);
    expect(replies.some((r) => /pong/i.test(r.text))).toBe(true);

    // 4. Whitelisted friend tries owner-only !wl del -> denied politely
    const prevCount = replies.length;
    await router.dispatch(makeCtx("628555666777@s.whatsapp.net", "!wl del 628555666777"));
    expect(replies[prevCount]?.text).toMatch(/khusus owner/i);
  });

  it("allows Owner to whitelist numbers via .add (including 08xx and spaced +62 formats) and blocks non-owners", async () => {
    // Owner adds local 08xx number with note via .add
    await router.dispatch(makeCtx(`${ownerNumber}@s.whatsapp.net`, ".add 081299998888 Teman Kerja"));
    expect(replies.at(-1)?.text).toContain("6281299998888");
    expect(replies.at(-1)?.text).toContain("Teman Kerja");

    // Newly whitelisted user can now execute .ping
    await router.dispatch(makeCtx("6281299998888@s.whatsapp.net", ".ping"));
    expect(replies.at(-1)?.text).toMatch(/pong/i);

    // Non-owner whitelisted user cannot run .add
    await router.dispatch(makeCtx("6281299998888@s.whatsapp.net", ".add 628777666555"));
    expect(replies.at(-1)?.text).toMatch(/khusus owner/i);
  });

  it("supports Slice 2 group whitelist via .add <nama grup>, ambiguous match protection, in-group .add, .wl list, and .wl del", async () => {
    const ownerJid = `${ownerNumber}@s.whatsapp.net`;
    const memberJid = "628777111222@s.whatsapp.net";

    // 1. Ambiguous partial group query ("Tim NOC") lists candidates and does NOT auto-whitelist wrong group
    await router.dispatch(makeCtx(ownerJid, ".add Tim NOC"));
    expect(replies.at(-1)?.text).toContain("2 grup");
    expect(replies.at(-1)?.text).toContain("Tim NOC Pusat");
    expect(replies.at(-1)?.text).toContain("Tim NOC Regional");
    expect(db.listWhitelistedGroups()).toHaveLength(0);

    // 2. Unique partial/exact group query ("keluarga | Grup utama") adds group cleanly
    await router.dispatch(makeCtx(ownerJid, ".add keluarga | Grup utama"));
    expect(replies.at(-1)?.text).toContain("Keluarga Besar");
    expect(replies.at(-1)?.text).toContain("120363001111@g.us");
    expect(db.isGroupWhitelisted("120363001111@g.us")).toBe(true);

    // 3. Owner typing bare `.add` directly inside an unwhitelisted group bootstraps that group
    await router.dispatch(makeCtx(ownerJid, ".add", "120363002222@g.us"));
    expect(replies.at(-1)?.text).toContain("Tim NOC Pusat");
    expect(db.isGroupWhitelisted("120363002222@g.us")).toBe(true);

    // 4. Non-whitelisted member inside whitelisted group can run `.ping`, but is denied `.add`
    await router.dispatch(makeCtx(memberJid, ".ping", "120363001111@g.us"));
    expect(replies.at(-1)?.text).toMatch(/pong/i);

    await router.dispatch(makeCtx(memberJid, ".add Tim NOC Regional", "120363001111@g.us"));
    expect(replies.at(-1)?.text).toMatch(/khusus owner/i);
    expect(db.isGroupWhitelisted("120363003333@g.us")).toBe(false);

    // 5. `.wl list` displays whitelisted groups and `.wl del <nama grup>` removes group
    await router.dispatch(makeCtx(ownerJid, ".wl list"));
    expect(replies.at(-1)?.text).toContain("Keluarga Besar");
    expect(replies.at(-1)?.text).toContain("Tim NOC Pusat");

    await router.dispatch(makeCtx(ownerJid, ".wl del Keluarga Besar"));
    expect(replies.at(-1)?.text).toContain("dihapus");
    expect(db.isGroupWhitelisted("120363001111@g.us")).toBe(false);
  });

  it("rejects duplicate command aliases at registration time", () => {
    expect(() =>
      registry.register({
        name: "other",
        aliases: ["ping"],
        category: "general",
        description: "Duplicate alias",
        async run() {},
      }),
    ).toThrow(/duplicate/i);
  });
});
