import { markInvalidInput, markCommandLimited } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import { formatJakartaTimestamp } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import {
  MAX_ACTIVE_REMINDERS_PER_USER,
  parseReminderCommandInput,
} from "../../services/scheduler/scheduler-service.js";

export function createRemindCommand(store: BotDatabase, defaultPrefix: string = ".", onScheduled?: (at: number) => void): Command {
  return {
    name: "remind",
    aliases: ["ingatkan", "reminder", "alarm"],
    category: "tools",
    description: "Buat pengingat waktu otomatis (mendukung durasi 15m/2h maupun jam WIB 07:30).",
    usage: "remind <10m | 2h | 07:30 | YYYY-MM-DD HH:mm> <pesan> | list | del <id>",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx, args, rawArgs) {
      const sub = (args[0] ?? "").trim().toLowerCase();

      if (!sub || sub === "help") {
        await ctx.reply(
          [
            "⏰ *Pengingat Otomatis (Zona Waktu WIB)*",
            `• \`${defaultPrefix}remind 15m Angkat jemuran\` — Dalam 15 menit`,
            `• \`${defaultPrefix}remind 1h30m Cek server\` — Dalam 1 jam 30 menit`,
            `• \`${defaultPrefix}remind 07:30 Rapat pagi\` — Pada jam 07:30 WIB`,
            `• \`${defaultPrefix}remind 2026-12-20 09:00 Bayar tagihan\` — Tanggal & jam spesifik`,
            `• \`${defaultPrefix}remind list\` — Lihat daftar pengingat aktif Anda`,
            `• \`${defaultPrefix}remind del <id>\` — Batalkan pengingat`,
            ctx.isGroup ? "Di grup hanya pengingat Anda di sini yang dapat dibatalkan." : "Lewat DM Anda bisa membatalkan pengingat sendiri dari semua chat.",
          ].join("\n"),
        );
        return;
      }

      if (sub === "list" || sub === "daftar") {
        const rows = store.listPendingRemindersForUser(
          ctx.senderId,
          ctx.isGroup ? ctx.chatId : undefined,
        );
        if (rows.length === 0) {
          await ctx.reply("📭 Anda belum memiliki pengingat aktif saat ini.");
          return;
        }

        const lines = [
          `⏰ *Daftar Pengingat Aktif (${rows.length}/${MAX_ACTIVE_REMINDERS_PER_USER})*`,
          ...rows.map(
            (r) =>
              `• \`#${r.id}\` — *${formatJakartaTimestamp(r.triggerAt)} WIB*\n  📝 ${r.message}`,
          ),
          "",
          `Ketik \`${defaultPrefix}remind del <id>\` untuk membatalkan.`,
        ];
        await ctx.reply(lines.join("\n"));
        return;
      }

      if (sub === "del" || sub === "hapus" || sub === "batal" || sub === "cancel") {
        const rawId = Number((args[1] ?? "").replace(/^#/, ""));
        if (!Number.isSafeInteger(rawId) || rawId <= 0) {
          markInvalidInput();
          await ctx.reply(`⚠️ Masukkan ID pengingat yang ingin dibatalkan. Contoh: \`${defaultPrefix}remind del 1\``);
          return;
        }

        const ok = store.cancelReminderById(rawId, ctx.senderId, {
          group: ctx.isGroup ? ctx.chatId : undefined, owner: ctx.isOwner,
        });
        if (!ok) {
          markInvalidInput();
          await ctx.reply(`❓ Pengingat \`#${rawId}\` tidak ditemukan atau sudah selesai.`);
          return;
        }

        await ctx.reply(`Pengingat \`#${rawId}\` berhasil dibatalkan.`);
        return;
      }

      const activeCount = store.countPendingRemindersForUser(ctx.senderId);
      if (activeCount >= MAX_ACTIVE_REMINDERS_PER_USER) {
        markCommandLimited();
        await ctx.reply(
          `⚠️ Anda sudah memiliki *${activeCount}* pengingat aktif (maksimal ${MAX_ACTIVE_REMINDERS_PER_USER}). Hapus salah satu dengan \`${defaultPrefix}remind list\` → \`${defaultPrefix}remind del <id>\`.`,
        );
        return;
      }

      let parsed;
      const now = Date.now();
      try {
        parsed = parseReminderCommandInput(rawArgs, now);
      } catch (err) {
        markInvalidInput();
        await ctx.reply(`⚠️ ${err instanceof Error ? err.message : String(err)}`);
        return;
      }

      if (!parsed) {
        markInvalidInput();
        await ctx.reply(
          [
            "⚠️ Format waktu atau pesan belum tepat.",
            `Contoh: \`${defaultPrefix}remind 20m Matikan kompor\` atau \`${defaultPrefix}remind 08:00 Standup pagi\``,
          ].join("\n"),
        );
        return;
      }

      const saved = store.createReminder({
        chatId: ctx.chatId,
        userId: ctx.senderId,
        message: parsed.message.slice(0, 500),
        triggerAt: parsed.triggerAtMs,
      });
      onScheduled?.(saved.triggerAt);
      const wibDay = (ms: number) => Math.floor((ms + 7 * 3600_000) / 86400_000);
      const tomorrow = wibDay(saved.triggerAt) === wibDay(now) + 1;

      await ctx.reply(
        [
          `✅ *Pengingat \`#${saved.id}\` Dijadwalkan!*`,
          `• *Waktu:* ${formatJakartaTimestamp(saved.triggerAt)} WIB${tomorrow ? " (besok)" : ""}`,
          `• *Pesan:* ${saved.message}`,
        ].join("\n"),
      );
    },
  };
}
