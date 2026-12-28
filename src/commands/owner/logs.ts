import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import type { Command } from "../../core/types.js";
import {
  formatJakartaTimestamp,
  resolveAuditFilterPreset,
  type AuditService,
} from "../../services/audit/audit-service.js";
import type { AuditLogRow } from "../../services/db/store.js";
import { jidToDigits } from "../../utils/jid.js";

const PAGE_SIZE = 12;

function badgeForRow(row: AuditLogRow): string {
  if (row.severity === "alert" || row.status === "blocked") return "🚨";
  if (row.severity === "error" || row.status === "failed") return "❌";
  if (row.status === "denied") return "⛔";
  if (row.status === "limited" || row.severity === "warning") return "⚠️";
  return "✅";
}

function summarizeDetail(detailJson: string): string {
  try {
    const obj = JSON.parse(detailJson) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof obj.err === "string" && obj.err) {
      parts.push(`err: ${obj.err.slice(0, 70)}`);
    }
    if (typeof obj.reason === "string" && obj.reason) {
      parts.push(`alasan: ${obj.reason}`);
    }
    if (typeof obj.platform === "string") {
      parts.push(`platform: ${obj.platform}`);
    }
    if (typeof obj.domain === "string") {
      parts.push(`host: ${obj.domain}`);
    }
    if (typeof obj.model === "string") {
      parts.push(`model: ${obj.model}`);
    }
    if (typeof obj.durationMs === "number") {
      parts.push(`${obj.durationMs}ms`);
    }
    if (typeof obj.filesCount === "number") {
      parts.push(`${obj.filesCount} file`);
    }
    return parts.length > 0 ? ` _(${parts.join(", ")})_` : "";
  } catch {
    return "";
  }
}

export function createLogsCommand(audit: AuditService, defaultPrefix: string = "."): Command {
  return {
    name: "logs",
    aliases: ["audit", "log"],
    category: "owner",
    description: "Lihat audit log standar Syslog/AAA, laporan masalah 24 jam, & filter insiden.",
    usage: "logs [stats|all|error|denied|security|dl|ai|sticker|admin|system|today|user <nomor>] [hal]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, args) {
      if (ctx.isGroup) {
        markCommandDenied();
        await ctx.reply("Laporan audit hanya tersedia lewat DM Owner. Kirim perintah ini di chat pribadi dengan bot.");
        return;
      }
      const sub = (args[0] ?? "all").trim().toLowerCase();

      if (sub === "help" || sub === "bantuan") {
        const helpLines = [
          "📜 *Panduan Audit Log AAA / Syslog*",
          `• \`${defaultPrefix}logs\` — 12 aktivitas terbaru + ringkasan cepat`,
          `• \`${defaultPrefix}logs stats\` — Laporan eksekutif & daftar masalah 24 jam terakhir`,
          `• \`${defaultPrefix}logs error [hal]\` — Khusus kegagalan command/provider & alert`,
          `• \`${defaultPrefix}logs denied [hal]\` — Percobaan akses tanpa izin`,
          `• \`${defaultPrefix}logs security [hal]\` — Insiden keamanan, ditolak & anti-spam`,
          `• \`${defaultPrefix}logs dl [hal]\` — Aktivitas downloader`,
          `• \`${defaultPrefix}logs ai [hal]\` — Aktivitas AI Assistant & Vision`,
          `• \`${defaultPrefix}logs sticker [hal]\` — Pembuatan stiker & sound sticker`,
          `• \`${defaultPrefix}logs admin [hal]\` — Perubahan whitelist/konfigurasi`,
          `• \`${defaultPrefix}logs system [hal]\` — Koneksi WA, startup & reconnect`,
          `• \`${defaultPrefix}logs today [hal]\` — Semua log sejak 00:00 WIB`,
          `• \`${defaultPrefix}logs user 628xxx [hal]\` — Lacak riwayat user tertentu`,
          `• \`${defaultPrefix}logexport [filter]\` — Ekspor laporan CSV ke chat WA`,
        ];
        await ctx.reply(helpLines.join("\n"));
        return;
      }

      if (sub === "stats" || sub === "report" || sub === "ringkasan" || sub === "masalah") {
        await ctx.reply(audit.formatExecutiveReport24h());
        return;
      }

      let preset = resolveAuditFilterPreset(sub, args[1]);
      let pageArgIndex = sub === "user" ? 2 : 1;

      // Izinkan `.logs 2` langsung lompat ke halaman 2 dari filter `all`
      if (!preset && /^\d+$/.test(sub)) {
        preset = resolveAuditFilterPreset("all");
        pageArgIndex = 0;
      }

      if (!preset) {
        markInvalidInput();
        await ctx.reply(
          `❓ Filter \`${sub}\` tidak dikenal. Ketik \`${defaultPrefix}logs help\` untuk melihat daftar filter.`,
        );
        return;
      }

      const rawPage = Number(args[pageArgIndex] ?? "1");
      const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
      const offset = (page - 1) * PAGE_SIZE;

      const { rows, total } = audit.query({
        ...preset.filter,
        limit: PAGE_SIZE,
        offset,
      });

      if (total === 0 || rows.length === 0) {
        await ctx.reply(`📭 Tidak ada data log untuk filter *${preset.label}* (Halaman ${page}).`);
        return;
      }

      const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
      const formattedRows = rows.map((r) => {
        const icon = badgeForRow(r);
        const actor = jidToDigits(r.actorId) || r.actorId;
        const namePart = r.actorName ? ` (${r.actorName})` : "";
        const targetPart = r.target ? ` → \`${r.target}\`` : "";
        const detailPart = summarizeDetail(r.detailJson);
        return `${icon} \`#${r.id}\` [${formatJakartaTimestamp(r.tsMs)}]\n   *${r.action}* [${r.severity.toUpperCase()}] oleh \`${actor}\`${namePart}${targetPart}${detailPart}`;
      });

      const header = [
        `📜 *AUDIT LOG AAA — ${preset.label.toUpperCase()}*`,
        `Halaman *${page}/${totalPages}* • Total cocok: *${total}* baris`,
        `Ketik \`${defaultPrefix}logs stats\` untuk laporan masalah 24 jam`,
        "",
        ...formattedRows,
      ];

      if (page < totalPages) {
        const nextCmd =
          sub === "user"
            ? `${defaultPrefix}logs user ${args[1]} ${page + 1}`
            : `${defaultPrefix}logs ${pageArgIndex === 0 ? "" : `${sub} `}${page + 1}`;
        header.push("", `➡️ Halaman berikutnya: \`${nextCmd}\``);
      }

      await ctx.reply(header.join("\n"));
    },
  };
}
