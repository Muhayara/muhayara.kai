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
        await ctx.reply(
          `ℹ️ Balas (reply) pesan yang ingin dihapus dengan perintah \`${defaultPrefix}del\`.`,
        );
        return;
      }

      const isOwnBotMsg =
        (await ctx.group?.isBotMessage(ctx.quoted.stanzaId, ctx.quoted.senderId)) ?? false;

      if (!isOwnBotMsg) {
        const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
        if (!isBotAdmin) {
          await ctx.reply(
            "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk menghapus pesan anggota lain.",
          );
          return;
        }
      }

      await ctx.group?.deleteMessage({
        id: ctx.quoted.stanzaId,
        remoteJid: ctx.chatId,
        fromMe: isOwnBotMsg,
        ...(isOwnBotMsg ? {} : { participant: ctx.quoted.senderId }),
      });

      await ctx.react("✅");

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: {
          op: "delete_message",
          stanzaId: ctx.quoted.stanzaId,
          botMessage: isOwnBotMsg,
        },
      });
    },
  };
}
