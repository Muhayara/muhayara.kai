import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as system from "../../src/utils/system-info.js";
import { createInfoCommand } from "../../src/commands/general/info.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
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
    expect(out).toContain("```Performance```\nRAM Bot (RSS): `200.0 MiB`\n▰▰▱▱▱▱▱▱▱▱ 20% RAM server");
    expect(out).toContain("Heap: `40.0 / 100.0 MiB`\n████████░░░░░░░░░░░░ 40%");
    expect(out).toContain("Event Loop: `2.8 ms`\nRuntime: `Node.js v");
    expect(out).toContain("```Server```\nOS: `");
    expect(out).toContain("CPU: `AMD EPYC 7763`\nCore: `2 vCPU`");
    expect(out).toContain("RAM server: `400.0 / 1000.0 MiB`\n▰▰▰▰▱▱▱▱▱▱ 40%");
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

  it("Bot 2: reports current load in three groups, then returns to normal without a restart", async () => {
    const unit = 1024 ** 2;
    const snapshot = { ...await system.collectSystemSnapshot(), processCpuPercent: 0, eventLoopLagMs: 0 };
    vi.spyOn(system, "collectSystemSnapshot").mockResolvedValue(snapshot);
    const memory = { current: 750 * unit, inactive: 300 * unit, limit: 768 * unit };
    const queue = { name: "Media", queued: 0, running: 1, oldestMs: 60_000 };
    const load = { memory, queues: [queue], responseP95Ms: 0 };
    registry.register(createInfoCommand({
      botName: "Muhayara.Kai", prefixes: ["."], dmOnly: true, accessMode: "whitelist",
      ownersCount: 1, startedAtMs: Date.now(), registry, store: db, getLoad: () => load,
      getConnectionStatus: () => ({ connected: true, botUserJid: null, reconnectCount: 0 }),
    }));
    const router = new CommandRouter({ registry, store: db, accessMode: "whitelist", prefixes: ["."] });
    const groups = ["101@g.us", "102@g.us", "103@g.us"];
    for (const jid of groups) db.addWhitelistedGroup({ jid, addedBy: "owner", name: "test" });
    const check = async (level: string) => {
      await Promise.all(groups.map(async chatId => {
        const replies: string[] = [];
        await router.dispatch(buildMockCtx({ chatId, isGroup: true, text: ".info" }, replies));
        expect(replies[0]).toContain("> Performa: " + level);
      }));
    };
    await check("Normal");
    snapshot.processCpuPercent = 75;
    await check("Sedang");
    snapshot.processCpuPercent = 90;
    await check("Sibuk");
    snapshot.processCpuPercent = 0;
    memory.inactive = 0;
    await check("Sibuk");
    memory.current = 576 * unit;
    await check("Sedang");
    memory.current = 200 * unit;
    queue.queued = 1;
    await check("Sibuk");
    queue.oldestMs = 5000;
    await check("Sedang");
    queue.queued = 0;
    load.responseP95Ms = 5000;
    await check("Sibuk");
    load.responseP95Ms = 1500;
    await check("Sedang");
    load.responseP95Ms = 0;
    snapshot.eventLoopLagMs = 20;
    await check("Sedang");
    snapshot.eventLoopLagMs = 100;
    await check("Sibuk");
    snapshot.eventLoopLagMs = 0;
    await check("Normal");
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

it("forgets long uptime, weights each delay sample and includes the live second without consuming it", () => {
  const window = new system.RuntimeWindow();
  const at = 14 * 86_400_000;
  const idle = { at, cpuUs: 0, count: 50, meanNs: 20e6 };
  expect(window.read({ ...idle, count: 0, meanNs: NaN }, 2)).toEqual({ lagMs: undefined, cpuPercent: undefined });
  for (let i = -120; i <= 0; i++) window.push({ ...idle, at: at + i * 1000 });
  for (let i = 1; i <= 59; i++) {
    window.push({ at: at + i * 1000, cpuUs: i * 1_800_000, count: 8, meanNs: 125e6 });
  }
  const live = { at: at + 60_000, cpuUs: 108_000_000, count: 4, meanNs: 250e6 };
  const result = window.read(live, 2);
  expect(result.lagMs).toBeCloseTo(60_000 / (59 * 8 + 4) - 20);
  expect(result.cpuPercent).toBe(90);
  expect(window.read(live, 2)).toEqual(result);
  expect(window.read({ ...idle, at: at + 121_000 }, 2)).toEqual({ lagMs: 0, cpuPercent: undefined });
});

it("starts and stops the runtime sampler idempotently", () => {
  vi.useFakeTimers();
  try {
    system.startRuntimeMonitor();
    system.startRuntimeMonitor();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(65_000);
    system.stopRuntimeMonitor();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    system.stopRuntimeMonitor();
    vi.useRealTimers();
  }
});
