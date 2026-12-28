import { statSync } from "node:fs";
import type { BotContext, Command } from "../core/types.js";
import { inspectable, mediaKind } from "./media/input-kind.js";
import { CommandJobs } from "./command-jobs.js";
import { markCommandLimited } from "./health/command-perf.js";
import type { AdaptiveResourceGuard } from "./health/resource-guard.js";
import { formatQueueWait, MediaWaitExpired, MediaJobQueue, MediaQueueFullError } from "./media-job-queue.js";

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
  if (["ssound", "ssoundc"].includes(command.name) && ["batal", "reset", "cancel"].includes(first ?? "")) return false;
  return (command.category === "media" && command.name !== "mediainfo") ||
    (command.category === "downloader" && command.name !== "mystats") ||
    ["qr", "compresspdf", "logexport"].includes(command.name);
}

// The YouTube handler admits only the actual download after validating its menu.
function heavyMedia(command: Command, args: string[], ctx: BotContext, producer: boolean): boolean {
  const first = args[0]?.toLowerCase();
  const media = ctx.media ?? ctx.quoted?.media;
  switch (command.name) {
    case "pdf": case "mergepdf":
      return producer || (!!media && (first === "mulai" || first === "tambah" || !first));
    case "redact": return !ctx.isGroup && (first === "konfirmasi" ||
      (!!media && ["cek", "pilih", "metadata"].includes(first ?? "")));
    case "mediainfo": return !!ctx.quoted?.media && inspectable(ctx.quoted.media);
    case "receipt":
      return !ctx.isGroup && !ctx.raw.key?.fromMe && first === "api" && args.length === 1 &&
        !!media && mediaKind(media) === "image" && !ctx.viewOnceMedia && !ctx.quoted?.viewOnceMedia &&
        !media.rawMediaMessage?.viewOnce;
    // Even a small compressed image may require a large decode and a QR worker.
    case "scanqr": case "imgprompt": return !!media && mediaKind(media) === "image";
    case "transcribe": return !!media;
    case "ytsummary": return (first === "transcript" ? args[1]?.toLowerCase() : first) === "audio";
    case "s": case "wm": case "toimg":
      return !!media && (media.kind === "video" || media.isAnimated || !!media.pairedAudioMessage ||
        /^(video\/|image\/gif)/i.test(media.mimetype));
    default: return producer && (command.category === "downloader" ||
      ["ssound", "ssoundc", "bratvid", "tovn", "tomp3", "compress", "hd", "removebg",
        "compresspdf"].includes(command.name));
  }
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
    private readonly guard?: AdaptiveResourceGuard,
  ) {
    this.producers = new MediaJobQueue(limitJobs, limitJobs);
    if (guard) guard.onChange = () => this.producers.pump();
  }

  snapshot() {
    return { outstanding: this.files, bytes: this.bytes, waiting: this.producers.size };
  }

  // Reject before cold preflight probes can spawn processes. Admission checks
  // again after async probes and for .yt downloads selected inside the handler.
  rejectCritical(ctx: BotContext, command: Command, args: string[]) {
    if (this.guard?.critical && heavyMedia(command, args, ctx, producesMedia(command, args)))
      return this.limit(ctx);
  }

  private async limit(ctx: BotContext, message = "Memori server hampir penuh. Coba lagi sebentar.") {
    if (this.guard) this.guard.limited++;
    markCommandLimited();
    await ctx.reply(message);
  }

  runCommand(ctx: BotContext, command: Command, args: string[], task: () => Promise<void>, signal?: AbortSignal) {
    const producer = producesMedia(command, args);
    const heavy = !!this.guard && heavyMedia(command, args, ctx, producer);
    return heavy || producer ? this.run(ctx, task, heavy, producer, signal) : task();
  }

  // One shared rotation and waiting budget. Only admitted heavy jobs consume
  // guard slots. The upload budget remains independent of CPU/RAM pressure.
  async run(ctx: BotContext, task: () => Promise<void>, heavy = true, producer = true, signal?: AbortSignal): Promise<void> {
    const guard = heavy ? this.guard : undefined;
    if (guard?.critical) return this.limit(ctx);
    const blocked = guard && !guard.ready();
    let admitted = false;
    try {
      await this.producers.add(async () => {
        admitted = true;
        if (producer && (this.files >= this.limitJobs || this.bytes >= this.limitBytes)) throw new MediaQueueFullError();
        if (guard) guard.running++;
        try { await task(); }
        finally { if (guard) guard.running--; }
      }, (ahead, id) => ctx.reply(formatQueueWait(ahead, id) +
        (blocked && !admitted ? " Server sibuk. Batas tunggu 60 detik." : "")), cancel => {
        if (!blocked && this.producers.pending < this.limitJobs) return;
        const ticket = CommandJobs.register(cancel);
        if (!ticket) return;
        return { id: ticket.id, start: ticket.finish, finish() { if (!admitted) ticket.finish(); } };
      }, guard && { ready: guard.ready, maxWaitMs: 60_000 }, signal);
    } catch (error) {
      if (!(error instanceof MediaWaitExpired)) throw error;
      await this.limit(ctx, "Batas tunggu 60 detik tercapai. Pekerjaan belum dimulai. Coba lagi sebentar.");
    }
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
