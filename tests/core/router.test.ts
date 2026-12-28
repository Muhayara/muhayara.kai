import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { createHealthCommand } from "../../src/commands/owner/health.js";
import type { HealthService } from "../../src/services/health/health-service.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHelpCommand } from "../../src/commands/general/help.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { createAddCommand } from "../../src/commands/owner/add.js";
import { createBlacklistCommand } from "../../src/commands/owner/blacklist.js";
import { createWhitelistCommand } from "../../src/commands/owner/whitelist.js";
import { parseEnv } from "../../src/config/env.js";
import type { ParticipatingGroupSummary } from "../../src/core/connection.js";
import { IntakeFilter } from "../../src/core/intake.js";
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

  it("Bot 2: three groups can ping during a 5,000-row export without shifting the selected IDs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-ping-export-"));
    try {
      const destPath = path.join(root, "audit.csv");
      const audit = new AuditService({ store: db });
      for (let i = 1; i <= 5001; i++) {
        db.insertAuditLog({ tsMs: 12345, actorId: "fixture", actorName: "=formula", action: "COMMAND",
          status: "ok", target: ".ping", detailJson: '{"token":"private"}' });
      }
      for (const group of participatingGroups) db.addWhitelistedGroup({ jid: group.jid, name: "fixture", addedBy: "test" });
      let finished = false;
      const writing = audit.exportCsvToFile({ destPath, maxRows: 6000, filter: { actions: ["COMMAND"] } })
        .finally(() => { finished = true; });
      // Wait until multiple batches have actually reached disk.
      while (!finished && (!fs.existsSync(destPath) || fs.statSync(destPath).size < 16000))
        await new Promise<void>(resolve => setImmediate(resolve));
      const duringExport = !finished;
      db.insertAuditLog({ tsMs: 12345, actorId: "concurrent", action: "COMMAND", status: "ok" });
      await Promise.all(participatingGroups.map((group, i) =>
        router.dispatch(makeCtx("8000000" + i + "@s.whatsapp.net", ".ping", group.jid))));
      const responsive = !finished;
      expect(await writing).toEqual({ rowCount: 5000, totalMatched: 5001 });
      expect(duringExport && responsive).toBe(true);
      expect(replies.filter(r => r.text.includes("Pong"))).toHaveLength(3);
      const csv = fs.readFileSync(destPath, "utf8");
      expect(csv.startsWith("\uFEFFid,timestamp_wib,timestamp_iso,")).toBe(true);
      expect(csv).not.toMatch(/private|concurrent/);
      expect(csv).toContain(`"'=formula"`);
      expect(csv.trimEnd().split("\n").slice(1).map(line => Number(line.split('"')[1])))
        .toEqual(Array.from({ length: 5000 }, (_, i) => 5001 - i));
      expect(fs.statSync(destPath).mode & 0o777).toBe(0o600);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("rejects outgoing Owner commands to other DMs before preflight and accepts an incoming Owner LID", async () => {
    const backupReport = vi.fn(async () => "private report");
    registry.register(createHealthCommand({ backupReport } as unknown as HealthService, undefined, ".", router.perf));
    const run = vi.fn(async () => {});
    for (const name of ["logs", "logexport", "backup", "errors"]) {
      registry.register({ ...pingCommand, aliases: [], name, permission: "owner", run });
    }
    for (const text of [".hc backup", ".logs", ".logexport", ".backup", ".errors", ".wl list", ".add 123456789"]) {
      const outgoing = normalizeInboundMessage({
        msg: { key: { id: "outgoing", remoteJid: "111@lid", fromMe: true }, message: { conversation: text } },
        botSelfJid: "22222222@s.whatsapp.net", ownerNumbers: [ownerNumber], store: db,
        responder: {
          reply: async (chatId, value) => { replies.push({ chatId, text: value }); return "id"; },
          react: async () => {},
        },
      })!;
      expect(outgoing.isOwner).toBe(true);
      await router.dispatch(outgoing);
    }
    expect(replies).toEqual([]);
    expect(db.listWhitelistedUsers()).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    expect(backupReport).not.toHaveBeenCalled();
    db.upsertJidMapping("111@lid", ownerNumber);
    const stale = makeCtx("111@lid", ".hc backup");
    db.upsertJidMapping("111@lid", "33333333");
    expect(makeCtx("111@lid", ".hc backup").isOwner).toBe(false);
    await router.dispatch(stale);
    expect(backupReport).not.toHaveBeenCalled();
    db.upsertJidMapping("444@lid", ownerNumber);
    await router.dispatch(makeCtx("444@lid", ".hc backup"));
    expect(replies).toEqual([{ chatId: "444@lid", text: "private report" }]);
  });

  it("guards resources for owners and blocks unavailable tools before command I/O", async () => {
    const resourceReport = vi.fn(async () => "RAM layanan");
    const backupReport = vi.fn(async () => "Backup lokal");
    const deliveryReport = vi.fn(() => "ACK tertunda");
    registry.register(createHealthCommand({ backupReport, resourceReport, deliveryReport } as unknown as HealthService, undefined, ".", router.perf));
    await router.dispatch({ ...makeCtx("guest@s.whatsapp.net", ".health backup"), isWhitelisted: true });
    expect(backupReport).not.toHaveBeenCalled();
    await router.dispatch(makeCtx(ownerNumber + "@s.whatsapp.net", ".hc backup"));
    expect(replies.at(-1)?.text).toBe("Backup lokal");
    await router.dispatch({ ...makeCtx("guest@s.whatsapp.net", ".hc resources"), isWhitelisted: true });
    expect(resourceReport).not.toHaveBeenCalled();
    expect(deliveryReport).not.toHaveBeenCalled();
    await router.dispatch(makeCtx(ownerNumber + "@s.whatsapp.net", ".health resources"));
    expect(replies.at(-1)?.text).toContain("RAM layanan");
    expect(replies.at(-1)?.text).toContain("ACK tertunda");
    const run = vi.fn(async () => {});
    registry.register({ ...pingCommand, name: "compresspdf", aliases: [], run });
    const guarded = new CommandRouter({ prefixes: ["."], registry, store: db, accessMode: "whitelist",
      preflight: async () => "PDF belum siap" });
    await guarded.dispatch(makeCtx(ownerNumber + "@s.whatsapp.net", ".compresspdf"));
    expect(run).not.toHaveBeenCalled();
    expect(replies.at(-1)?.text).toBe("PDF belum siap");
    expect(JSON.stringify(db.getCommandStats())).not.toContain("compresspdf");
  });

  it("denies all health aliases and cleanup in groups before touching services", async () => {
    const cleanTemp = vi.fn(() => ({deletedFiles:0, freedBytes:0}));
    const report = vi.fn(() => "private");
    registry.register(createHealthCommand({cleanTemp} as unknown as HealthService, undefined, ".", router.perf, undefined, report, report));
    for (const {jid} of participatingGroups) {
      db.addWhitelistedGroup({jid,name:"test",addedBy:"owner"});
      for (const text of [".health", ".hc resources", ".doctor quota", ".cekbot perf", ".health provider",
          ".health backup", ".hc clean all", ".doctor sweep", ".cekbot bersih"]) {
        await router.dispatch({...makeCtx(ownerNumber+"@s.whatsapp.net",text),chatId:jid,isGroup:true});
        expect(replies.at(-1)?.text).toContain("DM Owner");
      }
    }
    expect(report).not.toHaveBeenCalled();
    expect(cleanTemp).not.toHaveBeenCalled();
    expect(db.getCommandStats()).toEqual([]);
    await router.dispatch(makeCtx(ownerNumber+"@s.whatsapp.net",".hc clean all"));
    expect(cleanTemp).toHaveBeenCalledOnce();
  });

  it("only shows project quota to the Owner", async () => {
    const report = vi.fn(() => router.quota.report());
    registry.register(createHealthCommand({} as HealthService, undefined, ".", router.perf, undefined, undefined, report));
    await router.dispatch({ ...makeCtx("other@s.whatsapp.net", ".hc quota"), isWhitelisted: true });
    expect(report).not.toHaveBeenCalled();
    await router.dispatch(makeCtx(ownerNumber + "@s.whatsapp.net", ".health quota"));
    expect(report).toHaveBeenCalledOnce();
    expect(replies.at(-1)?.text).toContain("CloudConvert 0/∞");
  });

  it("only builds the provider report for the owner, including health aliases", async () => {
    const report = vi.fn(() => "Provider downloader");
    registry.register(createHealthCommand({} as HealthService, undefined, ".", router.perf, undefined, report));
    const guest = makeCtx("10000001@s.whatsapp.net", ".hc provider");
    await router.dispatch({ ...guest, isWhitelisted: true });
    expect(report).not.toHaveBeenCalled();
    await router.dispatch(makeCtx(ownerNumber + "@s.whatsapp.net", ".health provider"));
    expect(report).toHaveBeenCalledTimes(1);
    expect(replies.at(-1)?.text).toBe("Provider downloader");
  });

  it("restricts perf details to the owner and resolves aliases without echoing input", async () => {
    registry.register(createHealthCommand({} as HealthService, undefined, ".", router.perf, alias => registry.get(alias)?.name));
    const owner = ownerNumber + "@s.whatsapp.net";
    await router.dispatch(makeCtx(owner, ".p secret"));
    await router.dispatch(makeCtx(owner, ".health perf .p"));
    expect(replies.at(-1)?.text).toContain("*.ping*");
    expect(replies.at(-1)?.text).not.toContain("secret");
    const guest = makeCtx("10000001@s.whatsapp.net", ".health perf");
    replies.length = 0;
    await router.dispatch({ ...guest, isWhitelisted: true });
    expect(replies.some(r => r.text.includes("Performa perintah"))).toBe(false);
  });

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

  it("only allows bare .add in unlisted groups and redirects sensitive owner controls to DM", async () => {
    const owner = ownerNumber + "@s.whatsapp.net";
    db.upsertJidMapping("101@lid", owner);
    db.addWhitelistedUser({ pn: "123456789", note: "secret-note", addedBy: owner });
    const [a,b,c] = participatingGroups.map(g => g.jid) as [string,string,string];
    for (const chat of [a,b]) await router.dispatch(makeCtx(owner, ".add", chat));
    replies.length = 0;
    for (const sender of [owner, "101@lid"]) {
      for (const text of [".wl list", "!whitelist ls", ".add Tim NOC", ".wl del Keluarga Besar"]) {
        await router.dispatch(makeCtx(sender, text, c));
        await router.dispatch(makeCtx(sender, text, a));
      }
    }
    expect(replies).toHaveLength(8);
    expect(replies.every(r => r.chatId === a && r.text.includes("DM Owner"))).toBe(true);
    expect(db.listWhitelistedGroups()).toHaveLength(2);
    await router.dispatch(makeCtx(owner, ".wl list"));
    expect(replies.at(-1)?.text).toContain("secret-note");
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

  it("supports ACCESS_MODE=self (fromMe anywhere, silent ignore for others) and ENABLED_COMMANDS filtering", async () => {
    const env = parseEnv({
      ACCESS_MODE: "self",
      ENABLED_COMMANDS: ".s, sa, sac, smeme, qc, help, rvo",
    });
    expect(env.accessMode).toBe("self");
    expect(env.ownerNumbers).toEqual([]);
    expect(env.enabledCommands).toEqual(["s", "sa", "sac", "smeme", "qc", "help", "rvo"]);

    // CommandRegistry filters by primary name OR alias
    const filteredReg = new CommandRegistry({ enabledCommands: env.enabledCommands });
    const makeDummy = (name: string, aliases: string[] = []) => ({
      name,
      aliases,
      category: "media" as const,
      description: name,
      async run(ctx: { reply(t: string): Promise<string | undefined> }) {
        await ctx.reply(`ran:${name}`);
      },
    });
    filteredReg.register(makeDummy("s"));
    filteredReg.register(makeDummy("ssound", ["sa"]));
    filteredReg.register(makeDummy("ssoundc", ["sac"]));
    filteredReg.register(makeDummy("smeme"));
    filteredReg.register(makeDummy("qc"));
    filteredReg.register(makeDummy("rvo"));
    filteredReg.register(makeDummy("kick"));
    filteredReg.register(makeDummy("dl"));
    filteredReg.register(createHelpCommand(filteredReg, { defaultPrefix: "." }));

    expect(filteredReg.listAll().map((c) => c.name).sort()).toEqual([
      "help",
      "qc",
      "rvo",
      "s",
      "smeme",
      "ssound",
      "ssoundc",
    ]);
    expect(filteredReg.get("sa")?.name).toBe("ssound");
    expect(filteredReg.get("sac")?.name).toBe("ssoundc");
    expect(filteredReg.get("kick")).toBeUndefined();
    expect(filteredReg.get("dl")).toBeUndefined();

    // IntakeFilter selfOnly: accepts fromMe=true anywhere (including unwhitelisted group), rejects others & bot self_echo
    const nowSec = Math.floor(Date.now() / 1000);
    const selfIntake = new IntakeFilter({ dmOnly: true, selfOnly: true, botStartedAtMs: Date.now() - 5_000 });
    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "SELF_GRP_1", remoteJid: "120363999999@g.us", fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".s" },
        },
      }),
    ).toEqual({ ok: true });

    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "OTHER_1", remoteJid: "628999888777@s.whatsapp.net", fromMe: false },
          messageTimestamp: nowSec,
          message: { conversation: ".s" },
        },
      }),
    ).toEqual({ ok: false, reason: "not_self" });

    selfIntake.markBotSent("BOT_REPLY_1", "120363999999@g.us");
    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "BOT_REPLY_1", remoteJid: "120363999999@g.us", fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".s" },
        },
      }),
    ).toEqual({ ok: false, reason: "self_echo" });

    // Router in self mode: executes fromMe=true, silently ignores fromMe=false
    const selfReplies: string[] = [];
    const selfRouter = new CommandRouter({
      prefixes: ["."],
      accessMode: "self",
      registry: filteredReg,
      store: db,
    });
    const buildCtx = (fromMe: boolean, text: string) =>
      normalizeInboundMessage({
        msg: {
          key: {
            id: `M_${fromMe}_${text}`,
            remoteJid: "120363999999@g.us",
            participant: "628555444333@s.whatsapp.net",
            fromMe,
          },
          message: { conversation: text },
        },
        ownerNumbers: [],
        store: db,
        responder: {
          reply: async (_cid, t) => {
            selfReplies.push(t);
            return "r";
          },
          react: async () => {},
        },
      })!;

    await selfRouter.dispatch(buildCtx(false, ".sa"));
    expect(selfReplies).toHaveLength(0);

    await selfRouter.dispatch(buildCtx(true, ".sa"));
    expect(selfReplies).toEqual(["ran:ssound"]);

    // Disabled command (.dl) produces no reply even from self
    await selfRouter.dispatch(buildCtx(true, ".dl https://example.com"));
    expect(selfReplies).toHaveLength(1);
  });

  it("supports group blacklist in ACCESS_MODE=self (.bl/.unbl + BLACKLISTED_GROUPS) so Bot #3 stays silent in main-bot groups", async () => {
    const mainBotGroup = "100000000000021@g.us";
    const otherGroup = "120363999999@g.us";
    const envGroup = "100000000000023@g.us";

    const env = parseEnv({
      ACCESS_MODE: "self",
      ENABLED_COMMANDS: "s,sa,sac,smeme,qc,qct,bl,help",
      BLACKLISTED_GROUPS: `${envGroup}, invalid-id`,
    });
    expect(env.blacklistedGroups).toEqual([envGroup]);

    const envSet = new Set(env.blacklistedGroups ?? []);
    const selfIntake = new IntakeFilter({
      dmOnly: false,
      selfOnly: true,
      botStartedAtMs: Date.now() - 5_000,
      isGroupBlacklisted: (jid) => envSet.has(jid) || db.isGroupBlacklisted(jid),
      canBypassBlacklistedGroup: (msg) => {
        const text = (msg.message?.conversation as string | undefined)?.trim() ?? "";
        return text.startsWith(".unbl") || text.startsWith(".bl del");
      },
    });

    const blCmd = createBlacklistCommand({
      store: db,
      envBlacklistedGroups: env.blacklistedGroups ?? [],
      defaultPrefix: ".",
      groupProviders: {
        listParticipatingGroups: async () => [
          { jid: mainBotGroup, subject: "Muhayara Corp", participantsCount: 6 },
          { jid: otherGroup, subject: "Grup Santai", participantsCount: 4 },
        ],
        getGroupSummary: async (jid) =>
          jid === mainBotGroup
            ? { jid: mainBotGroup, subject: "Muhayara Corp", participantsCount: 6 }
            : null,
      },
    });

    const blReplies: string[] = [];
    const makeCtx = (remoteJid: string, text: string) =>
      normalizeInboundMessage({
        msg: {
          key: { id: `BL_${Math.random()}`, remoteJid, fromMe: true },
          pushName: "$nurhafizh",
          message: { conversation: text },
        },
        ownerNumbers: [],
        store: db,
        responder: {
          reply: async (_cid, t) => {
            blReplies.push(t);
            return "r";
          },
          react: async () => {},
        },
      })!;

    // 1. Ketik `.bl` langsung di grup Muhayara Corp -> masuk blacklist
    await blCmd.run(makeCtx(mainBotGroup, ".bl"), [], "");
    expect(db.isGroupBlacklisted(mainBotGroup)).toBe(true);
    expect(blReplies.at(-1)).toContain("Muhayara Corp");

    // 2. Setelah di-blacklist, perintah `.s` di Muhayara Corp & envGroup diblokir senyap oleh IntakeFilter
    const nowSec = Math.floor(Date.now() / 1000);
    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "BLK_1", remoteJid: mainBotGroup, fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".s" },
        },
      }),
    ).toEqual({ ok: false, reason: "group_blacklisted" });

    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "BLK_ENV_1", remoteJid: envGroup, fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".qc" },
        },
      }),
    ).toEqual({ ok: false, reason: "group_blacklisted" });

    // 3. Grup lain tetap diterima normal, dan `.unbl` di grup ter-blacklist tetap boleh lewat
    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "ALLOW_OTHER_1", remoteJid: otherGroup, fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".s" },
        },
      }),
    ).toEqual({ ok: true });

    expect(
      selfIntake.accept({
        upsertType: "notify",
        msg: {
          key: { id: "UNBL_1", remoteJid: mainBotGroup, fromMe: true },
          messageTimestamp: nowSec,
          message: { conversation: ".unbl" },
        },
      }),
    ).toEqual({ ok: true });

    // 4. `.bl list` dari Self-DM menampilkan kedua grup (DB + env), lalu `.bl del 1` menghapus Muhayara Corp
    const dmJid = "12025550110@s.whatsapp.net";
    await blCmd.run(makeCtx(dmJid, ".bl list"), ["list"], "list");
    expect(blReplies.at(-1)).toContain("Muhayara Corp");
    expect(blReplies.at(-1)).toContain(envGroup);

    await blCmd.run(makeCtx(dmJid, ".bl del 1"), ["del", "1"], "del 1");
    expect(db.isGroupBlacklisted(mainBotGroup)).toBe(false);
    expect(blReplies.at(-1)).toContain("dihapus dari blacklist");
  });
});
