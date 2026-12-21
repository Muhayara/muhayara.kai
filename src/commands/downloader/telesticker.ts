import { packCommand, type PublicDownloads, type StickerTools } from "./public-links.js";

export function createTeleStickerCommand(dl: PublicDownloads, tools: StickerTools, token = "", prefix = ".") {
  return packCommand("telesticker", dl, tools, prefix, token);
}
