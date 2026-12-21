import { fileCommand, type PublicDownloads } from "./public-links.js";

export function createMediaFireCommand(dl: PublicDownloads, prefix = ".") {
  return fileCommand("mediafire", dl, prefix);
}
