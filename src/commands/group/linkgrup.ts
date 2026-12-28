import { markCommandFailure, markCommandDenied } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createLinkGrupCommand(audit?: AuditService): Command {
  return {
    name: "linkgrup",
    aliases: ["linkgc", "gclink"],
    category: "group",
    description: "Ambil tautan undangan resmi grup saat ini (khusus Admin Grup & Owner).",
    usage: "linkgrup",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        markCommandDenied();
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengambil tautan undangan grup.",
        );
        return;
      }

      const code = (await ctx.group?.getInviteCode?.()) ?? null;
      if (!code) {
        markCommandFailure();
        await ctx.reply("⚠️ Gagal mengambil tautan undangan grup dari WhatsApp.");
        return;
      }

      const meta = await ctx.group?.getMetadata();
      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "get_invite_link" },
      });

      await ctx.reply(
        [
          `🔗 *Tautan Undangan ${meta?.subject ?? "Grup"}*`,
          `https://chat.whatsapp.com/${code}`,
        ].join("\n"),
      );
    },
  };
}
