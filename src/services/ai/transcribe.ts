import { withGroupSignal } from "../group-access.js";
import { rateLimited, reserveRequest } from "../health/quota.js";
import { computeQueue } from "../media/resources.js";
import { execFile } from "node:child_process";
import { openAsBlob } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { DEFAULT_MAX_INBOUND_MEDIA_BYTES, type OutboundMediaPayload } from "../../core/types.js";
import { assertSafePublicUrl, readProviderJson } from "../downloader/url-guard.js";
import { mediaFormats } from "../media/media-info.js";
import { LocalMediaError } from "../media/local-media.js";

const exec = promisify(execFile);
const endpoint = "https://api.groq.com/openai/v1/audio/transcriptions";
const responseSchema = z.object({ text: z.string().trim().max(80_000) });
const sampleRate = 16_000;
const maxSeconds = 300;
export const durationError = "Transkripsi maksimal 5 menit.";
export const speechSetup = "Groq Whisper belum dikonfigurasi. Owner perlu mengisi GROQ_API_KEY.";
export interface Speech {
  (input: string, ogg: string, language: "id" | "en" | "auto"): Promise<string>;
  checkAvailability?(): void;
}

async function prepareAudio(input: string, ogg: string) {
  const { size } = await stat(input);
  if (!size || size > DEFAULT_MAX_INBOUND_MEDIA_BYTES) throw new LocalMediaError("Audio kosong atau melebihi 35 MB.");
  // Count decoded samples instead of trusting container timestamps. Keep one extra
  // second to distinguish a five-minute file from an overlong one. Never upload video.
  const { stderr } = await exec("ffmpeg", [
    "-nostdin", "-hide_banner", "-nostats", "-loglevel", "info", "-xerror", "-n",
    "-protocol_whitelist", "file", "-format_whitelist", mediaFormats, "-threads", "1", "-filter_threads", "1", "-i", input,
    "-map", "0:a:0", "-vn", "-sn", "-dn", "-map_metadata", "-1", "-map_metadata:s:a", "-1", "-map_chapters", "-1",
    "-af", `aresample=${sampleRate},aformat=sample_fmts=s16:channel_layouts=mono,asetpts=N/SR/TB,atrim=end_sample=${sampleRate * (maxSeconds + 1)},volumedetect`,
    "-t", String(maxSeconds + 1), "-ar", String(sampleRate), "-ac", "1",
    "-c:a", "libopus", "-application", "voip", "-b:a", "32k", "-threads", "1", "-f", "ogg", ogg,
  ], { timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 128 * 1024, env: { PATH: process.env.PATH, LC_ALL: "C" } })
    .catch(() => { throw new LocalMediaError("Audio tidak ditemukan atau berkas tidak dapat dibaca."); });
  const samples = [...stderr.matchAll(/^\[Parsed_volumedetect_\d+ @ [^\]]+\] n_samples: (\d+)$/gm)]
    .reduce((sum, match) => sum + Number(match[1]), 0);
  if (samples > maxSeconds * sampleRate) throw new LocalMediaError(durationError);
  const peak = [...stderr.matchAll(/^\[Parsed_volumedetect_\d+ @ [^\]]+\] max_volume: (-?[\d.]+) dB$/gm)]
    .some(match => Number(match[1]) >= -52.3);
  if (!samples || !peak) throw new LocalMediaError("Tidak ada suara yang dikenali. Coba rekaman lebih jelas.");
}

export function groqSpeech(apiKey?: string): Speech | undefined {
  const key = apiKey?.trim();
  if (!key) return undefined;
  let limitedUntil = 0;
  const limited = () => new LocalMediaError(`Kuota Groq terbatas. Coba lagi dalam ${Math.max(1, Math.ceil((limitedUntil - Date.now()) / 1000))} detik.`);
  const checkAvailability = () => { if (Date.now() < limitedUntil) throw limited(); };
  const transcribe: Speech = async (input, ogg, language) => {
    checkAvailability();
    await computeQueue.add(() => prepareAudio(input, ogg));
    try {
      const form = new FormData();
      form.set("model", "whisper-large-v3-turbo");
      form.set("response_format", "json");
      if (language !== "auto") form.set("language", language);
      form.set("file", await openAsBlob(ogg, { type: "audio/ogg" }), "audio.ogg");
      await assertSafePublicUrl(endpoint);
      checkAvailability();
      reserveRequest("groq");
      const response = await fetch(endpoint, {
        method: "POST", headers: { Authorization: "Bearer " + key }, body: form,
        redirect: "error", signal: withGroupSignal(AbortSignal.timeout(60_000)),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 429) {
          limitedUntil = rateLimited("groq", response.headers.get("retry-after"));
          throw limited();
        }
        if ([401, 403].includes(response.status)) throw new LocalMediaError("Akses Groq ditolak. Owner perlu memeriksa kunci dan izin model.");
        if ([400, 413, 422].includes(response.status)) throw new LocalMediaError("Audio ditolak Groq. Coba rekaman lain.");
        throw new LocalMediaError("Layanan transkripsi Groq belum tersedia. Coba lagi nanti.");
      }
      const { text } = responseSchema.parse(await readProviderJson(response, 512 * 1024));
      if (!text) throw new LocalMediaError("Tidak ada suara yang dikenali. Coba rekaman lebih jelas.");
      return text;
    } catch (error) {
      if (error instanceof LocalMediaError) throw error;
      throw new LocalMediaError("Groq tidak merespons atau hasil transkripsi tidak valid. Coba lagi nanti.");
    }
  };
  transcribe.checkAvailability = checkAvailability;
  return transcribe;
}

export async function transcript(text: string, output: (ext: string) => string): Promise<string | OutboundMediaPayload> {
  if (text.length <= 3200) return "Transkrip\n" + text;
  const filePath = output("txt");
  await writeFile(filePath, text, { mode: 0o600, flag: "wx" });
  return { kind: "document", filePath, fileName: "transkrip.txt", mimetype: "text/plain" };
}
