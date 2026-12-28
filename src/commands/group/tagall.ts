import { markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";

export function createTagallCommand(audit?: AuditService): Command {
  return {
    name: "tagall",
    aliases: ["everyone"],
    category: "group",
    description: "Panggil seluruh anggota grup secara terbuka beserta pesan pengumuman.",
    usage: "tagall [pesan atau reply pesan]",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 30_000,
    async run(ctx, _args, rawArgs) {
      const meta = await ctx.group?.getMetadata();
      if (!meta || meta.participants.length === 0) {
        markCommandFailure();
        await ctx.reply("⚠️ Gagal memuat daftar anggota grup.");
        return;
      }

      const announcement =
        rawArgs.trim() || ctx.quoted?.text?.trim() || "Panggilan untuk seluruh anggota grup";
      const allJids = meta.participants.map((p) => p.id);
      const memberLines = meta.participants.map((p, idx) => {
        const tagPart = p.id.split("@")[0] ?? p.id;
        return `${idx + 1}. @${tagPart}`;
      });

      const fullText = [
        `📣 *PENGUMUMAN GRUP (${allJids.length} Anggota)*`,
        `💬 ${announcement}`,
        "",
        ...memberLines,
      ].join("\n");

      if (ctx.replyWithMentions) {
        await ctx.replyWithMentions(fullText, allJids, { quoted: false });
      } else {
        await ctx.reply(fullText);
      }

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: "ok",
        severity: "info",
        detail: { op: "tagall", membersCount: allJids.length },
      });
    },
  };
}
