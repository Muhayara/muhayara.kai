import { z } from "zod";
import type { Command } from "../../core/types.js";
import { markCommandDenied, markInvalidInput } from "../../services/health/command-perf.js";
import type { Wrapped } from "../../services/wrapped.js";
import { isLidJid, isPnJid, normalizeUserJid } from "../../utils/jid.js";

const period = z.enum(["minggu","bulan","tahun","all"]);
const option = z.enum(["on","off","hapus"]);
const usage = "wrapped [grup | download] [minggu | bulan | tahun | all] atau .wrapped on/off/hapus";

export function createWrappedCommand(wrapped: Wrapped): Command {
  return {
    name: "wrapped", category: "general", permission: "whitelist", cooldownMs: 1500, usage,
    description: "Rekap pribadi di DM atau rekap grup oleh admin. Bawaan bulan berjalan.",
    async run(ctx,args) {
      const [action,...rest] = args.map(a => a.toLowerCase());
      const group = action === "grup", downloads = action === "download";
      const peer = normalizeUserJid(ctx.chatId);
      const privateChat = !ctx.isGroup && !ctx.raw.key?.fromMe &&
        ((isPnJid(peer) && peer === ctx.senderPn) || (isLidJid(peer) && peer === ctx.senderLid));
      const preference = option.safeParse(action);
      const control = preference.success && !rest.length && ctx.isGroup && !ctx.raw.key?.fromMe;
      if (group ? !ctx.isGroup || !(ctx.isOwner || await ctx.group?.isSenderAdmin()) : !privateChat && !control) {
        markCommandDenied();
        await ctx.reply(group ? "Gunakan .wrapped grup di grup sebagai admin atau Owner." : "Rekap pribadi hanya tersedia di DM bot.");
        return;
      }
      const jid = ctx.senderPn ?? ctx.senderId;
      if (preference.success && !rest.length) {
        wrapped.preference(jid, preference.data);
        await ctx.reply({
          on:"Pencatatan Wrapped aktif mulai sekarang.",
          off:"Pencatatan Wrapped dijeda. Riwayat tetap ada hingga masa retensi berakhir.",
          hapus:"Riwayat Wrapped dihapus dan pencatatan dijeda. Statistik .mystats, audit dan backup lama tetap terpisah.",
        }[preference.data]);
        return;
      }
      const input = group || downloads ? rest : args;
      const parsed = period.safeParse(input[0]?.toLowerCase() ?? "bulan");
      if (input.length > 1 || !parsed.success) {
        markInvalidInput();
        await ctx.reply("Gunakan ." + usage);
        return;
      }
      await ctx.reply(wrapped.report(group ? ctx.chatId : jid,group,parsed.data,downloads), { linkPreview:false });
    },
  };
}
