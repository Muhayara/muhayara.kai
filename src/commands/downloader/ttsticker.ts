import { packCommand, type PublicDownloads, type StickerTools } from "./public-links.js";

export function createTtStickerCommand(dl: PublicDownloads, tools: StickerTools, prefix = ".") {
  return packCommand("ttsticker", dl, tools, prefix);
}
