import { markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import { isGroupJid } from "../../utils/jid.js";
import type { AddCommandGroupProviders } from "./add.js";

const REMOVE_SUBCOMMANDS = new Set(["del", "rm", "remove", "hapus", "off", "unban"]);
const ADD_SUBCOMMANDS = new Set(["add", "tambah", "on", "ban"]);
const LIST_SUBCOMMANDS = new Set(["list", "ls", "daftar"]);

function extractInvokedWord(text: string): string {
  const clean = text.trim().replace(/^[.!/]+/, "");
  return (clean.split(/\s+/)[0] ?? "").toLowerCase();
}

export function createBlacklistCommand(params: {
  readonly store: BotDatabase;
  readonly envBlacklistedGroups: readonly string[];
  readonly audit?: AuditService;
  readonly defaultPrefix?: string;
  readonly groupProviders?: AddCommandGroupProviders;
}): Command {
  const { store, envBlacklistedGroups, audit, groupProviders } = params;
  const prefix = params.defaultPrefix ?? ".";
  const envSet = new Set(envBlacklistedGroups);

  return {
    name: "bl",
    aliases: ["blacklist", "unbl", "unblacklist"],
    category: "owner",
    description:
      "Kelola daftar blacklist grup khusus Bot Self agar bot diam di grup yang sudah ada bot utama.",
    usage: "bl [add|del|list] [nama_grup | jid_grup]",
    permission: "owner",
    cooldownMs: 1_000,
    async run(ctx, args) {
      const invoked = extractInvokedWord(ctx.text);
      const isUnblAlias = invoked === "unbl" || invoked === "unblacklist";
      const firstRaw = (args[0] ?? "").trim();
      const firstLower = firstRaw.toLowerCase();

      const action: "add" | "del" | "list" = isUnblAlias
        ? "del"
        : REMOVE_SUBCOMMANDS.has(firstLower)
          ? "del"
          : ADD_SUBCOMMANDS.has(firstLower)
            ? "add"
            : LIST_SUBCOMMANDS.has(firstLower)
              ? "list"
              : firstRaw.length > 0
                ? "add"
                : ctx.isGroup
                  ? "add"
                  : "list";

      const query =
        !isUnblAlias && (REMOVE_SUBCOMMANDS.has(firstLower) || ADD_SUBCOMMANDS.has(firstLower) || LIST_SUBCOMMANDS.has(firstLower))
          ? args.slice(1).join(" ").trim()
          : args.join(" ").trim();

      if (action === "list") {
        const dbGroups = store.listBlacklistedGroups();
        const dbJids = new Set(dbGroups.map((g) => g.jid));
        const envOnly = envBlacklistedGroups.filter((jid) => !dbJids.has(jid));

        if (dbGroups.length === 0 && envOnly.length === 0) {
          await ctx.reply(
            [
              "🔇 *Blacklist Grup Bot Self (Kosong)*",
              `• Ketik \`${prefix}bl\` langsung di dalam grup untuk mem-blacklist grup tersebut.`,
              `• Atau dari DM: \`${prefix}bl add <nama_grup / jid_grup>\``,
            ].join("\n"),
          );
          return;
        }

        const lines: string[] = [
          `🔇 *Blacklist Grup Bot Self (${dbGroups.length + envOnly.length} grup)*`,
        ];
        dbGroups.forEach((g, idx) => {
          lines.push(`${idx + 1}. *${g.name}* — \`${g.jid}\``);
        });
        envOnly.forEach((jid, idx) => {
          lines.push(`${dbGroups.length + idx + 1}. \`${jid}\` _(dari .env.self)_`);
        });
        lines.push(
          `\n💡 Hapus blacklist: \`${prefix}bl del <nomor | nama_grup | jid>\` atau ketik \`${prefix}unbl\` di grup terkait.`,
        );
        await ctx.reply(lines.join("\n"));
        return;
      }

      if (action === "add") {
        let targetJid = "";
        let targetName = "";

        if (!query && ctx.isGroup) {
          targetJid = ctx.chatId;
          const summary = await groupProviders?.getGroupSummary?.(targetJid).catch(() => null);
          targetName = summary?.subject ?? targetJid;
        } else if (isGroupJid(query)) {
          targetJid = query;
          const summary = await groupProviders?.getGroupSummary?.(targetJid).catch(() => null);
          targetName = summary?.subject ?? targetJid;
        } else if (query && groupProviders?.listParticipatingGroups) {
          const allGroups = await groupProviders.listParticipatingGroups().catch(() => []);
          const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
          const qNorm = norm(query);
          const exact = allGroups.filter((g) => norm(g.subject) === qNorm);
          const matches =
            exact.length > 0
              ? exact
              : allGroups.filter((g) => norm(g.subject).includes(qNorm));

          if (matches.length === 1) {
            targetJid = matches[0]!.jid;
            targetName = matches[0]!.subject;
          } else if (matches.length > 1) {
            const list = matches
              .slice(0, 8)
              .map((g, i) => `${i + 1}. *${g.subject}* — \`${g.jid}\``)
              .join("\n");
            markInvalidInput();
            await ctx.reply(
              `⚠️ Ditemukan lebih dari satu grup cocok untuk *"${query}"*. Pakai JID persisnya:\n${list}`,
            );
            return;
          } else {
            markInvalidInput();
            await ctx.reply(
              `❌ Grup *"${query}"* tidak ditemukan. Ketik \`${prefix}bl\` langsung di dalam grup atau masukkan JID \`...@g.us\`.`,
            );
            return;
          }
        } else {
          markInvalidInput();
          await ctx.reply(
            `Gunakan \`${prefix}bl\` di dalam grup, atau \`${prefix}bl add <nama_grup | jid@g.us>\` dari DM.`,
          );
          return;
        }

        const saved = store.addBlacklistedGroup({
          jid: targetJid,
          name: targetName,
          addedBy: ctx.senderId,
        });
        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "OWNER",
          target: `blacklist.add:${saved.jid}`,
          status: "ok",
          severity: "info",
          detail: { groupName: saved.name },
        });
        await ctx.reply(
          `🔇 Grup *${saved.name}* masuk blacklist Bot Self.\nBot ini tidak akan lagi merespon perintah di grup tersebut.\n_(Untuk membuka lagi: \`${prefix}unbl\` di grup atau \`${prefix}bl del ${saved.name}\` di Self-DM)_`,
        );
        return;
      }

      // action === "del"
      const dbGroups = store.listBlacklistedGroups();
      let targetQuery = query;
      if (!targetQuery && ctx.isGroup) {
        targetQuery = ctx.chatId;
      } else if (/^\d+$/.test(targetQuery)) {
        const idx = Number(targetQuery) - 1;
        if (idx >= 0 && idx < dbGroups.length) {
          targetQuery = dbGroups[idx]!.jid;
        }
      }

      if (!targetQuery) {
        markInvalidInput();
        await ctx.reply(
          `Masukkan nomor/nama/JID grup yang ingin dibuka dari blacklist, contoh: \`${prefix}bl del 1\` atau cek \`${prefix}bl list\`.`,
        );
        return;
      }

      const { removed, ambiguous } = store.removeBlacklistedGroup(targetQuery);
      if (ambiguous.length > 0) {
        const list = ambiguous
          .map((g, i) => `${i + 1}. *${g.name}* — \`${g.jid}\``)
          .join("\n");
        markInvalidInput();
        await ctx.reply(`⚠️ Lebih dari satu grup cocok. Pilih JID yang spesifik:\n${list}`);
        return;
      }

      if (!removed) {
        if (isGroupJid(targetQuery) && envSet.has(targetQuery)) {
          markCommandDenied();
          await ctx.reply(
            `⚠️ Grup \`${targetQuery}\` diblacklist permanen lewat \`BLACKLISTED_GROUPS\` di \`.env.self\`. Hapus dari \`.env.self\` untuk membukanya.`,
          );
          return;
        }
        markInvalidInput();
        await ctx.reply(`❌ Grup *"${targetQuery}"* tidak ada di daftar blacklist.`);
        return;
      }

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "OWNER",
        target: `blacklist.remove:${removed.jid}`,
        status: "ok",
        severity: "info",
        detail: { groupName: removed.name },
      });

      const envWarning = envSet.has(removed.jid)
        ? "\n⚠️ Catatan: JID grup ini masih tercantum di `BLACKLISTED_GROUPS` pada `.env.self`."
        : "";
      await ctx.reply(`🔊 Grup *${removed.name}* dihapus dari blacklist Bot Self.${envWarning}`);
    },
  };
}
