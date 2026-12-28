import { markCommandFailure, markCommandDenied } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createRevokeLinkCommand(audit?: AuditService): Command {
  return {
    name: "revokelink",
    aliases: ["resetlink"],
    category: "group",
    description: "Hanguskan tautan undangan grup lama dan buat tautan baru.",
    usage: "revokelink",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 5_000,
    async run(ctx) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        markCommandDenied();
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mereset tautan undangan grup.",
        );
        return;
      }

      const newCode = (await ctx.group?.revokeInviteCode?.()) ?? null;
      if (!newCode) {
        markCommandFailure();
        await ctx.reply("⚠️ Gagal mereset tautan undangan grup.");
        return;
      }

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "warning",
        detail: { op: "revoke_invite_link" },
      });

      await ctx.reply(
        [
          "🔄 *Tautan undangan grup lama berhasil dihanguskan!*",
          "",
          "🔗 *Tautan Baru:*",
          `https://chat.whatsapp.com/${newCode}`,
        ].join("\n"),
      );
    },
  };
}
