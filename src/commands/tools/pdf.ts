import type { Command } from "../../core/types.js";
import type { PdfBatches } from "./pdf-batch.js";

export function createPdfCommand(batches: PdfBatches): Command {
  return {
    name: "pdf", category: "tools", permission: "whitelist",
    description: "Opsi api mengunggah berkas ke iLoveAPI. Ubah foto menjadi PDF A4 tanpa crop, satu foto per halaman.",
    usage: "pdf [api] (balas foto) | pdf mulai | tambah | status | selesai [api] | batal",
    captureDraft: (ctx, args) => batches.capture("pdf", ctx, args),
    run: (ctx, _, raw) => batches.handle("pdf", ctx, raw),
  };
}
