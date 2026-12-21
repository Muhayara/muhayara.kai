import type { Command } from "../../core/types.js";
import type { PdfBatches } from "./pdf-batch.js";

export function createPdfCommand(batches: PdfBatches): Command {
  return {
    name: "pdf", category: "tools", permission: "whitelist",
    description: "Ubah foto menjadi PDF A4 tanpa crop, satu foto per halaman.",
    usage: "pdf (balas foto) | pdf mulai | tambah | status | selesai | batal",
    run: (ctx, _, raw) => batches.handle("pdf", ctx, raw),
  };
}
