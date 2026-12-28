import { markCommandFailure } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import {
  extractDigits,
  isLidJid,
  isPnJid,
  jidToDigits,
  normalizeUserJid,
  toPnJid,
} from "../../utils/jid.js";

function normalizeIndonesianPhoneToPnJid(rawInput: string): string | null {
  let digits = extractDigits(rawInput);
  if (digits.startsWith("08") && digits.length >= 9) {
    digits = `62${digits.slice(1)}`;
  }
  if (digits.length < 8 || digits.length > 16) return null;
  return toPnJid(digits);
}

export function createAddMemberCommand(
  store: BotDatabase,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "addmember",
    aliases: ["undang", "invite", "addm"],
    category: "group",
    description: "Tambahkan anggota ke dalam grup menggunakan nomor telepon atau reply pesan.",
    usage: "addmember <nomor | reply pesan>",
    permission: "admin",
    groupOnly: true,
    cooldownMs: 8_000, // Cooldown aman anti-ban agar tidak dipakai mass-invite beruntun
    async run(ctx, _args, rawArgs) {
      const isBotAdmin = (await ctx.group?.isBotAdmin()) ?? false;
      if (!isBotAdmin) {
        await ctx.reply(
          "⚠️ Bot harus dijadikan *Admin Grup* terlebih dahulu di HP Anda untuk menambahkan anggota.",
        );
        return;
      }

      if (!ctx.group?.addParticipant) {
        await ctx.reply("⚠️ Operasi penambahan anggota belum tersedia pada koneksi ini.");
        return;
      }

      let targetPnJid: string | null = null;
      const trimmedArg = rawArgs.trim();

      if (trimmedArg) {
        targetPnJid = normalizeIndonesianPhoneToPnJid(trimmedArg);
      } else if (ctx.quoted?.senderId) {
        const normQuoted = normalizeUserJid(ctx.quoted.senderId);
        if (isPnJid(normQuoted)) {
          targetPnJid = normQuoted;
        } else if (isLidJid(normQuoted)) {
          targetPnJid = store.getPnForLid(normQuoted);
        }
      }

      if (!targetPnJid) {
        await ctx.reply(
          [
            "Masukkan nomor WhatsApp yang ingin ditambahkan ke grup (atau reply pesan lama orang tersebut).",
            `Contoh: \`${defaultPrefix}addmember 081234567890\` atau \`${defaultPrefix}undang 6281234567890\``,
            "_(Catatan: perintah `.add` khusus untuk mendaftarkan Whitelist Owner, sedangkan `.addmember` / `.undang` untuk memasukkan anggota ke grup)_",
          ].join("\n"),
        );
        return;
      }

      const targetDigits = jidToDigits(targetPnJid);
      const existing = await ctx.group.resolveTargetMember(targetDigits);
      if (existing) {
        await ctx.reply(`Nomor \`${targetDigits}\` sudah berada di dalam grup ini.`);
        return;
      }

      const outcome = await ctx.group.addParticipant(targetPnJid);
      const status = outcome.status;

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "GROUP_MOD",
        target: ctx.chatId,
        status: status === "200" ? "ok" : "failed",
        severity: status === "200" ? "info" : "warning",
        detail: {
          op: "add_member",
          member: targetPnJid,
          waStatus: status,
        },
      });

      if (status === "200") {
        const msg = `✅ Berhasil menambahkan @${targetDigits} ke dalam grup!`;
        if (ctx.replyWithMentions) {
          await ctx.replyWithMentions(msg, [targetPnJid]);
        } else {
          await ctx.reply(msg);
        }
        return;
      }

      markCommandFailure();
      if (status === "403") {
        const code = (await ctx.group.getInviteCode?.().catch(() => null)) ?? null;
        const lines = [
          `🔒 Privasi WhatsApp \`${targetDigits}\` menolak ditambahkan langsung ke grup oleh nomor yang belum disimpan di kontaknya (Kode \`403\`).`,
        ];
        if (code) {
          lines.push(
            "",
            "🔗 Bagikan link undangan grup ini kepadanya secara manual:",
            `https://chat.whatsapp.com/${code}`,
          );
        }
        await ctx.reply(lines.join("\n"));
        return;
      }

      if (status === "408") {
        await ctx.reply(
          `⏳ Nomor \`${targetDigits}\` baru saja keluar dari grup ini sehingga WhatsApp memberi jeda sebelum bisa dimasukkan kembali (Kode \`408\`). Gunakan \`${defaultPrefix}linkgrup\` untuk mengundangnya via tautan.`,
        );
        return;
      }

      if (status === "409") {
        await ctx.reply(`Nomor \`${targetDigits}\` sudah menjadi anggota grup ini.`);
        return;
      }

      await ctx.reply(
        `⚠️ Gagal menambahkan \`${targetDigits}\` (Status server WhatsApp: \`${status}\`). Pastikan nomor tersebut aktif di WhatsApp.`,
      );
    },
  };
}
