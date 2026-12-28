import { activeServiceBytes } from "../../utils/memory.js";
import { execFile } from "node:child_process";
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { pdfPython } from "./pdf.js";
import { LocalMediaError } from "./local-media.js";
import { groupAccess } from "../group-access.js";
import { serviceMemory, smallHost } from "./resources.js";

const worker = fileURLToPath(new URL("../../../scripts/redact-worker.py", import.meta.url));
const exec = promisify(execFile);
const errors = {
  dependency: "Alat privasi belum siap. Owner perlu memeriksa requirements-redact.txt dan paket PDF.",
  size: "Berkas terlalu besar atau kompleks. Batas masukan 15 MiB, gambar 12 MP dan keluaran 30 MiB.",
  invalid: "Berkas tidak terbaca. Gunakan JPEG, PNG statis atau PDF yang valid.",
  page: "Nomor halaman di luar dokumen.",
  pages: "Gunakan PDF berisi 1–6 halaman.",
  signed: "PDF bertanda tangan digital tidak diubah karena perubahan dapat membatalkan tanda tangan.",
  active: "PDF mengandung formulir, lampiran atau fitur aktif. Pembersihan metadata saja tidak cukup.",
  encrypted: "PDF terenkripsi tidak diproses.",
  verify: "Pemeriksaan ulang gagal. Hasil tidak dikirim.",
  resource: "Pemrosesan melewati batas sumber daya. Coba file yang lebih kecil.",
};
const count = z.int().nonnegative();
const percent = z.int().min(0).max(100);
const page = z.int().min(1).max(6);
export const box = z.tuple([page, percent, percent, percent, percent])
  .refine(([, x, y, right, bottom]) => x < right && y < bottom);
export type Box = z.infer<typeof box>;
export type Kind = "pdf" | "image";
const detection = z.tuple([z.enum(["email", "identity", "face", "qr"]), page, percent, percent, percent, percent])
  .refine(row => box.safeParse(row.slice(1)).success);
const report = z.strictObject({
  pages: page, signed: z.boolean(), metadata: count, gps: count, comments: count, attachments: count,
  textPages: count, email: count, identity: count, qr: count, face: count, ocrSkipped: count,
  areas: z.array(detection).max(24),
});
export type Report = z.infer<typeof report>;
const response = z.union([report, z.strictObject({ error: z.enum(Object.keys(errors) as (keyof typeof errors)[]) })]);

export async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const data of createReadStream(path)) hash.update(data);
  return hash.digest("hex");
}

// Called from the shared heavy queue. Only private temp paths and numeric coordinates enter the worker.
export async function redactFile(mode: "check" | "metadata" | "mask", kind: Kind, source: string, dest = "-", areas: Box[] = []) {
  const memory = smallHost ? serviceMemory() : undefined;
  if (memory?.limit && memory.limit - activeServiceBytes(memory) < 288 * 1024 * 1024)
    throw new LocalMediaError("Memori sedang terbatas. Coba lagi setelah antrean media selesai.");
  const { stdout } = await exec(pdfPython(), ["-I", worker, mode, kind, source, dest, JSON.stringify(areas)], {
    signal: groupAccess.getStore()?.signal, timeout: 50_000, killSignal: "SIGKILL", maxBuffer: 32 * 1024,
    env: {
      PATH: process.env.PATH, LANG: "C.UTF-8", OPENBLAS_NUM_THREADS: "1", OMP_THREAD_LIMIT: "1",
      OMP_NUM_THREADS: "1", OPENCV_OPENCL_RUNTIME: "disabled", MALLOC_ARENA_MAX: "2"
    },
  }).catch((e: NodeJS.ErrnoException) => {
    throw new LocalMediaError(e.code === "ENOENT" ? errors.dependency : errors.resource);
  });
  let data: unknown;
  try { data = JSON.parse(stdout); } catch { throw new LocalMediaError(errors.verify); }
  const parsed = response.safeParse(data);
  if (!parsed.success) throw new LocalMediaError(errors.verify);
  if ("error" in parsed.data) throw new LocalMediaError(errors[parsed.data.error]);
  return parsed.data;
}
