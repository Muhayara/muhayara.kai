import { stat } from "node:fs/promises";
import type { Command } from "../../core/types.js";
import { formatBytesCompact } from "../../services/health/health-service.js";
import { downloadPdfInput, isPdf, processPdf } from "../../services/media/pdf.js";
import { runLocalJob, type LocalMedia } from "../media/local-job.js";

export function createCompressPdfCommand(service: LocalMedia, prefix = "."): Command {
  return {
    name: "compresspdf", category: "tools", permission: "whitelist", cooldownMs: 3000,
    description: "Perkecil PDF hingga 30 MB. Foto bisa dikompresi ulang, teks tetap berupa teks.",
    usage: "compresspdf (balas PDF)",
    async run(ctx, args) {
      const media = ctx.media ?? ctx.quoted?.media;
      if (!media || !isPdf(media) || args.length) {
        await ctx.reply(`Balas dokumen PDF dengan ${prefix}compresspdf. Maksimal 30 MB dan 100 halaman.`);
        return;
      }
      await runLocalJob(ctx, service, "heavy", async output => {
        const { file, size } = await downloadPdfInput(ctx, media);
        try {
          const filePath = output("pdf");
          const { pages, optimized } = await processPdf("compress", [file.filePath], filePath);
          const result = (await stat(filePath)).size;
          if (result >= size) return "PDF tidak menjadi lebih kecil. Gunakan file asli.";
          const saved = (100 * (size - result) / size).toFixed(1);
          return {
            kind: "document", filePath, mimetype: "application/pdf", fileName: "kompres.pdf",
            caption: `${pages} halaman • ${formatBytesCompact(size)} → ${formatBytesCompact(result)} (hemat ${saved}%)` +
              (optimized ? "\nFoto dikompresi ulang." : ""),
          };
        } finally { file.cleanup(); }
      });
    },
  };
}
