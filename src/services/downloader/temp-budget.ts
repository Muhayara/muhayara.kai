import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

type Stage = "download" | "normalize" | "ready";
type Size = { reserved: number; written: number };
export const workspace = new AsyncLocalStorage<DownloadWorkspace>();

export class TempLimitError extends Error {
  constructor() { super("Batas gabungan berkas sementara tercapai. Coba lagi setelah antrean berkurang."); }
}

// Disk bytes are independent of RAM and Sender slots. Keep outputs charged until cleanup.
export class DownloadBudget {
  private readonly jobs = new Map<string, DownloadWorkspace>();
  private readonly peaks = { download: 0, normalize: 0, ready: 0, total: 0 };
  constructor(readonly limit = 256 * 1024 * 1024) {}

  open(dir: string, maxFile: number) {
    const job = new DownloadWorkspace(this, dir, maxFile);
    this.jobs.set(dir, job);
    return job;
  }

  close(dir: string) { this.jobs.delete(dir); }

  snapshot() {
    let reserved = 0, total = 0, files = 0;
    const stages = { download: 0, normalize: 0, ready: 0 };
    for (const job of this.jobs.values()) {
      for (const size of job.files.values()) {
        files++;
        reserved += size.reserved;
        stages[job.stage] += size.written;
        total += size.written;
      }
    }
    return { reserved, total, files, stages, peaks: { ...this.peaks } };
  }

  sample() {
    const { total, stages } = this.snapshot();
    this.peaks.total = Math.max(this.peaks.total, total);
    for (const key of Object.keys(stages) as Stage[]) this.peaks[key] = Math.max(this.peaks[key], stages[key]);
  }

  report() {
    const { total, reserved, peaks } = this.snapshot();
    const mib = (n: number) => (n / 1048576).toFixed(1);
    return [
      `Berkas unduhan • ${mib(total)} MiB • dipesan ${mib(reserved)} / ${mib(this.limit)} MiB`,
      `Puncak MiB • unduh ${mib(peaks.download)} • normalisasi ${mib(peaks.normalize)} • siap kirim ${mib(peaks.ready)} • gabungan ${mib(peaks.total)}`,
    ].join("\n");
  }
}

export class DownloadWorkspace {
  readonly files = new Map<string, Size>();
  stage: Stage = "download";
  album = false;
  limited = false;
  constructor(private budget: DownloadBudget, readonly dir: string, private maxFile: number) {}

  available(file: string) {
    const previous = this.files.get(file);
    const { reserved, files } = this.budget.snapshot();
    const alone = !this.album && files === (previous ? 1 : 0);
    const ceiling = alone ? Math.max(this.budget.limit, this.maxFile) : this.budget.limit;
    return Math.max(0, ceiling - reserved + (previous?.reserved ?? 0));
  }

  // No await between checking and claiming bytes, including parallel IG workers.
  claim(file: string, written: number, declared = 0) {
    const reserved = Math.max(written, declared);
    if (reserved > this.available(file)) {
      this.limited = true;
      throw new TempLimitError();
    }
    this.files.set(file, { written, reserved });
    this.budget.sample();
  }

  outputLimit(file: string, max: number) {
    const limit = Math.min(max, this.available(file));
    if (limit > 0) this.claim(file, 0, limit);
    return limit;
  }

  // Reconcile native tools, renamed outputs and deleted sources at stage boundaries.
  reconcile(stage: Stage) {
    const actual = new Map<string, Size>();
    for (const item of fs.readdirSync(this.dir, { withFileTypes: true, recursive: true })) {
      if (!item.isFile()) continue;
      const file = path.join(item.parentPath, item.name);
      const written = fs.statSync(file).size;
      actual.set(file, { written, reserved: written });
    }
    this.files.clear();
    for (const [file, size] of actual) this.files.set(file, size);
    this.budget.sample();
    const { reserved, files } = this.budget.snapshot();
    if (actual.size && reserved > this.budget.limit && (this.album || files > 1 || reserved > this.maxFile)) {
      this.limited = true;
      throw new TempLimitError();
    }
    this.stage = stage;
    this.budget.sample();
  }
}
