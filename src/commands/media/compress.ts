import { markInvalidInput, markCommandFailure, preparationNotice } from "../../services/health/command-perf.js";
import { z } from "zod";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type Command } from "../../core/types.js";
import { LocalMediaError } from "../../services/media/local-media.js";
import { compressMedia } from "../../services/media/compress.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "./local-job.js";

const options = z.array(z.enum(["24fps", "doc"])).max(2);

export function createCompressCommand(service: LocalMedia, prefix = ".", apiKey?: string): Command {
  return {
    name: "compress", category: "media", permission: "whitelist", cooldownMs: 3000,
    usage: "compress [24fps] [doc] (balas foto/video)",
    description: "Unggah foto atau video ke CloudConvert untuk kompresi. Opsi doc menjaga berkas hasil dari kompresi ulang WhatsApp.",
    async run(ctx, args) {
      const media = ctx.media ?? ctx.quoted?.media;
      const kind = media && mediaKind(media);
      const parsed = options.safeParse(args.map(a => a.toLowerCase()));
      const flags = new Set(parsed.data);
      if (!media || (kind !== "image" && kind !== "video") ||
          !parsed.success || args.length !== flags.size ||
          (kind !== "video" && flags.has("24fps"))) {
        markInvalidInput();
        await ctx.reply(`Balas foto atau video dengan ${prefix}compress. File dikirim ke CloudConvert. Tambahkan 24fps untuk video atau doc untuk hasil dokumen.`);
        return;
      }
      const video = kind === "video";
      const key = apiKey?.trim();
      if (!key) {
        markCommandFailure("belum dikonfigurasi");
        await ctx.reply("CloudConvert belum dikonfigurasi. Owner perlu mengisi CLOUDCONVERT_API_KEY.");
        return;
      }
      if ((media.fileLengthBytes ?? 0) > DEFAULT_MAX_INBOUND_MEDIA_BYTES) {
        markInvalidInput();
        await ctx.reply("Batas media 35 MB.");
        return;
      }
      if (video && (media.seconds ?? 0) > 600) {
        markInvalidInput();
        await ctx.reply("Gunakan video maksimal 10 menit.");
        return;
      }
      await runLocalJob(ctx, service, "cloudconvert", async output => {
        // Overlap the notice with the WhatsApp download, but do not upload if the notice failed.
        const notice = preparationNotice(() => ctx.reply("Menyiapkan media untuk kompresi lewat CloudConvert…")).catch(() => undefined);
        return withInput(ctx, media, async input => {
          if (!await notice) throw new LocalMediaError("Pemberitahuan gagal dikirim. Media tidak diunggah.");
          return compressMedia(key, input, output, video, flags.has("24fps"), flags.has("doc"));
        });
      });
    },
  };
}
