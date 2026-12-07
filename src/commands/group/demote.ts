import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createDemoteCommand(
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "demote",
    category: "group",
    description: "Turunkan status Admin Grup menjadi anggota biasa (via @mention atau reply).",
    usage: "demote <@tag | reply pesan>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx, args) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk menurunkan jabatan Admin.",
        );
        return;
      }

      const target = await ctx.group?.resolveTargetMember(args[0]);
      if (!target) {
        await ctx.reply(
          `ℹ️ Tag atau balas pesan Admin yang ingin diturunkan jabatannya.\nContoh: \`${defaultPrefix}demote @admin\``,
        );
        return;
      }

      if (target.isBotSelf) {
        await ctx.reply("⚠️ Bot tidak dapat menurunkan jabatan Admin dirinya sendiri.");
        return;
      }

      if (target.isOwner) {
        await ctx.reply("⛔ Tidak dapat menurunkan jabatan Admin milik Owner bot.");
        return;
      }

      if (target.isSuperAdmin) {
        await ctx.reply("⛔ Tidak dapat menurunkan Pembuat Grup (Super Admin).");
        return;
      }

      if (!target.isAdmin) {
        await ctx.reply("ℹ️ Anggota tersebut memang bukan Admin Grup.");
        return;
      }

      await ctx.group?.updateParticipants([target.participantId], "demote");

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "warning",
        detail: {
          op: "demote",
          member: target.pn ?? target.participantId,
        },
      });

      const msg = `🔽 Status Admin Grup ${target.mentionTag} telah diturunkan menjadi anggota biasa.`;
      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(msg, [target.participantId]);
      } else {
        await ctx.reply(msg);
      }
    },
  };
}
