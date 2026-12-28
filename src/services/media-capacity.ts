import { statSync } from "node:fs";
import type { BotContext, Command } from "../core/types.js";
import { CommandJobs } from "./command-jobs.js";
import { formatQueueWait, MediaJobQueue, MediaQueueFullError } from "./media-job-queue.js";

// A metadata query, draft control or text-only command must not wait for an upload.
export function producesMedia(command: Command, args: string[]): boolean {
  const first = args[0]?.toLowerCase();
  if (command.name === "redact") return first === "metadata" || first === "konfirmasi";
  if (command.name === "receipt") return first === "simpan";
  if (command.name === "errors") return first === "export";
  if (command.name === "yt") return false; // Claims its menu version before waiting.
  if (command.name === "pdf" || command.name === "mergepdf")
    return first === "selesai" || (command.name === "pdf" && (!first || first === "api"));
  if (["ttsticker", "telesticker"].includes(command.name)) return !!first && /^\d+$/.test(first);
  if (["ssound", "ssoundc"].includes(command.name) && first === "batal") return false;
  return (command.category === "media" && command.name !== "mediainfo") ||
    (command.category === "downloader" && command.name !== "mystats") ||
    ["qr", "compresspdf", "logexport"].includes(command.name);
}

export class MediaCapacity {
  private readonly producers: MediaJobQueue;
  private files = 0;
  private bytes = 0;
  private queuedBytes = 0;

  get waitingBytes() { return this.queuedBytes; }

  constructor(
    readonly limitBytes = 256 * 1024 * 1024,
    readonly limitJobs = 6,
    private readonly maxSingleBytes = limitBytes,
  ) {
    this.producers = new MediaJobQueue(limitJobs, limitJobs);
  }

  snapshot() {
    return { outstanding: this.files, bytes: this.bytes, waiting: this.producers.size };
  }

  // Keep the slot until the command has sent and cleaned up its output.
  // A waiting ticket is replaced by the command's own processing tickets on admission.
  run<T>(ctx: BotContext, task: () => Promise<T>): Promise<T> {
    return this.producers.add(async () => {
      if (this.files >= this.limitJobs || this.bytes >= this.limitBytes) throw new MediaQueueFullError();
      return task();
    }, (ahead, id) => ctx.reply(formatQueueWait(ahead, id)), cancel => {
      if (this.producers.pending < this.limitJobs) return;
      const ticket = CommandJobs.register(cancel);
      if (!ticket) return;
      return { id: ticket.id, start: ticket.finish, finish() {} };
    });
  }

  // A batch or a direct Sender call can bypass the one-command/one-file assumption.
  // Check actual sizes atomically and retain the budget through ACK settlement.
  async upload<T>(paths: readonly string[], send: (startUpload: () => void) => Promise<T>): Promise<T> {
    if (this.files >= this.limitJobs) throw new MediaQueueFullError();
    const size = paths.reduce((total, file) => total + statSync(file).size, 0);
    // Allow one configured large document only while it has exclusive use.
    const exclusive = !this.files && paths.length === 1 && size <= this.maxSingleBytes;
    if (!exclusive && size > this.limitBytes - this.bytes) throw new MediaQueueFullError();
    this.files++;
    this.bytes += size;
    this.queuedBytes += size;
    let waiting = true;
    const startUpload = () => {
      if (waiting) this.queuedBytes -= size;
      waiting = false;
    };
    try { return await send(startUpload); }
    finally { startUpload(); this.files--; this.bytes -= size; }
  }
}
