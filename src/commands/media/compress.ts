import { z } from "zod";
import type { Command } from "../../core/types.js";
import { compressMedia } from "../../services/media/compress.js";
import { mediaKind, runLocalJob, withInput, type LocalMedia } from "./local-job.js";

const options = z.array(z.enum(["24fps", "doc"])).max(2);

export function createCompressCommand(service: LocalMedia, prefix = "."): Command {
  return {
    name: "compress", category: "media", permission: "whitelist", cooldownMs: 3000,
    usage: "compress [24fps] [doc] (balas foto/video)",
    description: "Perkecil foto atau video. Opsi doc menjaga berkas hasil dari kompresi ulang WhatsApp.",
    async run(ctx, args) {
      const media = ctx.media ?? ctx.quoted?.media;
      const kind = media && mediaKind(media);
      const parsed = options.safeParse(args.map(a => a.toLowerCase()));
      const flags = new Set(parsed.data);
      if (!media || (kind !== "image" && kind !== "video") ||
          !parsed.success || args.length !== flags.size ||
          (kind !== "video" && flags.has("24fps"))) {
        await ctx.reply(`Balas foto atau video dengan ${prefix}compress. Tambahkan 24fps untuk video atau doc untuk hasil dokumen.`);
        return;
      }
      const video = kind === "video";
      await runLocalJob(ctx, service, video ? "heavy" : "light", output =>
        withInput(ctx, media, input => compressMedia(input, output, video, flags.has("24fps"), flags.has("doc"))));
    },
  };
}
