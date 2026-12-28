import { markCommandFailure, markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import { DeliveryError } from "../../core/delivery.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createDelCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "del",
    aliases: ["hapus", "delete"],
    category: "group",
    description: "Hapus pesan di grup untuk semua orang dengan membalas (reply) pesan tersebut.",
    usage: "del (reply pesan)",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 1_500,
    async run(ctx) {
      if (!ctx.quoted?.stanzaId) {
        markInvalidInput();
        await ctx.reply(
          `Balas (reply) pesan yang ingin dihapus dengan perintah \`${defaultPrefix}del\`.`,
        );
        return;
      }

      const isOwnBotMsg =
        (await ctx.group?.isBotMessage(ctx.quoted.stanzaId, ctx.quoted.senderId)) ?? false;

      if (!isOwnBotMsg) {
        const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
        if (!isBotAdmin) {
          markCommandDenied();
          await ctx.reply(
            "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk menghapus pesan anggota lain.",
          );
          return;
        }
      }

      const result = await ctx.group?.deleteMessage({
        id: ctx.quoted.stanzaId,
        remoteJid: ctx.chatId,
        fromMe: isOwnBotMsg,
        ...(isOwnBotMsg ? {} : { participant: ctx.quoted.senderId }),
      }).catch(() => "unconfirmed" as const) ?? "unconfirmed";
      const accepted = result === "accepted";
      if (!accepted) markCommandFailure(new DeliveryError(result));

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: accepted ? "ok" : "failed",
        severity: accepted ? "info" : "warning",
        detail: {
          op: "delete_message", result,
          stanzaId: ctx.quoted.stanzaId,
          botMessage: isOwnBotMsg,
        },
      });
      if (accepted) await ctx.react("✅").catch(() => {});
      else await ctx.reply(result === "rejected" ? "WhatsApp menolak penghapusan pesan."
        : "Penghapusan belum dikonfirmasi WhatsApp. Periksa pesan di grup.");
    },
  };
}
