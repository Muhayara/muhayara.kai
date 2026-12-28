import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import { jidToDigits } from "../../utils/jid.js";
import {
  matchParticipatingGroups,
  parseAddTargetInput,
  type AddCommandGroupProviders,
} from "./add.js";

export type LidResolverFn = (pnJid: string) => Promise<string | null>;

export function createWhitelistCommand(
  store: BotDatabase,
  resolveLidForPn?: LidResolverFn,
  audit?: AuditService,
  defaultPrefix: string = ".",
  groupProviders?: AddCommandGroupProviders,
): Command {
  return {
    name: "wl",
    aliases: ["whitelist"],
    category: "owner",
    description: "Kelola daftar nomor user & grup yang diizinkan memakai bot (add/del/list).",
    usage: "wl <add|del|list> [nomor | nama_grup] [catatan]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, args) {
      if (ctx.isGroup) {
        markCommandDenied();
        if (store.isGroupWhitelisted(ctx.chatId)) await ctx.reply("Kelola whitelist melalui DM Owner.");
        return;
      }
      const sub = (args[0] ?? "").trim().toLowerCase();

      if (!sub || sub === "help") {
        const usageLines = [
          "🔐 *Manajemen Whitelist (User & Grup)*",
          `• Tambah user: \`${defaultPrefix}add 6281234567890 [catatan]\``,
          `• Tambah grup: \`${defaultPrefix}add <nama grup> [| catatan]\` (atau ketik \`${defaultPrefix}add\` di grup)`,
          `• Hapus user/grup: \`${defaultPrefix}wl del <nomor | nama grup | jid@g.us>\``,
          `• Daftar aktif: \`${defaultPrefix}wl list\``,
        ];
        await ctx.reply(usageLines.join("\n"));
        return;
      }

      if (sub === "list" || sub === "ls") {
        const users = store.listWhitelistedUsers();
        const groups = store.listWhitelistedGroups();
        if (users.length === 0 && groups.length === 0) {
          await ctx.reply("Daftar whitelist user & grup masih kosong.");
          return;
        }

        const sections: string[] = [];

        if (users.length > 0) {
          const userLines = users.map((u, idx) => {
            const digits = jidToDigits(u.pn);
            const lidBadge = u.lid ? "LID✓" : "PN-only";
            const noteSuffix = u.note ? ` — _${u.note}_` : "";
            return `${idx + 1}. \`${digits}\` [${lidBadge}]${noteSuffix}`;
          });
          sections.push(`👤 *Whitelist User (${users.length} user)*\n${userLines.join("\n")}`);
        } else {
          sections.push("👤 *Whitelist User (0 user)*\n_Belum ada user_");
        }

        if (groups.length > 0) {
          const groupLines = groups.map((g, idx) => {
            const noteSuffix = g.note ? ` — _${g.note}_` : "";
            return `${idx + 1}. *${g.name}* — \`${g.jid}\`${noteSuffix}`;
          });
          sections.push(`*Whitelist Grup (${groups.length} grup)*\n${groupLines.join("\n")}`);
        } else {
          sections.push("*Whitelist Grup (0 grup)*\n_Belum ada grup_");
        }

        await ctx.reply(`*Daftar Whitelist Aktif*\n\n${sections.join("\n\n")}`);
        return;
      }

      if (sub === "add") {
        const rawRest = args.slice(1).join(" ").trim();
        const parsed = parseAddTargetInput(rawRest);

        if (parsed.kind === "empty") {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Masukkan nomor atau nama grup. Contoh: \`${defaultPrefix}add 6281234567890 Teman\` atau \`${defaultPrefix}add Keluarga Besar\``,
          );
          return;
        }

        if (parsed.kind === "phone") {
          let resolvedLid: string | null = null;
          if (resolveLidForPn) {
            try {
              resolvedLid = await resolveLidForPn(parsed.pnJid);
            } catch {
              resolvedLid = null;
            }
          }

          const saved = store.addWhitelistedUser({
            pn: parsed.pnJid,
            lid: resolvedLid,
            note: parsed.note,
            addedBy: ctx.senderId,
          });

          const digits = jidToDigits(saved.pn);
          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: digits,
            status: "ok",
            severity: "info",
            detail: { op: "whitelist_add", lid: saved.lid, note: saved.note },
          });

          const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
          const lidInfo = saved.lid ? `\n• LID: \`${saved.lid}\`` : "";
          await ctx.reply(
            `Nomor *${digits}* berhasil ditambahkan ke whitelist.${noteInfo}${lidInfo}`,
          );
          return;
        }

        if (parsed.kind === "group_jid") {
          let resolvedName = parsed.groupJid;
          if (groupProviders?.getGroupSummary) {
            try {
              const summary = await groupProviders.getGroupSummary(parsed.groupJid);
              if (summary?.subject?.trim()) {
                resolvedName = summary.subject.trim();
              }
            } catch {
              // fallback JID
            }
          }
          const saved = store.addWhitelistedGroup({
            jid: parsed.groupJid,
            name: resolvedName,
            note: parsed.note,
            addedBy: ctx.senderId,
          });
          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: saved.jid,
            status: "ok",
            severity: "info",
            detail: { op: "group_whitelist_add", via: "wl_add_jid", groupName: saved.name },
          });
          const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
          await ctx.reply(
            `Grup *${saved.name}* (\`${saved.jid}\`) berhasil ditambahkan ke whitelist.${noteInfo}`,
          );
          return;
        }

        if (!groupProviders?.listParticipatingGroups) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Gunakan \`${defaultPrefix}add <jid@g.us>\` atau ketik \`${defaultPrefix}add\` langsung di dalam grup.`,
          );
          return;
        }

        const groups = await groupProviders.listParticipatingGroups();
        const match = matchParticipatingGroups(groups, parsed.groupQuery);
        if (match.kind === "none") {
          markInvalidInput();
          await ctx.reply(
            `Tidak ditemukan grup yang diikuti bot dengan nama *"${parsed.groupQuery}"*.`,
          );
          return;
        }
        if (match.kind === "ambiguous") {
          const lines = match.candidates.slice(0, 10).map((g, idx) => {
            return `${idx + 1}. *${g.subject}* — \`${g.jid}\``;
          });
          markInvalidInput();
          await ctx.reply(
            `⚠️ Ditemukan *${match.candidates.length} grup* mirip *"${parsed.groupQuery}"*:\n${lines.join("\n")}\n\nKetik nama lebih spesifik atau gunakan JID grup.`,
          );
          return;
        }

        const saved = store.addWhitelistedGroup({
          jid: match.group.jid,
          name: match.group.subject.trim() || match.group.jid,
          note: parsed.note,
          addedBy: ctx.senderId,
        });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "ROLE_CHANGE",
          target: saved.jid,
          status: "ok",
          severity: "info",
          detail: { op: "group_whitelist_add", via: "wl_add_name", groupName: saved.name },
        });
        const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
        await ctx.reply(
          `Grup *${saved.name}* (\`${saved.jid}\`) berhasil ditambahkan ke whitelist.${noteInfo}`,
        );
        return;
      }

      if (sub === "del" || sub === "rm" || sub === "remove") {
        const rawTarget = args.slice(1).join(" ").trim();
        if (!rawTarget) {
          markInvalidInput();
          await ctx.reply(
            `⚠️ Masukkan nomor telepon, nama grup, atau JID grup. Contoh: \`${defaultPrefix}wl del 6281234567890\` atau \`${defaultPrefix}wl del Keluarga Besar\``,
          );
          return;
        }

        const parsed = parseAddTargetInput(rawTarget);
        if (parsed.kind === "phone" && parsed.note === "") {
          const removed = store.removeWhitelistedUser(parsed.pnJid);
          if (!removed) {
            markInvalidInput();
            await ctx.reply(`Nomor *${parsed.digits}* tidak ditemukan di daftar whitelist.`);
            return;
          }

          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: parsed.digits,
            status: "ok",
            severity: "info",
            detail: { op: "whitelist_remove" },
          });

          await ctx.reply(`Nomor *${parsed.digits}* telah dihapus dari whitelist.`);
          return;
        }

        const groupTarget = parsed.kind === "group_jid" ? parsed.groupJid : rawTarget;
        const groupRemoval = store.removeWhitelistedGroup(groupTarget);

        if (groupRemoval.removed) {
          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: groupRemoval.removed.jid,
            status: "ok",
            severity: "info",
            detail: {
              op: "group_whitelist_remove",
              groupName: groupRemoval.removed.name,
            },
          });

          await ctx.reply(
            `Grup *${groupRemoval.removed.name}* (\`${groupRemoval.removed.jid}\`) telah dihapus dari whitelist. Pengingat tertunda di grup ini dibatalkan.`,
          );
          return;
        }

        if (groupRemoval.ambiguous.length > 0) {
          const candidateLines = groupRemoval.ambiguous.map(
            (g, idx) => `${idx + 1}. *${g.name}* — \`${g.jid}\``,
          );
          markInvalidInput();
          await ctx.reply(
            [
              `⚠️ Ada *${groupRemoval.ambiguous.length} grup whitelist* yang cocok dengan *"${rawTarget}"*:`,
              ...candidateLines,
              "",
              `Gunakan nama lengkap atau JID grup: \`${defaultPrefix}wl del <jid@g.us>\`.`,
            ].join("\n"),
          );
          return;
        }

        markInvalidInput();
        await ctx.reply(
          `Target *"${rawTarget}"* tidak ditemukan di daftar whitelist user maupun grup.`,
        );
        return;
      }

      markInvalidInput();
      await ctx.reply("❓ Sub-perintah tidak dikenal. Gunakan `add`, `del`, atau `list`.");
    },
  };
}
