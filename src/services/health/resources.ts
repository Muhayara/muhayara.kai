import { pdfWork, soundCancellation } from "../media/input-kind.js";
import { activeServiceBytes, hostMemory } from "../../utils/memory.js";
import type { GuardSnapshot } from "./resource-guard.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { versionReport } from "./version.js";
import { promisify } from "node:util";
import type { AppEnv } from "../../config/env.js";
import type { InboundMediaDescriptor } from "../../core/types.js";
import { measureEventLoopLagMs } from "../../utils/system-info.js";
import { pdfPython, pdfWorker } from "../media/pdf.js";
import { serviceMemory, smallHost } from "../media/resources.js";
import type { QueueSnapshot } from "./health-service.js";

const exec = promisify(execFile);
async function probe(bin: string, args: string[]) {
  try {
    const { stdout } = await exec(bin, args, { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
      env: { PATH: process.env.PATH, LANG: "C" } });
    return stdout;
  } catch { return ""; }
}
const mb = (value?: number) => value === undefined ? "n/a" : (value / 1048576).toFixed(1) + " MiB";
const download = new Set(["dl","ulang","ig","tt","yt","yta","play","x","reddit","fb","threads","pin","capcut","spotify","soundcloud"]);

export class ResourceMonitor {
  private readonly cache = new Map<string, { until: number; result: Promise<string> }>();
  constructor(private readonly env: AppEnv, private readonly run = probe,
    private readonly guard?: () => GuardSnapshot) {}

  // Cache in-flight probes as well. The set of commands/arguments is fixed here.
  private get(bin: string, ...args: string[]) {
    const key = [bin, ...args].join("\0");
    const entry = this.cache.get(key);
    if (entry && Date.now() < entry.until) return entry.result;
    const result = this.run(bin, args);
    this.cache.set(key, { until: Date.now() + 60_000, result });
    return result;
  }

  private async pdf() {
    const result = await this.get(pdfPython(), "-I", "-c",
      [
        "import sys", "print(sys.version.split()[0])",
        "try: import pikepdf; print('pikepdf')", "except Exception: pass",
        "try: from PIL import Image, ImageOps; print('Pillow')", "except Exception: pass",
      ].join("\n"));
    return { Python: /^3\./.test(result), pikepdf: result.includes("pikepdf"),
      Pillow: result.includes("Pillow"), worker: existsSync(pdfWorker) };
  }

  private encoders() { return this.get("ffmpeg", "-hide_banner", "-encoders"); }
  private async audioFilters() {
    const filters = await this.get("ffmpeg", "-hide_banner", "-filters");
    return ["aresample", "aformat", "asetpts", "atrim", "volumedetect"].every(f => filters.includes(" " + f + " "));
  }
  private ffprobe() { return this.get("ffprobe", "-version"); }

  async check(name: string, args: string[], media?: InboundMediaDescriptor) {
    const option = args[0]?.toLowerCase();
    if (soundCancellation(name, option) || (name === "yt" && args.length === 1 && option === "0")) return;
    if (pdfWork(name, option, !!media) || (name === "compresspdf" && media)) {
      if (!Object.values(await this.pdf()).every(Boolean)) return "Alat PDF belum siap. Owner perlu memeriksa Python, pikepdf, Pillow dan worker PDF.";
      return;
    }
    if (name === "ytsummary" && args.length && !await this.get("yt-dlp", "--version"))
      return "yt-dlp belum siap. Hubungi Owner.";
    const speech = (name === "transcribe" && media) ||
      (name === "ytsummary" && args.some(a => a.toLowerCase() === "audio"));
    if (speech) {
      if (!this.env.groqApiKey) return "Groq Whisper belum dikonfigurasi. Hubungi Owner.";
      if (!await this.audioFilters())
        return "Filter audio FFmpeg belum siap. Hubungi Owner.";
    }
    const sound = media && (name === "ssound" || name === "ssoundc");
    const video = media && (media.kind === "video" || media.mimetype?.startsWith("video/"));
    const sticker = sound || (name === "s" && video);
    const need = [
      ...(sticker ? ["libwebp"] : []),
      ...(sound || speech || (media && name === "tovn") ? ["libopus"] : []),
      ...(media && name === "tomp3" ? ["libmp3lame"] : []),
    ];
    if (need.length) {
      const available = await this.encoders();
      if (need.some(e => !available.includes(" " + e + " "))) return "Encoder FFmpeg belum siap. Hubungi Owner.";
    }
    if ((sticker || (media && name === "mediainfo") || (video && name === "compress") ||
        (download.has(name) && (args.length || media))) && !await this.ffprobe())
      return "FFprobe belum siap. Hubungi Owner.";
  }

  async report(queues: readonly QueueSnapshot[]) {
    const enc = await this.encoders();
    const py = await this.pdf();
    const version = await versionReport();
    const keys = { Groq: this.env.groqApiKey, CloudConvert: this.env.cloudConvertApiKey,
      iLoveAPI: this.env.ilovePdfPublicKey, Telegram: this.env.telegramBotToken,
      Gemini: this.env.geminiApiKey, JereXD: this.env.jerexdApiKeys?.length, RapidAPI: this.env.rapidApiKey };
    const flag = (value: unknown) => value && !(typeof value === "string" && /^your_.*_here$/i.test(value)) ? "✓" : "–";
    const tools = ["ffmpeg " + flag(enc), "ffprobe " + flag(await this.ffprobe()),
      "yt-dlp " + flag(await this.get("yt-dlp", "--version"))];
    const lag = await measureEventLoopLagMs();
    const mem = serviceMemory();
    const host = hostMemory();
    const guard = this.guard?.();
    return [
      "*Sumber daya layanan*",
      version,
      "RAM server " + mb(host.used) + " / " + mb(host.total) + " • RSS Node " + mb(process.memoryUsage.rss()),
      ...(mem ? [
        "RAM layanan aktif " + mb(activeServiceBytes(mem)) + " / " + mb(mem.limit),
        "RAM cgroup total " + mb(mem.current) + " • puncak " + mb(mem.peak),
      ] : ["cgroup tidak tersedia"]),
      "Swap layanan " + mb(mem?.swap) + " • OOM kill " + (mem?.oom ?? "n/a") + " • event loop " + lag.toFixed(1) + " ms",
      ...(guard ? [
        "Resource Guard • " + guard.level + " (" + guard.reason + ")",
        "Pekerjaan berat " + guard.running + " aktif • batas " + guard.slots + " • " + guard.limited + " ditolak/kedaluwarsa sejak mulai",
      ] : []),
      "Batas transkode " + (smallHost ? "1080p" : "4K"),
      "Aktif / menunggu",
      ...queues.map(q => q.name + " " + q.running + "/" + q.queued),
      tools.join(" • "),
      ["libx264","libwebp","libopus","libmp3lame","aac"].map(k => k + " " + flag(enc.includes(" " + k + " "))).join(" • "),
      "PDF • " + Object.entries(py).map(([key, ready]) => key + " " + flag(ready)).join(" • "),
      "Whisper Groq whisper-large-v3-turbo • filter audio " + flag(await this.audioFilters()),
      "Kunci terisi (tanpa uji kuota)",
      Object.entries(keys).map(([name, value]) => name + " " + flag(value)).join(" • "),
    ].join("\n");
  }
}
