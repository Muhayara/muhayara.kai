import { markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { BotDatabase } from "../../services/db/store.js";

export function createGroupInfoCommand(store: BotDatabase, defaultPrefix: string = "."): Command {
  return {
    name: "groupinfo",
    aliases: ["ginfo", "infogrup"],
    category: "group",
    description: "Tampilkan informasi grup, status Admin bot, dan pengaturan moderasi aktif.",
    usage: "groupinfo",
    permission: "whitelist",
    groupOnly: true,
    cooldownMs: 3_000,
    async run(ctx) {
      const meta = await ctx.group?.getMetadata();
      if (!meta) {
        markCommandFailure();
        await ctx.reply("⚠️ Gagal memuat informasi grup dari WhatsApp.");
        return;
      }

      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      const settings = store.getGroupSettings(ctx.chatId);
      const adminsCount = meta.participants.filter((p) => p.isAdmin).length;

      const lines: string[] = [
        `*INFORMASI GRUP WHITELIST*`,
        `• *Nama:* ${meta.subject}`,
        `• *JID:* \`${meta.jid}\``,
        `• *Anggota:* ${meta.participants.length} orang (${adminsCount} Admin)`,
        `• *Akses Chat:* ${meta.isAnnounce ? "🔒 Tertutup (Hanya Admin)" : "🔓 Terbuka (Semua Anggota)"}`,
        `• *Edit Info Grup:* ${meta.isLocked ? "🔒 Terkunci (Hanya Admin)" : "🔓 Terbuka"}`,
        `• *Peran Bot:* ${isBotAdmin ? "✅ Admin Grup" : "⚠️ Anggota Biasa"}`,
        "",
        "*Status Moderasi Bot*",
        `• Anti-Link WA (\`${defaultPrefix}antilink\`): *${settings.antilink ? "ON ✅" : "OFF ⚪"}*`,
        `• Sambutan Masuk (\`${defaultPrefix}welcome\`): *${settings.welcome ? "ON ✅" : "OFF ⚪"}*`,
        `• Sambutan Keluar (\`${defaultPrefix}goodbye\`): *${settings.goodbye ? "ON ✅" : "OFF ⚪"}*`,
        `• Mute Non-Admin (\`${defaultPrefix}mute\`): *${settings.muted ? "ON 🔇" : "OFF 🔊"}*`,
      ];

      if (!isBotAdmin) {
        lines.push(
          "",
          "💡 _Tips: Jadikan bot sebagai *Admin Grup* di HP Anda agar fitur `.antilink`, `.kick`, `.promote`, `.demote`, `.group`, dan `.del` berfungsi penuh._",
        );
      }

      if (meta.description) {
        const shortDesc =
          meta.description.length > 280
            ? `${meta.description.slice(0, 277)}...`
            : meta.description;
        lines.push("", "📝 *Deskripsi Grup:*", shortDesc);
      }

      await ctx.reply(lines.join("\n"));
    },
  };
}
