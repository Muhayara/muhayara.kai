import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import { jidToDigits, toPnJid } from "../../utils/jid.js";

export type LidResolverFn = (pnJid: string) => Promise<string | null>;

export function createWhitelistCommand(
  store: BotDatabase,
  resolveLidForPn?: LidResolverFn,
  audit?: AuditService,
): Command {
  return {
    name: "wl",
    aliases: ["whitelist"],
    category: "owner",
    description: "Kelola daftar nomor yang diizinkan memakai bot (add/del/list).",
    usage: "wl <add|del|list> [nomor] [catatan]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, args) {
      const sub = (args[0] ?? "").trim().toLowerCase();

      if (!sub || sub === "help") {
        const usageLines = [
          "🔐 *Manajemen Whitelist User*",
          "• Tambah cepat: `.add 6281234567890 [catatan]` (atau `.wl add <nomor>`)",
          "• Hapus: `.wl del 6281234567890`",
          "• Daftar: `.wl list`",
        ];
        await ctx.reply(usageLines.join("\n"));
        return;
      }

      if (sub === "list" || sub === "ls") {
        const users = store.listWhitelistedUsers();
        if (users.length === 0) {
          await ctx.reply("📋 Daftar whitelist masih kosong.");
          return;
        }

        const lines = users.map((u, idx) => {
          const digits = jidToDigits(u.pn);
          const lidBadge = u.lid ? "LID✓" : "PN-only";
          const noteSuffix = u.note ? ` — _${u.note}_` : "";
          return `${idx + 1}. \`${digits}\` [${lidBadge}]${noteSuffix}`;
        });

        await ctx.reply(`📋 *Daftar Whitelist (${users.length} user)*\n${lines.join("\n")}`);
        return;
      }

      if (sub === "add") {
        const rawTarget = args[1]?.trim() ?? "";
        const pnJid = toPnJid(rawTarget);
        if (!pnJid) {
          await ctx.reply("⚠️ Format nomor tidak valid. Contoh: `!wl add 6281234567890 Teman`");
          return;
        }

        const note = args.slice(2).join(" ").trim();
        let resolvedLid: string | null = null;
        if (resolveLidForPn) {
          try {
            resolvedLid = await resolveLidForPn(pnJid);
          } catch {
            resolvedLid = null;
          }
        }

        const saved = store.addWhitelistedUser({
          pn: pnJid,
          lid: resolvedLid,
          note,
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
        await ctx.reply(`✅ Nomor *${digits}* berhasil ditambahkan ke whitelist.${noteInfo}${lidInfo}`);
        return;
      }

      if (sub === "del" || sub === "rm" || sub === "remove") {
        const rawTarget = args[1]?.trim() ?? "";
        const pnJid = toPnJid(rawTarget);
        if (!pnJid) {
          await ctx.reply("⚠️ Format nomor tidak valid. Contoh: `!wl del 6281234567890`");
          return;
        }

        const digits = jidToDigits(pnJid);
        const removed = store.removeWhitelistedUser(pnJid);
        if (!removed) {
          await ctx.reply(`ℹ️ Nomor *${digits}* tidak ditemukan di daftar whitelist.`);
          return;
        }

        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "ROLE_CHANGE",
          target: digits,
          status: "ok",
          severity: "info",
          detail: { op: "whitelist_remove" },
        });

        await ctx.reply(`🗑️ Nomor *${digits}* telah dihapus dari whitelist.`);
        return;
      }

      await ctx.reply("❓ Sub-perintah tidak dikenal. Gunakan `add`, `del`, atau `list`.");
    },
  };
}
