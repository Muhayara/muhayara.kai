import type { CommandTrace } from "./command-trace.js";
import { JobCancelledError } from "../command-jobs.js";
import { AsyncLocalStorage } from "node:async_hooks";

const labels = {
  queue: "Antrean",
  metadata: "Metadata",
  ack: "Tunggu konfirmasi",
  provider: "Provider termasuk transfer",
  transfer: "Transfer HTTP / media masuk",
  media: "Proses media / normalisasi",
  send: "Kirim WhatsApp",
};
type Phase = keyof typeof labels;
type Result = { confirmed?: number };
type Sample = { trace?: CommandTrace; auditId?: number; received: number; notice?: number; first?: number; result?: Result; total: number; failed: boolean; stages: Partial<Record<Phase, number>> };
const current = new AsyncLocalStorage<Sample>();
const LIMIT = 100;
// Only local, interactive commands. A long transcode or provider request
// should not by itself make the whole bot look unresponsive.
const interactive = ["ping", "help", "info", "mystats", "antrean", "calc"];
const preparing = new AsyncLocalStorage<boolean>();

export function preparationNotice<T>(send: () => Promise<T>): Promise<T> {
  return preparing.run(true, send);
}

export function measuringResult() {
  const sample = current.getStore();
  return !!sample && !sample.failed && !preparing.getStore();
}

// Only the final submission owns the sample. An earlier chunk's late ACK must
// never confirm a newer result, even after the command leaves the router.
export function recordResultAck(accepted: Promise<boolean>): void {
  const sample = current.getStore();
  if (!sample || preparing.getStore()) return;
  const result: Result = {};
  sample.result = result;
  const received = sample.received;
  void accepted.then(ok => {
    if (ok) result.confirmed = performance.now() - received;
  }, () => {});
}

// Reactions and queue notices are not answers. Measure only the first
// successful text/media submission, including time before router dispatch.
export function markFirstResponse(): void {
  const sample = current.getStore();
  if (!sample || sample.failed) return;
  const key = preparing.getStore() ? "notice" : "first";
  sample[key] ??= performance.now() - sample.received;
}

export function outsideCommandPerf<T>(task: () => T): T {
  return current.exit(task);
}

// Link the command summary to a domain audit row without copying the payload.
export function linkCommandAudit(id: number): void {
  const sample = current.getStore();
  if (sample) sample.auditId = id;
}

export function commandAuditId() {
  return current.getStore()?.auditId;
}

export function commandFailed() {
  return current.getStore()?.failed ?? false;
}

export function currentTrace() { return current.getStore()?.trace; }

export function markCommandDenied() {
  const trace = currentTrace();
  if (trace) trace.outcome = "denied";
  markCommandFailure();
}

export function markInvalidInput() {
  const trace = currentTrace();
  if (trace?.outcome === "ok") trace.outcome = "invalid";
  markCommandFailure();
}

export function markCommandLimited() {
  const trace = currentTrace();
  if (trace?.outcome === "ok") trace.outcome = "limited";
  markCommandFailure();
}

export function markCommandFailure(error?: unknown): void {
  const sample = current.getStore();
  if (sample) {
    sample.failed = true;
    sample.trace?.fail(error);
  }
}

function record(sample: Sample, phase: Phase, started: number): void {
  sample.stages[phase] = (sample.stages[phase] ?? 0) + performance.now() - started;
}

export async function measure<T>(phase: Phase, task: () => Promise<T>): Promise<T> {
  const sample = current.getStore();
  if (!sample) return task();
  const started = performance.now();
  try {
    return await task();
  } catch (error) {
    sample.trace?.phaseFailed(phase);
    throw error;
  } finally {
    record(sample, phase, started);
  }
}

// Bind at admission. A queue may resume this task from a different command.
export function queuedTask<T>(task: () => Promise<T>, phase?: Phase): () => Promise<T> {
  const started = performance.now();
  return AsyncLocalStorage.bind(() => {
    const sample = current.getStore();
    if (sample) record(sample, "queue", started);
    return phase ? measure(phase, task) : task();
  });
}

function percentiles(values: number[]): string {
  values.sort((a, b) => a - b);
  const at = (p: number) => {
    const ms = values[Math.ceil(values.length * p) - 1]!;
    return ms < 1000 ? ms.toFixed(ms < 10 ? 1 : 0) + " ms" : (ms / 1000).toFixed(2) + " s";
  };
  return at(0.5) + " / " + at(0.95);
}

export class CommandPerf {
  // Only registered command names are keys. No user, chat, URL or payload.
  private readonly history = new Map<string, Sample[]>();

  async track<T>(name: string, task: () => Promise<T>, receivedAt?: number, trace?: CommandTrace): Promise<T> {
    let cancelled = false;
    const started = performance.now();
    const sample: Sample = { trace, received: receivedAt ?? started, total: 0, failed: false, stages: {} };
    try {
      return await current.run(sample, task);
    } catch (err) {
      cancelled = err instanceof JobCancelledError;
      sample.failed = true;
      throw err;
    } finally {
      if (trace) Object.assign(trace.stages, sample.stages);
      if (!cancelled) {
        const rows = this.history.get(name) ?? [];
        // Detach any late, fire-and-forget notifications.
        rows.push({ ...sample, trace: undefined, total: performance.now() - started, stages: { ...sample.stages } });
        if (rows.length > LIMIT) rows.shift();
        this.history.set(name, rows);
      }
    }
  }

  recentResponseP95Ms(): number | undefined {
    const now = performance.now();
    const values: number[] = [];
    for (const cmd of interactive) {
      for (const row of this.history.get(cmd) ?? []) {
        if (row.failed || row.first === undefined) continue;
        const age = now - (row.received + row.first);
        if (age >= 0 && age < 300_000) values.push(row.first);
      }
    }
    if (values.length < 20) return undefined;
    values.sort((a, b) => a - b);
    return values[Math.ceil(values.length * 0.95) - 1];
  }

  queueSummary(): string {
    const waits = Array.from(this.history.values()).flat().flatMap(row => row.stages.queue ?? []);
    return waits.length ? "Tunggu median / P95 · " + percentiles(waits) + " (" + waits.length + ")" : "Belum ada sampel antrean.";
  }

  report(prefix: string, name?: string): string {
    const lines = [
      "*Performa perintah*",
      "Median / P95 • jumlah • gagal",
      "Maks. " + LIMIT + " eksekusi terakhir per perintah sejak bot aktif.",
    ];
    for (const [cmd, rows] of this.history) {
      if (name && cmd !== name) continue;
      lines.push(`*${prefix}${cmd}* ${percentiles(rows.map(r => r.total))} • ${rows.length} • ${rows.filter(r => r.failed).length}`);
      if (!name) continue;
      const notices = rows.flatMap(row => row.notice ?? []);
      if (notices.length) lines.push(`Pemberitahuan persiapan · ${percentiles(notices)} (${notices.length})`);
      const first = rows.flatMap(row => row.first ?? []);
      if (first.length) lines.push(`Balasan pertama sejak pesan masuk · ${percentiles(first)} (${first.length})`);
      const confirmed = rows.flatMap(row => row.failed ? [] : row.result?.confirmed ?? []);
      lines.push("Hasil terakhir dikonfirmasi server WA · " +
        (confirmed.length ? percentiles(confirmed) + " (" + confirmed.length + ")" : "belum ada sampel"));
      for (const stage of Object.keys(labels) as Phase[]) {
        const values = rows.flatMap(r => r.stages[stage] ?? []);
        if (values.length) lines.push(`${labels[stage]} · ${percentiles(values)} (${values.length})`);
      }
    }
    if (lines.length === 3) return "Belum ada sampel untuk laporan ini.";
    lines.push(name ? "Persiapan, balasan dan konfirmasi dihitung sejak pesan masuk. Tahap bisa tumpang tindih. Angka dalam kurung menunjukkan jumlah sampel."
      : `Detail per perintah · ${prefix}health perf dl`);
    lines.push("Total dihitung dari awal proses perintah hingga selesai. Waktu tampil di HP tidak diukur.");
    return lines.join("\n");
  }
}
