import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ConnectionManager } from "../../src/core/connection.js";
import { IncidentJournal } from "../../src/services/health/incidents.js";
import { createRemindCommand } from "../../src/commands/tools/remind.js";
import { pingCommand } from "../../src/commands/general/ping.js";
import { createAddMemberCommand } from "../../src/commands/group/addmember.js";
import { createAntilinkCommand } from "../../src/commands/group/antilink.js";
import { createDelCommand } from "../../src/commands/group/del.js";
import { createDemoteCommand } from "../../src/commands/group/demote.js";
import { createGoodbyeCommand } from "../../src/commands/group/goodbye.js";
import { createGroupSettingCommand } from "../../src/commands/group/group.js";
import { createGroupInfoCommand } from "../../src/commands/group/groupinfo.js";
import { createHidetagCommand } from "../../src/commands/group/hidetag.js";
import { createKickCommand } from "../../src/commands/group/kick.js";
import { createLinkGrupCommand } from "../../src/commands/group/linkgrup.js";
import { createMuteCommand } from "../../src/commands/group/mute.js";
import { createPromoteCommand } from "../../src/commands/group/promote.js";
import { createRevokeLinkCommand } from "../../src/commands/group/revokelink.js";
import { createTagallCommand } from "../../src/commands/group/tagall.js";
import { createWelcomeCommand } from "../../src/commands/group/welcome.js";
import {
  containsWhatsappInviteLink,
  formatWelcomeMessage,
  runPassiveGroupHooks,
} from "../../src/core/hooks/passive-group-hooks.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import type {
  BotContext,
  GroupContextOperations,
  GroupMetadataSnapshot,
  GroupParticipantsAction,
  GroupSettingAction,
  RawMessageKey,
  ResolvedGroupTarget,
} from "../../src/core/types.js";
import { AuditService } from "../../src/services/audit/audit-service.js";
import { BotDatabase } from "../../src/services/db/store.js";

const GROUP_JID = "100000000000021@g.us";

function createFakeGroupContext(params: {
  readonly text: string;
  readonly isGroup?: boolean;
  readonly isOwner?: boolean;
  readonly isSenderAdmin?: boolean;
  readonly isBotAdmin?: boolean;
  readonly targetMember?: ResolvedGroupTarget | null;
  readonly quoted?: BotContext["quoted"];
  readonly isQuotedBotMsg?: boolean;
  readonly participantStatus?: string;
  readonly inviteCode?: string;
}) {
  const replies: string[] = [];
  const mentionReplies: Array<{ text: string; mentions: readonly string[] }> = [];
  const reactions: string[] = [];
  const deletedKeys: RawMessageKey[] = [];
  const addedParticipants: string[] = [];
  const participantUpdates: Array<{ participants: readonly string[]; action: GroupParticipantsAction }> = [];
  const settingUpdates: GroupSettingAction[] = [];

  const snapshot: GroupMetadataSnapshot = {
    jid: GROUP_JID,
    subject: "Muhayara Corp",
    description: "Grup kolaborasi utama Muhayara",
    isAnnounce: false,
    isLocked: true,
    participants: [
      {
        id: "1001@lid",
        pn: "6281111111111@s.whatsapp.net",
        lid: "1001@lid",
        isAdmin: true,
        isSuperAdmin: true,
      },
      {
        id: "1002@lid",
        pn: "6282222222222@s.whatsapp.net",
        lid: "1002@lid",
        isAdmin: false,
        isSuperAdmin: false,
      },
    ],
  };

  const groupOps: GroupContextOperations = {
    getMetadata: async () => snapshot,
    isSenderAdmin: async () => params.isSenderAdmin ?? false,
    isBotAdmin: async () => params.isBotAdmin ?? true,
    isBotMessage: async () => params.isQuotedBotMsg ?? false,
    resolveTargetMember: async () => params.targetMember ?? null,
    getInviteCode: async () => params.inviteCode ?? "InviteCodeAbc12345",
    revokeInviteCode: async () => "NewRotatedCode99999",
    updateParticipant: async (participant, action) => {
      if (action === "add") addedParticipants.push(participant);
      else participantUpdates.push({ participants: [participant], action });
      return params.participantStatus ?? "200";
    },
    updateSettings: async (setting) => {
      settingUpdates.push(setting);
    },
    deleteMessage: async (key) => {
      deletedKeys.push(key);
      return "accepted";
    },
  };

  const isGroup = params.isGroup ?? true;
  const ctx: BotContext = {
    raw: {
      key: {
        id: "MSG_GRP_1",
        remoteJid: isGroup ? GROUP_JID : "6282222222222@s.whatsapp.net",
        participant: isGroup ? "1002@lid" : undefined,
        fromMe: false,
      },
    },
    msgId: "MSG_GRP_1",
    chatId: isGroup ? GROUP_JID : "6282222222222@s.whatsapp.net",
    senderId: "6282222222222@s.whatsapp.net",
    senderPn: "6282222222222@s.whatsapp.net",
    senderLid: "1002@lid",
    pushName: "Budi",
    isGroup,
    isWhitelistedGroup: isGroup,
    isOwner: params.isOwner ?? false,
    isWhitelisted: true,
    text: params.text,
    quoted: params.quoted ?? null,
    mentions: [],
    ...(isGroup ? { group: groupOps } : {}),
    reply: async (t) => {
      replies.push(t);
      return "R1";
    },
    replyWithMentions: async (t, mentions) => {
      mentionReplies.push({ text: t, mentions });
      replies.push(t);
      return "RM1";
    },
    react: async (e) => {
      reactions.push(e);
    },
    sendMedia: async () => "M1",
  };

  return {
    ctx,
    replies,
    mentionReplies,
    reactions,
    deletedKeys,
    addedParticipants,
    participantUpdates,
    settingUpdates,
  };
}

describe("Slice 3 — Whitelisted Group Moderation, Passive Hooks & Utilities", () => {
  it("migrates legacy whitelisted_groups schema cleanly and persists GroupModerationSettings", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-grp-mig-"));
    const dbFile = path.join(tmpDir, "legacy.db");

    try {
      // Simulate Slice 2 DB before settings_json column existed
      const rawSqlite = new DatabaseSync(dbFile);
      rawSqlite.exec(`
        CREATE TABLE whitelisted_groups (
          jid TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          added_by TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO whitelisted_groups (jid, name, note, added_by, created_at)
        VALUES ('${GROUP_JID}', 'Muhayara Corp', 'Legacy', 'owner', 1700000000000);
      `);
      rawSqlite.close();

      const store = new BotDatabase(dbFile);
      try {
        const initial = store.getGroupSettings(GROUP_JID);
        expect(initial.antilink).toBe(false);
        expect(initial.welcome).toBe(false);
        expect(initial.muted).toBe(false);

        const updated = store.updateGroupSettings(GROUP_JID, {
          antilink: true,
          muted: true,
          welcome: true,
          goodbye: true,
          welcomeText: "Halo @user di @grup!",
          goodbyeText: "Sampai jumpa @user dari @grup!",
        });
        expect(updated).toEqual({
          antilink: true,
          muted: true,
          welcome: true,
          goodbye: true,
          welcomeText: "Halo @user di @grup!",
          goodbyeText: "Sampai jumpa @user dari @grup!",
        });
        expect(store.getGroupSettings(GROUP_JID)).toEqual(updated);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces Anti-Link passive hook on non-admin invite links while allowing Group Admins", async () => {
    expect(containsWhatsappInviteLink("Join yuk https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQr")).toBeTruthy();
    expect(containsWhatsappInviteLink("Follow whatsapp.com/channel/0029VaAbCdEfGhIjKl")).toBeTruthy();
    expect(containsWhatsappInviteLink("Halo https://github.com/WhiskeySockets/Baileys")).toBeNull();

    const store = new BotDatabase(":memory:");
    const audit = new AuditService({ store });
    try {
      store.addWhitelistedGroup({ jid: GROUP_JID, name: "Muhayara Corp", addedBy: "owner" });
      store.updateGroupSettings(GROUP_JID, { antilink: true });

      // 1. Non-admin posts WA group link -> message deleted + warning sent + halted
      const nonAdmin = createFakeGroupContext({
        text: ".ping mampir ke chat.whatsapp.com/AbCdEfGhIjKlMnOpQr",
        isSenderAdmin: false,
        isBotAdmin: true,
      });
      const res1 = await runPassiveGroupHooks({ ctx: nonAdmin.ctx, store, audit });
      expect(res1.halted).toBe(true);
      expect(nonAdmin.deletedKeys).toHaveLength(1);
      expect(nonAdmin.mentionReplies).toHaveLength(1);
      expect(nonAdmin.mentionReplies[0]?.text).toContain("Anti-Link Aktif");

      // 2. Group Admin posts WA group link -> allowed
      const admin = createFakeGroupContext({
        text: "Ini grup cabang resmi kita: https://chat.whatsapp.com/AbCdEfGhIjKlMnOpQr",
        isSenderAdmin: true,
        isBotAdmin: true,
      });
      const res2 = await runPassiveGroupHooks({ ctx: admin.ctx, store, audit });
      expect(res2.halted).toBe(false);
      expect(admin.deletedKeys).toHaveLength(0);
    } finally {
      store.close();
    }
  });

  it.each(["rejected", "unconfirmed"] as const)("records %s deletes for Anti-Link and .del without invite codes", async result => {
    const store = new BotDatabase(":memory:");
    const audit = new AuditService({ store });
    try {
      store.addWhitelistedGroup({ jid: GROUP_JID, name: "Test", addedBy: "owner" });
      store.updateGroupSettings(GROUP_JID, { antilink: true });
      const fixture = createFakeGroupContext({
        text: "chat.whatsapp.com/FixtureInvite123", isSenderAdmin: false, isBotAdmin: true,
        quoted: { stanzaId: "spam", senderId: "1002@lid", text: "spam", rawMessage: {} },
      });
      const ctx = { ...fixture.ctx, group: { ...fixture.ctx.group!, deleteMessage: async () => result } };
      await runPassiveGroupHooks({ ctx, store, audit });
      await createDelCommand(audit).run(ctx, [], "");
      expect(fixture.reactions).not.toContain("✅");
      const { rows } = store.queryAuditLogs({});
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.status).toBe("failed");
        expect(JSON.parse(row.detailJson).result).toBe(result);
      }
      expect(JSON.stringify(rows)).not.toContain("FixtureInvite123");
      expect(rows.some(row => JSON.parse(row.detailJson).linkType === "group")).toBe(true);
    } finally { store.close(); }
  });

  it("enforces groupOnly, permission='admin', and group mute in CommandRouter", async () => {
    const store = new BotDatabase(":memory:");
    const audit = new AuditService({ store });
    try {
      store.addWhitelistedGroup({ jid: GROUP_JID, name: "Muhayara Corp", addedBy: "owner" });

      const registry = new CommandRegistry();
      registry.register(pingCommand);
      registry.register(createAntilinkCommand(store, audit, "."));
      registry.register(createMuteCommand(store, audit, "."));
      registry.register(createGroupInfoCommand(store, "."));

      const router = new CommandRouter({
        prefixes: ["."],
        accessMode: "whitelist",
        registry,
        store,
        audit,
      });

      // 1. groupOnly command rejected in DM
      const dmCtx = createFakeGroupContext({ text: ".groupinfo", isGroup: false, isOwner: true });
      await router.dispatch(dmCtx.ctx);
      expect(dmCtx.replies[0]).toContain("hanya dapat digunakan di dalam Grup Whitelist");

      // 2. permission='admin' rejected for regular group member
      const memberAntilink = createFakeGroupContext({
        text: ".antilink on",
        isSenderAdmin: false,
      });
      await router.dispatch(memberAntilink.ctx);
      expect(memberAntilink.replies[0]).toContain("khusus Admin Grup atau Owner");
      expect(store.getGroupSettings(GROUP_JID).antilink).toBe(false);

      // 3. Group Admin activates .mute on
      const adminMute = createFakeGroupContext({
        text: ".mute on",
        isSenderAdmin: true,
      });
      await router.dispatch(adminMute.ctx);
      expect(store.getGroupSettings(GROUP_JID).muted).toBe(true);

      // 4. While muted, regular member running .ping is silently ignored
      const memberPing = createFakeGroupContext({
        text: ".ping",
        isSenderAdmin: false,
      });
      await router.dispatch(memberPing.ctx);
      expect(memberPing.replies).toHaveLength(0);

      // 5. While muted, Group Admin running .ping still works
      const adminPing = createFakeGroupContext({
        text: ".ping",
        isSenderAdmin: true,
      });
      await router.dispatch(adminPing.ctx);
      expect(adminPing.replies[0]).toContain("Pong");
    } finally {
      store.close();
    }
  });

  it("executes .groupinfo, .welcome, .group, .hidetag, .tagall, .kick, .promote, .demote, and .del safely", async () => {
    const store = new BotDatabase(":memory:");
    const audit = new AuditService({ store });
    try {
      store.addWhitelistedGroup({ jid: GROUP_JID, name: "Muhayara Corp", addedBy: "owner" });

      // .groupinfo
      const ginfo = createFakeGroupContext({ text: ".groupinfo", isSenderAdmin: false });
      await createGroupInfoCommand(store, ".").run(ginfo.ctx, [], "");
      expect(ginfo.replies[0]).toContain("Muhayara Corp");
      expect(ginfo.replies[0]).toContain("2 orang");

      // .welcome set + formatWelcomeMessage
      const wel = createFakeGroupContext({ text: ".welcome", isSenderAdmin: true });
      await createWelcomeCommand(store, audit, ".").run(
        wel.ctx,
        ["set", "Halo", "@user", "di", "@grup"],
        "set Halo @user di @grup",
      );
      expect(store.getGroupSettings(GROUP_JID).welcome).toBe(true);
      expect(
        formatWelcomeMessage(store.getGroupSettings(GROUP_JID).welcomeText, {
          mentionTags: ["@1002"],
          groupName: "Muhayara Corp",
        }),
      ).toBe("Halo @1002 di Muhayara Corp");

      // Both the existing arguments and the Indonesian aliases change WhatsApp send permissions.
      const settings = createGroupSettingCommand(audit, ".");
      for (const [arg, expected] of [
        ["close", "announcement"], ["admin", "announcement"],
        ["open", "not_announcement"], ["semua", "not_announcement"],
      ] as const) {
        const group = createFakeGroupContext({ text: `.group ${arg}`, isSenderAdmin: true });
        await settings.run(group.ctx, [arg], arg);
        expect(group.settingUpdates).toEqual([expected]);
      }

      // .hidetag & .tagall
      const ht = createFakeGroupContext({ text: ".hidetag Rapat malam ini", isSenderAdmin: true });
      await createHidetagCommand(audit).run(ht.ctx, ["Rapat"], "Rapat malam ini");
      expect(ht.mentionReplies[0]?.mentions).toEqual(["1001@lid", "1002@lid"]);
      expect(ht.mentionReplies[0]?.text).toBe("Rapat malam ini");

      const ta = createFakeGroupContext({ text: ".tagall Absen pagi", isSenderAdmin: true });
      await createTagallCommand(audit).run(ta.ctx, ["Absen"], "Absen pagi");
      expect(ta.mentionReplies[0]?.mentions).toEqual(["1001@lid", "1002@lid"]);
      expect(ta.mentionReplies[0]?.text).toContain("1. @1001");
      expect(ta.mentionReplies[0]?.text).toContain("2. @1002");

      // .kick blocks kicking fellow Admin / Owner, kicks regular member
      const kickCmd = createKickCommand(audit, ".");
      const kickAdmin = createFakeGroupContext({
        text: ".kick @1001",
        isSenderAdmin: true,
        targetMember: {
          participantId: "1001@lid",
          mentionTag: "@1001",
          pn: "6281111111111@s.whatsapp.net",
          lid: "1001@lid",
          isAdmin: true,
          isSuperAdmin: false,
          isOwner: false,
          isBotSelf: false,
        },
      });
      await kickCmd.run(kickAdmin.ctx, ["@1001"], "@1001");
      expect(kickAdmin.participantUpdates).toHaveLength(0);
      expect(kickAdmin.replies[0]).toContain("sesama Admin Grup");

      const kickMember = createFakeGroupContext({
        text: ".kick @1002",
        isSenderAdmin: true,
        targetMember: {
          participantId: "1002@lid",
          mentionTag: "@1002",
          pn: "6282222222222@s.whatsapp.net",
          lid: "1002@lid",
          isAdmin: false,
          isSuperAdmin: false,
          isOwner: false,
          isBotSelf: false,
        },
      });
      await kickCmd.run(kickMember.ctx, ["@1002"], "@1002");
      expect(kickMember.participantUpdates).toEqual([
        { participants: ["1002@lid"], action: "remove" },
      ]);

      // .promote & .demote
      const promoteMember = createFakeGroupContext({
        text: ".promote @1002",
        isSenderAdmin: true,
        targetMember: {
          participantId: "1002@lid",
          mentionTag: "@1002",
          pn: null,
          lid: "1002@lid",
          isAdmin: false,
          isSuperAdmin: false,
          isOwner: false,
          isBotSelf: false,
        },
      });
      await createPromoteCommand(audit, ".").run(promoteMember.ctx, ["@1002"], "@1002");
      expect(promoteMember.participantUpdates).toEqual([
        { participants: ["1002@lid"], action: "promote" },
      ]);

      const demoteAdmin = createFakeGroupContext({
        text: ".demote @1002",
        isSenderAdmin: true,
        targetMember: {
          participantId: "1002@lid",
          mentionTag: "@1002",
          pn: null,
          lid: "1002@lid",
          isAdmin: true,
          isSuperAdmin: false,
          isOwner: false,
          isBotSelf: false,
        },
      });
      await createDemoteCommand(audit, ".").run(demoteAdmin.ctx, ["@1002"], "@1002");
      expect(demoteAdmin.participantUpdates).toEqual([
        { participants: ["1002@lid"], action: "demote" },
      ]);

      // .del on member message
      const delCtx = createFakeGroupContext({
        text: ".del",
        isSenderAdmin: true,
        isBotAdmin: true,
        isQuotedBotMsg: false,
        quoted: {
          stanzaId: "SPAM_99",
          senderId: "1002@lid",
          text: "pesan spam",
          rawMessage: {},
        },
      });
      await createDelCommand(audit, ".").run(delCtx.ctx, [], "");
      expect(delCtx.deletedKeys).toEqual([
        {
          id: "SPAM_99",
          remoteJid: GROUP_JID,
          fromMe: false,
          participant: "1002@lid",
        },
      ]);

      // Symmetric group commands: .goodbye, .addmember (200 & 403 invite link fallback), .linkgrup, .revokelink
      const byeCtx = createFakeGroupContext({ text: ".goodbye", isSenderAdmin: true });
      await createGoodbyeCommand(store, audit, ".").run(
        byeCtx.ctx,
        ["set", "Sampai", "jumpa", "@user"],
        "set Sampai jumpa @user",
      );
      expect(store.getGroupSettings(GROUP_JID).goodbye).toBe(true);
      expect(store.getGroupSettings(GROUP_JID).goodbyeText).toBe("Sampai jumpa @user");

      const addOk = createFakeGroupContext({
        text: ".addmember 081355556666",
        isSenderAdmin: true,
        participantStatus: "200",
      });
      await createAddMemberCommand(store, audit, ".").run(
        addOk.ctx,
        ["081355556666"],
        "081355556666",
      );
      expect(addOk.addedParticipants).toEqual(["6281355556666@s.whatsapp.net"]);
      expect(addOk.replies[0]).toContain("Berhasil menambahkan");

      const addPrivacy403 = createFakeGroupContext({
        text: ".addmember 081377778888",
        isSenderAdmin: true,
        participantStatus: "403",
        inviteCode: "InviteLinkPrivasi123",
      });
      await createAddMemberCommand(store, audit, ".").run(
        addPrivacy403.ctx,
        ["081377778888"],
        "081377778888",
      );
      expect(addPrivacy403.replies[0]).toContain("403");
      expect(addPrivacy403.replies[0]).toContain("https://chat.whatsapp.com/InviteLinkPrivasi123");

      const linkCtx = createFakeGroupContext({ text: ".linkgrup", isSenderAdmin: true });
      await createLinkGrupCommand(audit).run(linkCtx.ctx, [], "");
      expect(linkCtx.replies[0]).toContain("https://chat.whatsapp.com/InviteCodeAbc12345");

      const revokeCtx = createFakeGroupContext({ text: ".revokelink", isSenderAdmin: true });
      await createRevokeLinkCommand(audit).run(revokeCtx.ctx, [], "");
      expect(revokeCtx.replies[0]).toContain("https://chat.whatsapp.com/NewRotatedCode99999");
    } finally {
      store.close();
    }
  });
});

it("Bot 2: validates per-member replies and records outcomes across three synthetic groups", async () => {
  const store = new BotDatabase(":memory:");
  const audit = new AuditService({ store });
  const incidents = new IncidentJournal(":memory:", "dev");
  try {
    const wrapped = store.enableWrapped();
    const registry = new CommandRegistry();
    for (const command of [createKickCommand(audit), createPromoteCommand(audit),
      createDemoteCommand(audit), createAddMemberCommand(store, audit)]) registry.register(command);
    const router = new CommandRouter({ prefixes: ["."], accessMode: "whitelist", registry, store, audit, wrapped, incidents });
    const pn = "12345678@s.whatsapp.net", lid = "101@lid";
    store.upsertJidMapping(lid, pn);
    const rooms = ["1@g.us", "2@g.us", "3@g.us"];
    for (const jid of rooms) store.addWhitelistedGroup({ jid, name: jid, addedBy: "test" });

    async function simulate(cmd: string, result: unknown, room: number) {
      const groupJid = rooms[room]!;
      const fixture = createFakeGroupContext({
        text: "." + cmd + " 12345678", isOwner: true,
        targetMember: cmd === "addmember" ? null : {
          participantId: lid, mentionTag: "@test", pn, lid, isAdmin: cmd === "demote",
          isSuperAdmin: false, isOwner: false, isBotSelf: false,
        },
      });
      let calls = 0;
      const cache = new Map([[groupJid, true]]);
      // Exercise the real socket adapter without connecting a WhatsApp account.
      const connection: ConnectionManager = Object.create(ConnectionManager.prototype);
      Object.assign(connection, { deps: { store }, groupMetadataCache: cache, activeSocket: {
        async groupParticipantsUpdate(chat: string, members: string[], action: string) {
          calls++;
          expect(chat).toBe(groupJid);
          expect(members).toEqual([cmd === "addmember" ? pn : lid]);
          expect(action).toBe(cmd === "kick" ? "remove" : cmd === "addmember" ? "add" : cmd);
          if (result instanceof Error) throw result;
          return result;
        },
      } });
      const { updateParticipant } = connection["createGroupOperationsForMessage"]({
        groupJid, senderPn: null, senderLid: null, mentions: [], quoted: null,
      });
      await router.dispatch({ ...fixture.ctx, chatId: groupJid, group: { ...fixture.ctx.group!, updateParticipant } });
      expect(calls).toBe(1);
      expect(cache.size).toBe(0);
      return fixture.replies.join(" ");
    }

    const outputs = await Promise.all([
      simulate("kick", [{ jid: lid, status: "403" }], 0),
      simulate("promote", [{ jid: lid, status: "404" }], 1),
      simulate("demote", [], 2),
    ]);
    expect(outputs[0]).toContain("403");
    expect(outputs[1]).toContain("404");
    expect(outputs[2]).toContain("tidak lengkap");
    for (const result of [[], [{ jid: pn }], [{ jid: "999@lid", status: "200" }],
      [{ jid: pn, status: "200" }, { jid: pn, status: "403" }]]) {
      expect(await simulate("addmember", result, 0)).toContain("tidak lengkap");
    }
    expect(await simulate("kick", new Error("private"), 1)).toContain("Koneksi");
    expect(store.getCommandStats()).toHaveLength(0);
    expect(store.queryAuditLogs({ actions: ["GROUP_MOD"] }).rows.filter(r => r.status === "failed")).toHaveLength(8);
    expect(incidents.report(false)).toContain("8 insiden");
    expect(incidents.report(false)).toContain("WhatsApp / http_403");
    expect(wrapped.report(rooms[0]!, true, "all", false)).toContain("0/5");
    expect(await simulate("kick", [{ jid: pn, status: "200" }], 0)).toContain("telah dikeluarkan");
    expect(await simulate("addmember", [{ jid: lid, status: "200" }], 1)).toContain("Berhasil menambahkan");
    expect(store.getCommandStats()).toHaveLength(2);
  } finally {
    incidents.close();
    store.close();
  }
});

it("Bot 2: invalid, denied and limited across three groups never count as successes or incidents", async () => {
  const store = new BotDatabase(":memory:");
  const incidents = new IncidentJournal(":memory:", "dev");
  try {
    const registry = new CommandRegistry();
    const wrapped = store.enableWrapped();
    for (const cmd of [createRemindCommand(store), createAntilinkCommand(store), createMuteCommand(store),
      createDelCommand(), createWelcomeCommand(store), createGoodbyeCommand(store), createGroupSettingCommand(),
      createLinkGrupCommand(), createRevokeLinkCommand()]) registry.register({ ...cmd, cooldownMs: 0 });
    const router = new CommandRouter({ store, registry, wrapped, incidents, audit: new AuditService({ store }),
      accessMode: "whitelist", prefixes: ["."], antiSpamMaxPerWindow: 100 });
    const groups = ["101@g.us","102@g.us","103@g.us"];
    for (const jid of groups) store.addWhitelistedGroup({ jid, addedBy: "owner", name: "test" });
    const run = async (text: string, group: number, isBotAdmin = true) => {
      const fixture = createFakeGroupContext({ text, isOwner: true, isBotAdmin });
      await router.dispatch({ ...fixture.ctx, chatId: groups[group]! });
      expect(fixture.replies.length).toBe(1);
      return fixture.ctx.senderId;
    };
    const invalid = [".remind salah", ".remind del abc", ".remind del 42", ".mute xyz", ".antilink xyz",
      ".welcome set", ".goodbye set", ".del", ".group xyz"];
    const users = await Promise.all(invalid.map((cmd, i) => run(cmd, i % 3)));
    await Promise.all([".group admin", ".linkgrup", ".revokelink"].map((cmd, i) => run(cmd, i, false)));
    for (let i = 0; i < 10; i++) store.createReminder({ chatId: groups[i%3]!, userId: users[0]!,
      message: "test", triggerAt: Date.now()+60000 });
    await run(".remind 20s test", 0);
    expect(store.getCommandStats()).toHaveLength(0);
    const rows = store.queryAuditLogs({ actions: ["COMMAND"] }).rows;
    expect(rows.filter(r => r.status === "denied")).toHaveLength(3);
    expect(rows.filter(r => r.status === "limited")).toHaveLength(1);
    const outcomes = rows.map(r => JSON.parse(r.detailJson).outcome);
    expect(outcomes.filter(x => x === "invalid")).toHaveLength(invalid.length);
    expect(outcomes.filter(x => x === "denied")).toHaveLength(3);
    expect(outcomes.filter(x => x === "limited")).toHaveLength(1);
    expect(incidents.report(false)).not.toMatch(/[1-9]\d* insiden/);
    for (const jid of groups) expect(wrapped.report(jid, true, "all", false)).toContain("Belum ada aktivitas");
    await run(".remind list", 0);
    expect(store.getCommandStats()).toMatchObject([{ command: "remind", count: 1 }]);
    expect(wrapped.report(groups[0]!, true, "all", false)).toContain("Berhasil 1/1");
  } finally {
    incidents.close();
    store.close();
  }
});
