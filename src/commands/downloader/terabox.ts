import { fileCommand, type PublicDownloads } from "./public-links.js";

export function createTeraBoxCommand(dl: PublicDownloads, prefix = ".") {
  return fileCommand("terabox", dl, prefix);
}
