import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createKickCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "kick",
    category: "group",
    description: "Keluarkan anggota dari grup (via @mention, reply pesan, atau nomor).",
    usage: "kick <@tag | reply pesan>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx, args) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk mengeluarkan anggota.",
        );
        return;
      }

      const target = await ctx.group?.resolveTargetMember(args[0]);
      if (!target) {
        await ctx.reply(
          `ℹ️ Tag atau balas pesan anggota yang ingin dikeluarkan.\nContoh: \`${defaultPrefix}kick @member\``,
        );
        return;
      }

      if (target.isBotSelf) {
        await ctx.reply("⚠️ Bot tidak dapat mengeluarkan dirinya sendiri.");
        return;
      }

      if (target.isOwner) {
        await ctx.reply("⛔ Tidak dapat mengeluarkan Owner bot dari grup.");
        return;
      }

      if (target.isAdmin || target.isSuperAdmin) {
        await ctx.reply(
          `⛔ Tidak dapat mengeluarkan sesama Admin Grup. Gunakan \`${defaultPrefix}demote\` terlebih dahulu bila diperlukan.`,
        );
        return;
      }

      await ctx.group?.updateParticipants([target.participantId], "remove");

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "warning",
        detail: {
          op: "kick",
          member: target.pn ?? target.participantId,
        },
      });

      const msg = `👢 ${target.mentionTag} telah dikeluarkan dari grup.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(msg, [target.participantId]);
      } else {
        await ctx.reply(msg);
      }
    },
  };
}
