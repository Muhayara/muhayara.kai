import type { Command } from "../../core/types.js";
import type { PdfBatches } from "./pdf-batch.js";

export function createMergePdfCommand(batches: PdfBatches): Command {
  return {
    name: "mergepdf", category: "tools", permission: "whitelist",
    description: "Gabungkan 2–10 PDF sesuai urutan penambahan. Balas tiap PDF dengan mergepdf tambah.",
    usage: "mergepdf mulai | tambah | status | selesai | batal",
    run: (ctx, _, raw) => batches.handle("mergepdf", ctx, raw),
  };
}
