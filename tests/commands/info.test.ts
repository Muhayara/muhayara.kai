import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as system from "../../src/utils/system-info.js";
import { createInfoCommand } from "../../src/commands/general/info.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { CommandRegistry } from "../../src/core/registry.js";
import type { BotContext } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";

describe("createInfoCommand", () => {
  let db: BotDatabase;
  let registry: CommandRegistry;

  beforeEach(() => {
    db = new BotDatabase(":memory:");
    registry = new CommandRegistry();
    registry.register(pingCommand);
  });

  afterEach(() => {
    vi.restoreAllMocks();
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

  it("renders the menu design with measured memory bars and no raw identifiers", async () => {
    const unit = 1024 ** 2;
    const snapshot = await system.collectSystemSnapshot();
    vi.spyOn(system, "collectSystemSnapshot").mockResolvedValue({
      ...snapshot, totalMemBytes: 1000 * unit, usedMemBytes: 400 * unit,
      botRssBytes: 200 * unit, botHeapUsedBytes: 40 * unit, botHeapTotalBytes: 100 * unit,
      eventLoopLagMs: 2.8, deviceUptimeMs: 18 * 86400000 + 7200000,
      cpuModel: "AMD EPYC 7763 64-Core Processor", cpuCores: 2, loadAvg: [0.12, 0.13, 0.1],
    });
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
        botUserJid: "12025550120:1@s.whatsapp.net",
        reconnectCount: 2,
      }),
    });
    registry.register(infoCmd);

    const replies: string[] = [];
    const ctx = buildMockCtx({}, replies);
    await infoCmd.run(ctx, [], "");

    expect(replies).toHaveLength(1);
    const out = replies[0] ?? "";

    expect(out).toMatch(/^✧```Muhayara.Kai```\n───────────────\nSelamat (pagi|siang|sore|malam), `Kai`\./);
    expect(out).toContain("> Status: Online\n> Performa: Normal\n> Uptime: 2 menit");
    expect(out).toContain("```Bot Information```\nNama: `Muhayara.Kai`\nPrefix: `.` `!` `/`");
    expect(out).toContain("Mode: `Whitelist`\nChat: `Personal`\nCommand: `2`\nReconnect: `2x`");
    expect(out).toContain("```Performance```\nRAM Bot: `200.0 MB`\n▰▰▱▱▱▱▱▱▱▱ 20% RAM server");
    expect(out).toContain("Heap: `40.0 / 100.0 MB`\n████████░░░░░░░░░░░░ 40%");
    expect(out).toContain("Event Loop: `2.8 ms`\nRuntime: `Node.js v");
    expect(out).toContain("```Server```\nOS: `");
    expect(out).toContain("CPU: `AMD EPYC 7763`\nCore: `2 vCPU`");
    expect(out).toContain("RAM: `400.0 / 1000.0 MB`\n▰▰▰▰▱▱▱▱▱▱ 40%");
    expect(out).toContain("Load: `0.12  0.13  0.10`\nUptime: `18 hari 2 jam`");
    expect(out).toContain("```Statistics```\nOwner: `1`\nWhitelist: `1`\nGroup: `0`\nJID Mapping: `1`");
    expect(out).toContain("```Top Commands```\n1. `.ping` — 2x\n2. `.help` — 1x");
    expect(out).toContain("```Your Profile```\nNama: `Kai`\nRole: `Owner`\nIdentity: `PN & LID`");
    expect(out.endsWith("⌕ `.help <perintah>`\n⌗ `.menu`\n\n© Muhayara.Kai")).toBe(true);
    expect(out).not.toMatch(/storage|disk|hostname|PID:|@lid|@s.whatsapp|\d{10,}/i);
  });

  it("matches menu visibility and handles empty history and unavailable totals", async () => {
    const snapshot = await system.collectSystemSnapshot();
    vi.spyOn(system, "collectSystemSnapshot").mockResolvedValue({
      ...snapshot, totalMemBytes: 0, botHeapTotalBytes: 0, eventLoopLagMs: 101,
    });
    registry.register({ ...pingCommand, name: "private", aliases: [], permission: "owner" });
    const cmd = createInfoCommand({
      botName: "Muhayara.Kai", prefixes: ["!"], dmOnly: false, accessMode: "whitelist",
      ownersCount: 1, startedAtMs: Date.now(), registry, store: db,
      getConnectionStatus: () => ({ connected: false, botUserJid: null, reconnectCount: 0 }),
    });
    const replies: string[] = [];
    await cmd.run(buildMockCtx({ isOwner: false, isGroup: true, senderPn: null, pushName: "Kai`\n*" }, replies), [], "");
    const out = replies[0] ?? "";
    expect(out).toContain("> Status: Offline\n> Performa: Sibuk");
    expect(out).toContain("Chat: `Personal & Group`\nCommand: `1`");
    expect(out).toContain("Belum ada riwayat perintah.");
    expect(out).toContain("Nama: `Kai`\nRole: `Whitelist`\nIdentity: `LID`");
    expect(out).toContain("Persentase tidak tersedia");
    expect(out).not.toMatch(/NaN|Infinity/);
    expect(out).toContain("⌗ `!menu`");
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
        botUserJid: "12025550120@s.whatsapp.net",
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
