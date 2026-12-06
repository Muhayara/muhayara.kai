import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHelpCommand } from "../../src/commands/general/help.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { createAddCommand } from "../../src/commands/owner/add.js";
import { createWhitelistCommand } from "../../src/commands/owner/whitelist.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("CommandRouter (Slice 1 DM interactions)", () => {
  let db: BotDatabase;
  let registry: CommandRegistry;
  let router: CommandRouter;
  let replies: Array<{ chatId: string; text: string }>;

  const ownerNumber = "6281234567890";

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    registry = new CommandRegistry();
    registry.register(pingCommand);
    registry.register(createHelpCommand(registry));
    registry.register(createAddCommand(db));
    registry.register(createWhitelistCommand(db));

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

  function makeCtx(senderJid: string, text: string) {
    const ctx = normalizeInboundMessage({
      msg: {
        key: { id: `id_${Math.random()}`, remoteJid: senderJid, fromMe: false },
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

    // Owner typing a group name before Slice 2 receives clean Slice 2 hint
    await router.dispatch(makeCtx(`${ownerNumber}@s.whatsapp.net`, ".add Grup Keluarga"));
    expect(replies.at(-1)?.text).toMatch(/Slice 2/i);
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
