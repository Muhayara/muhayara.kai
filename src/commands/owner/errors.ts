import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { z } from "zod";
import { sendConfirmed } from "../../core/delivery.js";
import type { Command } from "../../core/types.js";
import { tempPath } from "../../services/active-temp.js";
import { markCommandDenied, markCommandFailure, markInvalidInput } from "../../services/health/command-perf.js";
import type { IncidentJournal } from "../../services/health/incidents.js";

const argsSchema = z.array(z.string().max(32).toLowerCase()).max(2);
const usage = "errors [7d | nama_command | ID | selesai ID | export 7d]";

export function createErrorsCommand(journal: IncidentJournal, tmpRoot: string,
  resolve: (trigger: string) => string | undefined): Command {
  return {
    name: "errors", category: "owner", permission: "owner", cooldownMs: 3000, usage,
    description: "Insiden perintah, penyebab dan tren. Khusus DM Owner.",
    async run(ctx, args) {
      if (!ctx.isOwner || ctx.isGroup) {
        markCommandDenied();
        await ctx.reply("Laporan insiden hanya tersedia di DM Owner.");
        return;
      }
      const parsed = argsSchema.safeParse(args);
      const [a, b] = parsed.success ? parsed.data : [undefined, undefined];
      let text: string | undefined;
      let csv: string | undefined;
      try {
        if (parsed.success) {
          if (!a || (a === "7d" && !b)) text = journal.report(!!a);
          else if (a === "export" && b === "7d") csv = journal.exportWeek();
          else {
            const id = a === "selesai" ? b : !b ? a : undefined;
            const cmd = !b && resolve(a.replace(/^[.!/]/, ""));
            if (cmd) text = journal.report(true, cmd);
            else if (id && id !== "export" && /^e[a-z0-9]{3,9}$/.test(id)) text = journal.detail(parseInt(id.slice(1), 36), a === "selesai");
          }
        }
      } catch {
        markCommandFailure();
        await ctx.reply("Jurnal insiden tidak dapat dibaca. Periksa .health dan ruang penyimpanan.");
        return;
      }
      if (csv) {
        const filePath = tempPath(tmpRoot, "incidents_" + randomUUID() + ".csv");
        try {
          await writeFile(filePath, csv, { flag: "wx", mode: 0o600 });
          await sendConfirmed(ctx, {
            kind: "document", filePath, fileName: "insiden-7d.csv", mimetype: "text/csv",
            caption: "Ringkasan 7 hari WIB • maksimal 5.000 kelompok insiden."
          });
        } finally { await rm(filePath, { force: true }); }
        return;
      }
      if (!text) markInvalidInput();
      await ctx.reply(text ?? "Gunakan ." + usage, { linkPreview: false });
    },
  };
}
