import type { Command } from "../../core/types.js";
import type { StickerService } from "../../services/media/sticker-service.js";
import {
  buildSoundStickerCommandVariant,
  type SoundStickerDraftStore,
} from "./soundsticker.js";

export function createSoundStickerCropCommand(
  stickerService: StickerService,
  enabled: boolean,
  defaultPrefix: string = ".",
  draftStore?: SoundStickerDraftStore,
): Command {
  return buildSoundStickerCommandVariant({
    name: "ssoundc",
    aliases: ["stikersoundc", "sac", "stickersoundc"],
    description:
      "Buat Stiker Bersuara otomatis crop 1:1 tengah (maks 30s, < 950 KB, default 24fps) dari video atau foto + audio/VN.",
    usage: "ssoundc [64p|144p|256p|512p|hd] [30s] [60fps] [atas|bawah] [Nama Pack | Author]",
    defaultCropMode: "center",
    stickerService,
    enabled,
    defaultPrefix,
    draftStore,
  });
}
