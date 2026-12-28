import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import { sendConfirmed } from "../../core/delivery.js";
import { tempPath } from "../../services/active-temp.js";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { requireAccess } from "../../services/group-access.js";
import type { Command } from "../../core/types.js";
import {
  resolveAuditFilterPreset,
  type AuditService,
} from "../../services/audit/audit-service.js";

export function createLogExportCommand(
  audit: AuditService,
  tmpRoot: string,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "logexport",
    aliases: ["auditcsv", "exportlog"],
    category: "owner",
    description: "Ekspor audit log AAA menjadi file dokumen CSV yang aman dibuka di Excel.",
    usage: "logexport [all|error|denied|security|dl|ai|sticker|today|user <nomor>] [batas_baris]",
    permission: "owner",
    cooldownMs: 3_000,
    async run(ctx, args) {
      if (ctx.isGroup) {
        markCommandDenied();
        await ctx.reply("Laporan audit hanya tersedia lewat DM Owner. Kirim perintah ini di chat pribadi dengan bot.");
        return;
      }
      const sub = (args[0] ?? "all").trim().toLowerCase();
      const preset = resolveAuditFilterPreset(sub, args[1]);

      if (!preset) {
        markInvalidInput();
        await ctx.reply(
          `❓ Filter tidak valid. Contoh:\n• \`${defaultPrefix}logexport\`\n• \`${defaultPrefix}logexport error 1000\`\n• \`${defaultPrefix}logexport denied\`\n• \`${defaultPrefix}logexport user 6281234567890\``,
        );
        return;
      }

      const limitIdx = sub === "user" ? 2 : 1;
      const rawLimit = Number(args[limitIdx] ?? "500");
      const maxRows = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 5_000) : 500;

      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const token = crypto.randomBytes(4).toString("hex");
      const fileName = `audit_${sub}_${stamp}.csv`;
      const destPath = tempPath(tmpRoot, `export_${token}_${fileName}`);

      void ctx.react("⏳").catch(() => {});

      let created = false;
      try {
        const { rowCount, totalMatched } = await audit.exportCsvToFile({
          destPath,
          filter: preset.filter,
          maxRows,
        });

        created = true;
        requireAccess();
        if (rowCount === 0) {
          void ctx.react("📭").catch(() => {});
          await ctx.reply(`📭 Tidak ada baris audit log untuk filter *${preset.label}*.`);
          return;
        }

        await sendConfirmed(ctx, {
          kind: "document",
          filePath: destPath,
          fileName,
          mimetype: "text/csv",
          caption: [
            "📁 *Ekspor Audit Log AAA (CSV)*",
            `• Filter: *${preset.label}*`,
            `• Baris diekspor: *${rowCount}* dari *${totalMatched}* cocok`,
            "• Proteksi CSV Formula Injection: Aktif",
          ].join("\n"),
        });

        await ctx.react("✅").catch(() => {});
      } finally {
        if (created) await fs.rm(destPath, { force: true });
      }
    },
  };
}
