import { markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import type { PdfApi } from "../../services/media/ilovepdf.js";
import { stat } from "node:fs/promises";
import type { Command } from "../../core/types.js";
import { formatBytesCompact } from "../../services/health/health-service.js";
import { downloadPdfInput, isPdf, processPdf } from "../../services/media/pdf.js";
import { runLocalJob, type LocalMedia } from "../media/local-job.js";

export function createCompressPdfCommand(service: LocalMedia, prefix = ".", api?: PdfApi): Command {
  return {
    name: "compresspdf", category: "tools", permission: "whitelist", cooldownMs: 3000,
    description: "Kompres PDF lokal. Opsi api mengunggah PDF ke iLoveAPI dan memakai kredit.",
    usage: "compresspdf [api] (balas PDF)",
    async run(ctx, args) {
      const media = ctx.media ?? ctx.quoted?.media;
      const remote = args.length === 1 && args[0]?.toLowerCase() === "api";
      if (!media || !isPdf(media) || (args.length && !remote)) {
        markInvalidInput();
        await ctx.reply(`Balas dokumen PDF dengan ${prefix}compresspdf [api]. Opsi api mengunggah file ke iLoveAPI. Maksimal 30 MB dan 100 halaman.`);
        return;
      }
      if (remote && !api) { markCommandFailure("belum dikonfigurasi"); await ctx.reply("iLoveAPI belum dikonfigurasi. Gunakan perintah tanpa api."); return; }
      await runLocalJob(ctx, service, remote ? "analysis" : "heavy", async output => {
        const { file, size } = await downloadPdfInput(ctx, media);
        try {
          const filePath = output("pdf");
          const { pages, optimized } = remote && api
            ? { pages: await api("compress", [file.filePath], filePath), optimized: false }
            : await processPdf("compress", [file.filePath], filePath);
          const result = (await stat(filePath)).size;
          if (result >= size) return "PDF tidak menjadi lebih kecil. Gunakan file asli.";
          const saved = (100 * (size - result) / size).toFixed(1);
          return {
            kind: "document", filePath, mimetype: "application/pdf", fileName: "kompres.pdf",
            caption: `${remote ? "iLoveAPI • " : ""}${pages} halaman • ${formatBytesCompact(size)} → ${formatBytesCompact(result)} (hemat ${saved}%)` +
              (optimized ? "\nFoto dikompresi ulang." : ""),
          };
        } finally { file.cleanup(); }
      });
    },
  };
}
