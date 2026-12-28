import { randomUUID } from "node:crypto";
import { DeliveryError } from "../../core/delivery.js";
import { JobCancelledError } from "../command-jobs.js";
import { routes } from "../downloader/provider-labels.js";

const labels = new Set([...routes.values(), "MediaFire", "Prexzy", "DavidCyrilTech", "BTCH", "JereXD",
  "WhatsApp", "Gemini", "Groq", "CloudConvert", "iLoveAPI", "TeraBox", "Telegram"]);
export const safeProvider = (label: string) => labels.has(label) ? label : "-";

export const outcomes = {
  ok: "Berhasil", fallback: "Berhasil lewat cadangan", failed: "Gagal", partial: "Parsial",
  unconfirmed: "Belum terkonfirmasi", full: "Antrean penuh", cancelled: "Dibatalkan",
  invalid: "Input keliru", denied: "Akses ditolak", limited: "Dibatasi",
};
export type Outcome = keyof typeof outcomes;
export const phases = {
  queue: "antrean", metadata: "metadata", provider: "provider", transfer: "transfer",
  media: "proses", send: "pengiriman", ack: "konfirmasi", command: "command",
};
export type Stage = keyof typeof phases;
export type Attempt = { provider: string; code: string; ms: number; fallback: boolean };

// Classify in memory. Never retain the error text, raw response, parameters or stack.
export function failureCode(error: unknown): string {
  if (error instanceof DeliveryError) return error.status;
  const text = error instanceof Error ? error.name + " " + error.message : typeof error === "string" ? error : "";
  if (/belum dikonfigurasi|belum disetel/i.test(text)) return "config";
  if (/antrean penuh/i.test(text)) return "queue_full";
  if (/belum dikonfirmasi/i.test(text)) return "unconfirmed";
  if (/timeout|timed out|ETIMEDOUT|abort/i.test(text)) return "timeout";
  if (/\b429\b|too many requests|rate.limit/i.test(text)) return "http_429";
  const status = /\bHTTP (?:Error )?([45]\d\d)\b/i.exec(text);
  if (status) return "http_" + status[1];
  if (/ENOSPC|SQLITE_FULL/.test(text)) return "storage_full";
  if (/ECONNRESET|ENOTFOUND|EAI_AGAIN|Koneksi WhatsApp terputus/i.test(text)) return "connection";
  if (/anti-bot|challenge|not a bot/i.test(text)) return "verification";
  if (/tanpa hasil|empty.result/i.test(text)) return "empty";
  if (/json|payload/i.test(text)) return "format";
  if (/melebihi batas|too large/i.test(text)) return "size";
  return "unknown";
}

export class CommandTrace {
  readonly id = randomUUID();
  readonly started = performance.now();
  readonly attempts: Attempt[] = [];
  readonly stages: Partial<Record<Stage, number>> = {};
  outcome: Outcome = "ok";
  stage: Stage = "command";
  code = "unknown";
  durationMs?: number;
  readonly downloadPlatforms: string[] = [];
  confirmed = 0;
  expected = 0;
  omitted = 0;
  api?: string;
  private failureStage?: Stage;

  // Remember only the phase, never the thrown value. A recovered attempt
  // does not turn a successful command into an incident.
  phaseFailed(phase: Stage) { this.failureStage ??= phase; }
  constructor(readonly command: string) { }

  // Provider labels come exclusively from fixed route maps, never a supplied URL.
  attempt(provider: string, ms: number, code: string, fallback: boolean) {
    const entry = { provider: safeProvider(provider), ms: Math.round(ms), code, fallback };
    if (this.attempts.length === 20) {
      this.attempts.shift();
      this.omitted++;
    }
    this.attempts.push(entry);
    return entry;
  }

  fail(error?: unknown, stage?: Stage) {
    if (error instanceof JobCancelledError) { this.outcome = "cancelled"; return; }
    const code = failureCode(error);
    if (code === "queue_full") { this.outcome = "full"; this.stage = "queue"; }
    else if (code === "unconfirmed" || code === "rejected") {
      this.outcome = code === "unconfirmed" ? "unconfirmed" : "failed";
      this.stage = "ack";
    } else if (this.outcome === "ok") {
      this.outcome = "failed";
      this.stage = stage ?? this.failureStage ?? "command";
    }
    if (code !== "unknown") this.code = code;
  }

  result() {
    const last = this.attempts.at(-1);
    let { outcome, stage, code } = this;
    if (outcome === "ok" && this.attempts.some(a => a.fallback && a.code === "ok")) outcome = "fallback";
    if (outcome === "failed" && last && last.code !== "ok" && ["provider", "metadata", "command"].includes(stage)) {
      if (stage === "command") stage = "provider";
      code = last.code;
    }
    if (this.confirmed && ["failed", "unconfirmed", "full", "invalid"].includes(outcome)) outcome = "partial";
    if (outcome === "failed" && this.api && ["command", "media"].includes(stage)) stage = "provider";
    const provider = stage === "send" || stage === "ack" ? "WhatsApp"
      : stage === "provider" || stage === "metadata" ? last?.provider ?? this.api ?? "-" : "-";
    return { outcome, stage, code, provider: safeProvider(provider) };
  }
}
