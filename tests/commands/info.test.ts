import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInfoCommand } from "../../src/commands/general/info.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { CommandRegistry } from "../../src/core/registry.js";
import type { BotContext } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("createInfoCommand (18-point locked specification)", () => {
  let db: BotDatabase;
  let registry: CommandRegistry;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    registry = new CommandRegistry();
    registry.register(pingCommand);
  });

  afterEach(() => {
    db.close();
  });

  function buildMockCtx(overrides: Partial<BotContext>, replies: string[]): BotContext {
    return {
      raw: { key: { id: "m1", remoteJid: "6281234567890@s.whatsapp.net", fromMe: false }, message: { conversation: "!info" } },
      msgId: "m1",
      chatId: "6281234567890@s.whatsapp.net",
      senderId: "6281234567890@s.whatsapp.net",
      senderPn: "6281234567890@s.whatsapp.net",
      senderLid: "998877@lid",
      pushName: "Kai",
      isGroup: false,
      isOwner: true,
      isWhitelisted: true,
      text: "!info",
      quoted: null,
      mentions: [],
      reply: async (text: string) => {
        replies.push(text);
        return "sent_info";
      },
      react: async () => {},
      sendMedia: async () => "sent_media",
      ...overrides,
    };
  }

  it("renders all 18 required sections for Owner/Whitelist and never exposes disk/storage info", async () => {
    db.addWhitelistedUser({
      pn: "628555666777@s.whatsapp.net",
      lid: "112233@lid",
      note: "Teman",
      addedBy: "6281234567890@s.whatsapp.net",
    });
    db.incrementCommandStat("ping");
    db.incrementCommandStat("ping");
    db.incrementCommandStat("help");

    const infoCmd = createInfoCommand({
      botName: "Muhayara.Kai",
      prefixes: [".", "!", "/"],
      dmOnly: true,
      accessMode: "whitelist",
      ownersCount: 1,
      startedAtMs: Date.now() - 125_000,
      registry,
      store: db,
      getConnectionStatus: () => ({
        connected: true,
        botUserJid: "6285926531245:1@s.whatsapp.net",
        reconnectCount: 2,
      }),
    });
    registry.register(infoCmd);

    const replies: string[] = [];
    const ctx = buildMockCtx({}, replies);
    await infoCmd.run(ctx, [], "");

    expect(replies).toHaveLength(1);
    const out = replies[0] ?? "";

    // 1. Nama Bot & Prefix Aktif
    expect(out).toContain("Muhayara.Kai");
    expect(out).toContain("`.`");
    // 2. Mode Chat & Akses
    expect(out).toMatch(/Personal \/ DM Only/i);
    expect(out).toMatch(/whitelist/i);
    // 3. Uptime Bot & Uptime Perangkat
    expect(out).toContain("Uptime Bot:");
    expect(out).toContain("Uptime Perangkat:");
    // 4. Status Koneksi + Reconnect
    expect(out).toMatch(/Terhubung.*6285926531245.*Reconnect: 2x/);
    // 5. Jumlah Command Terdaftar
    expect(out).toMatch(/Command Aktif: 2 perintah/);
    // 6. Top 5 Command Stats
    expect(out).toMatch(/1\. `\.ping` — 2x/);
    expect(out).toMatch(/2\. `\.help` — 1x/);
    // 7. Jumlah User & Mapping JID
    expect(out).toMatch(/1 Owner, 1 Whitelist/);
    expect(out).toMatch(/Mapping JID: 1 pasangan/);
    // 8-12. Runtime, RAM Bot, CPU Bot, Event Loop Lag, PID
    expect(out).toContain("Node.js");
    expect(out).toContain("PID:");
    expect(out).toMatch(/RAM Bot: RSS .* MB \| Heap .* MB/);
    expect(out).toMatch(/CPU Bot: .*s user \/ .*s sys/);
    expect(out).toMatch(/Event Loop Lag: .* ms/);
    // 13-17. Hostname, OS & Kernel, CPU Perangkat + Load Avg, RAM Perangkat, Baterai
    expect(out).toContain("Hostname:");
    expect(out).toContain("OS:");
    expect(out).toContain("CPU:");
    expect(out).toContain("Load Avg:");
    expect(out).toContain("RAM Perangkat:");
    expect(out).toContain("Baterai:");
    // 18. Identitas Pemanggil
    expect(out).toMatch(/Kai — Role: Owner \(via PN & LID\)/);

    // Forbidden: Storage / Disk
    expect(out).not.toMatch(/storage|sisa disk|kapasitas disk/i);
  });

  it("strictly blocks non-owner and non-whitelisted callers even if invoked directly", async () => {
    const infoCmd = createInfoCommand({
      botName: "Muhayara.Kai",
      prefixes: ["."],
      dmOnly: true,
      accessMode: "everyone",
      ownersCount: 1,
      startedAtMs: Date.now(),
      registry,
      store: db,
      getConnectionStatus: () => ({
        connected: true,
        botUserJid: "6285926531245@s.whatsapp.net",
        reconnectCount: 0,
      }),
    });

    const replies: string[] = [];
    const strangerCtx = buildMockCtx(
      {
        isOwner: false,
        isWhitelisted: false,
        pushName: "Stranger",
      },
      replies,
    );

    await infoCmd.run(strangerCtx, [], "");
    expect(replies).toHaveLength(0);
  });
});
