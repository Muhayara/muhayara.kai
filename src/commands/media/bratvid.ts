import type { LocalMedia } from "./local-job.js";
import { bratCommand } from "./brat.js";

export function createBratVidCommand(service: LocalMedia, prefix = ".") {
  return bratCommand(service, prefix, true);
}
