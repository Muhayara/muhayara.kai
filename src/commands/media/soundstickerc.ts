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
      "Buat Stiker Bersuara otomatis crop 1:1 tengah (center) dari video 9:16/16:9 atau foto + audio/VN.",
    usage: "ssoundc [atas|bawah] [Nama Pack | Author]",
    defaultCropMode: "center",
    stickerService,
    enabled,
    defaultPrefix,
    draftStore,
  });
}
