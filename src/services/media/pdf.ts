import { computeQueue } from "./resources.js";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { BotContext, DownloadedInboundMedia, InboundMediaDescriptor } from "../../core/types.js";
import { LocalMediaError } from "./local-media.js";

const exec = promisify(execFile);
export const pdfWorker = fileURLToPath(new URL("../../../scripts/pdf-worker.py", import.meta.url));
const venv = fileURLToPath(new URL("../../../.venv/bin/python", import.meta.url));
export function pdfPython() { return existsSync(venv) ? venv : "python3"; }
export const PDF_BYTES = 30 * 1024 * 1024;
export const PDF_PAGES = 100;
const errors = {
  dependency: "Alat PDF lokal belum tersedia. Owner perlu memasang requirements-pdf.txt.",
  invalid: "Berkas rusak atau format tidak sesuai. Gunakan PDF valid atau foto JPG, PNG, WebP statis.",
  encrypted: "PDF terenkripsi tidak didukung. Gunakan salinan tanpa kata sandi.",
  signed: "PDF bertanda tangan digital tidak diproses agar tanda tangannya tetap valid.",
  interactive: "PDF berisi formulir, lampiran, atau aksi aktif. Gunakan PDF biasa.",
  pages: "Batas total 100 halaman PDF.",
  pixels: "Resolusi terlalu besar. Maksimal 24 megapiksel per gambar dan 100 megapiksel per proses.",
  size: "Batas ukuran PDF 30 MB. Coba bagi menjadi beberapa bagian.",
  resource: "PDF terlalu kompleks atau proses melewati batas waktu. Coba berkas yang lebih kecil.",
} as const;
const response = z.union([
  z.object({ pages: z.number().int().positive().max(PDF_PAGES), pixels: z.number().int().min(0).max(100_000_000), optimized: z.boolean() }),
  z.object({ error: z.enum(Object.keys(errors) as (keyof typeof errors)[]) }),
]);

type Operation = "photo" | "inspect" | "create" | "merge" | "compress";

// Paths come exclusively from Sender and tempPath, never user filenames or text.
export async function processPdf(op: Operation, paths: string[], output = "-") {
  return computeQueue.add(() => runWorker(op, paths, output));
}

async function runWorker(op: Operation, paths: string[], output: string) {
  const python = pdfPython();
  const { stdout } = await exec(python, ["-I", pdfWorker, op, output, ...paths], {
    timeout: 45_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024,
    env: { PATH: process.env.PATH, LANG: "C.UTF-8" },
  }).catch((err: NodeJS.ErrnoException) => {
    throw new LocalMediaError(err.code === "ENOENT" ? errors.dependency : errors.resource);
  });
  const parsed = response.parse(JSON.parse(stdout));
  if ("error" in parsed) throw new LocalMediaError(errors[parsed.error]);
  return parsed;
}

export function isPdf(media: InboundMediaDescriptor) {
  return media.kind === "document" && (/^application\/pdf(?:;|$)/i.test(media.mimetype) ||
    (!media.mimetype || media.mimetype === "application/octet-stream") && /\.pdf$/i.test(media.fileName ?? ""));
}

export async function downloadPdfInput(ctx: BotContext, media: InboundMediaDescriptor, remaining = PDF_BYTES) {
  if (remaining <= 0 || (media.fileLengthBytes ?? 0) > remaining) throw new LocalMediaError(errors.size);
  let file: DownloadedInboundMedia | undefined;
  try {
    file = await ctx.downloadMedia?.(media, remaining);
    if (!file) throw new Error();
    const { size } = await stat(file.filePath);
    if (size < 1 || size > remaining) throw new LocalMediaError(size ? errors.size : errors.invalid);
    return { file, size };
  } catch (err) {
    file?.cleanup();
    if (err instanceof LocalMediaError) throw err;
    throw new LocalMediaError("Unduhan gagal. Cek ketersediaan file dan batas total 30 MB.");
  }
}
