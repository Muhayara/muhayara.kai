import { markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createHidetagCommand(audit?: AuditService): Command {
  return {
    name: "hidetag",
    aliases: ["ht"],
    category: "group",
    description: "Kirim pengumuman dengan notifikasi tag tersembunyi ke seluruh anggota grup.",
    usage: "hidetag [pesan atau reply pesan]",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 20_000,
    async run(ctx, _args, rawArgs) {
      const meta = await ctx.group?.getMetadata();
      if (!meta || meta.participants.length === 0) {
        markCommandFailure();
        await ctx.reply("⚠️ Gagal memuat daftar anggota grup.");
        return;
      }

      const body = rawArgs.trim() || ctx.quoted?.text?.trim() || "📢 Pengumuman Grup";
      const allJids = meta.participants.map((p) => p.id);

      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(body, allJids, { quoted: false });
      } else {
        await ctx.reply(body);
      }

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "hidetag", membersCount: allJids.length },
      });
    },
  };
}
