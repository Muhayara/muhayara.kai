import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { mediaFormats } from "../media/media-info.js";
import { LocalMediaError } from "../media/local-media.js";
import type { OutboundMediaPayload } from "../../core/types.js";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("../../../scripts/transcribe.py", import.meta.url));
const python = fileURLToPath(new URL("../../../.venv/bin/python", import.meta.url));
export const durationError = "Transkripsi lokal maksimal 5 menit.";
const setup = "Whisper lokal belum siap. Owner perlu memeriksa model dan requirements-transcribe.txt.";

export function localSpeech(model: string) {
  return async (input: string, pcm: string, language: string) => {
    if (!existsSync(model) || !existsSync(python)) throw new LocalMediaError(setup);
    await exec("ffmpeg", ["-nostdin", "-v", "error", "-n", "-protocol_whitelist", "file",
      "-format_whitelist", mediaFormats, "-threads", "1", "-i", input, "-map", "0:a:0", "-vn",
      "-t", "301", "-ac", "1", "-ar", "16000", "-f", "s16le", pcm],
    { timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 65536 })
      .catch(() => { throw new LocalMediaError("Audio tidak ditemukan atau berkas tidak dapat dibaca."); });
    const { stdout } = await exec(python, ["-I", script, model, pcm, language], {
      env: { PATH: process.env.PATH, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "2", LANG: "C.UTF-8" },
      timeout: 180_000, killSignal: "SIGKILL", maxBuffer: 512 * 1024,
    }).catch((err: { killed?: boolean }) => {
      throw new LocalMediaError(err.killed ? "Transkripsi terlalu lama. Coba audio lebih pendek." : setup);
    });
    const result = z.object({ text: z.string().max(80000).optional(), error: z.string().optional() }).parse(JSON.parse(stdout));
    if (result.error === "duration") throw new LocalMediaError(durationError);
    if (!result.text?.trim()) throw new LocalMediaError("Tidak ada suara yang dikenali. Coba rekaman lebih jelas.");
    return result.text.trim();
  };
}

export type Speech = ReturnType<typeof localSpeech>;

export async function transcript(text: string, output: (ext: string) => string): Promise<string | OutboundMediaPayload> {
  if (text.length <= 3200) return "Transkrip\n" + text;
  const filePath = output("txt");
  await writeFile(filePath, text, { mode: 0o600, flag: "wx" });
  return { kind: "document", filePath, fileName: "transkrip.txt", mimetype: "text/plain" };
}
