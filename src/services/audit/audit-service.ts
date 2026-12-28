import fs from "node:fs/promises";
import { requireAccess } from "../group-access.js";
import path from "node:path";
import { LRUCache } from "lru-cache";
import type { Logger } from "pino";
import { safeErrorText } from "../../utils/logger.js";
import { jidToDigits } from "../../utils/jid.js";
import type {
  AuditLogQueryFilter,
  AuditLogRow,
  AuditSeverity,
  AuditStatus,
  BotDatabase,
} from "../db/store.js";

export type AuditAction =
  | "COMMAND"
  | "REMINDER"
  | "ACCESS_DENIED"
  | "RATE_LIMITED"
  | "SECURITY_ALERT"
  | "ROLE_CHANGE"
  | "GROUP_MOD"
  | "DOWNLOAD"
  | "STICKER"
  | "SOUND_STICKER"
  | "VIEW_ONCE"
  | "AI_QUERY"
  | "AI_MODEL"
  | "CLEANUP"
  | "SYSTEM";

export interface RecordAuditParams {
  readonly actorId: string;
  readonly actorName?: string;
  readonly action: AuditAction | string;
  readonly target?: string;
  readonly status: AuditStatus;
  readonly severity?: AuditSeverity;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly tsMs?: number;
}

export interface AuditServiceOptions {
  readonly store: BotDatabase;
  readonly logger?: Logger;
  readonly notifyOwner?: (message: string) => Promise<void>;
  readonly deniedAlertThreshold?: number;
  readonly deniedWindowMs?: number;
  readonly alertCooldownMs?: number;
  readonly retentionDays?: number;
}

const SENSITIVE_KEY_PATTERN = /(key|secret|token|cookie|password|authorization|signature|credential|headers|stack)/i;
const FORMULA_PREFIXES = new Set(["=", "+", "-", "@", "\t", "\r"]);

// Cover legacy Anti-Link records and invite URLs embedded in free-text fields.
function redactInvites(value: string): string {
  return value.replace(/(?:https?:\/\/)?(?:chat\.whatsapp\.com\/|(?:www\.)?whatsapp\.com\/channel\/)[a-z0-9_-]+(?:[?#][^\s"\\]*)?/gi,
    "[tautan WA disamarkan]");
}

export function sanitizeUrlDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.toLowerCase();
  } catch {
    return "invalid-url";
  }
}

function auditText(value: string) {
  return safeErrorText(redactInvites(value));
}

export function sanitizeAuditDetail(
  detail?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  // Bound legacy JSON as well as new writes. Never copy an arbitrary object
  // (or its toJSON method) through an array into an audit record.
  let budget = 80;
  function clean(value: unknown, depth: number): unknown {
    if (--budget < 0 || depth > 5) return "[REDACTED]";
    if (typeof value === "string") return auditText(value);
    if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
    if (Array.isArray(value)) return value.slice(0, 10).map(item => clean(item, depth + 1));
    if (typeof value !== "object") return undefined;
    const fields: Record<string, unknown> = Object.create(null);
    for (const [key, item] of Object.entries(value).slice(0, 40)) {
      if (budget <= 0) break;
      // A UUID can contain an eight-digit run. Preserve only a validated internal execution ID.
      if (!depth && key === "execution" && typeof item === "string" &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(item)) {
        fields.execution = item;
      } else {
        fields[auditText(key)] = SENSITIVE_KEY_PATTERN.test(key) ? "[REDACTED]" : clean(item, depth + 1);
      }
    }
    return fields;
  }
  return clean(detail ?? {}, 0) as Record<string, unknown>;
}

function legacyDetail(raw: string) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return JSON.stringify(sanitizeAuditDetail(parsed));
  } catch { /* Never export malformed raw data. */ }
  return "{}";
}

export function escapeCsvCell(raw: unknown): string {
  let str = raw === null || raw === undefined ? "" : String(raw);
  str = str.replace(/\r\n/g, " ").replace(/[\r\n]/g, " ");
  if (str.length > 0 && FORMULA_PREFIXES.has(str[0]!)) {
    str = `'${str}`;
  }
  const escaped = str.replace(/"/g, '""');
  return `"${escaped}"`;
}

let jakartaFormatter: Intl.DateTimeFormat | undefined;

export function formatJakartaTimestamp(tsMs: number): string {
  try {
    jakartaFormatter ??= new Intl.DateTimeFormat("id-ID", {
      timeZone: "Asia/Jakarta",
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return jakartaFormatter.format(tsMs).replace(/\./g, ":");
  } catch {
    return new Date(tsMs).toISOString();
  }
}

export function getStartOfTodayJakartaMs(nowMs: number = Date.now()): number {
  // WIB = UTC+7 tanpa DST sepanjang tahun
  const wibOffsetMs = 7 * 60 * 60 * 1000;
  const shifted = new Date(nowMs + wibOffsetMs);
  shifted.setUTCHours(0, 0, 0, 0);
  return shifted.getTime() - wibOffsetMs;
}

export function resolveAuditFilterPreset(
  filterToken: string,
  extraArg?: string,
  nowMs: number = Date.now(),
): { readonly label: string; readonly filter: AuditLogQueryFilter } | null {
  const key = (filterToken || "all").trim().toLowerCase();

  switch (key) {
    case "all":
    case "semua":
      return { label: "Semua Aktivitas", filter: {} };
    case "denied":
    case "ditolak":
      return {
        label: "Akses Ditolak (AAA)",
        filter: { statuses: ["denied"] },
      };
    case "error":
    case "err":
    case "gagal":
      return {
        label: "Error & Masalah Kritis",
        filter: { severities: ["error", "alert"] },
      };
    case "warn":
    case "warning":
      return {
        label: "Warning, Error & Alert",
        filter: { severities: ["warning", "error", "alert"] },
      };
    case "security":
    case "sec":
    case "keamanan":
      return {
        label: "Keamanan & Intrusi",
        filter: { actions: ["ACCESS_DENIED", "SECURITY_ALERT", "RATE_LIMITED"] },
      };
    case "dl":
    case "download":
      return {
        label: "Aktivitas Downloader",
        filter: { actions: ["DOWNLOAD"] },
      };
    case "ai":
      return {
        label: "Aktivitas AI & Vision",
        filter: { actions: ["AI_QUERY", "AI_MODEL"] },
      };
    case "sticker":
    case "media":
      return {
        label: "Sticker, Sound Sticker & View-Once",
        filter: { actions: ["STICKER", "SOUND_STICKER", "VIEW_ONCE"] },
      };
    case "vo":
    case "rvo":
    case "viewonce":
      return {
        label: "Pembuka View-Once",
        filter: { actions: ["VIEW_ONCE"] },
      };
    case "admin":
    case "owner":
      return {
        label: "Perubahan Admin / Whitelist / Grup",
        filter: { actions: ["ROLE_CHANGE", "GROUP_MOD", "CLEANUP", "AI_MODEL"] },
      };
    case "group":
    case "grup":
      return {
        label: "Moderasi Grup Whitelist",
        filter: { actions: ["GROUP_MOD"] },
      };
    case "system":
    case "sys":
      return {
        label: "Event Sistem & Koneksi",
        filter: { actions: ["SYSTEM"] },
      };
    case "limit":
      return {
        label: "Rate-Limit / Anti-Spam",
        filter: { actions: ["RATE_LIMITED"], statuses: ["limited"] },
      };
    case "today":
    case "hariini":
      return {
        label: "Hari Ini (Sejak 00:00 WIB)",
        filter: { sinceMs: getStartOfTodayJakartaMs(nowMs) },
      };
    case "user": {
      const target = (extraArg ?? "").trim();
      if (!target) return null;
      const digits = jidToDigits(target);
      return {
        label: `User "${digits || target}"`,
        filter: { actorQuery: digits || target },
      };
    }
    default:
      return null;
  }
}

function sanitizedRow(row: AuditLogRow): AuditLogRow {
  return {
    ...row, action: auditText(row.action), actorName: auditText(row.actorName), target: auditText(row.target),
    detailJson: legacyDetail(row.detailJson),
  };
}

const dayMs = 86_400_000;
const batchSize = 250;

export class AuditService {
  private readonly store: BotDatabase;
  private readonly logger?: Logger;
  private notifyOwnerFn?: (message: string) => Promise<void>;
  private readonly deniedAlertThreshold: number;
  private readonly deniedWindowMs: number;
  private readonly alertCooldownMs: number;
  private readonly retentionDays: number;
  private retentionTimer?: NodeJS.Timeout;

  private readonly alertCooldownByActor = new LRUCache<string, number>({
    max: 1_000,
    ttl: 1000 * 60 * 60 * 2,
  });

  constructor(options: AuditServiceOptions) {
    this.store = options.store;
    this.logger = options.logger;
    this.notifyOwnerFn = options.notifyOwner;
    this.deniedAlertThreshold = options.deniedAlertThreshold ?? 5;
    this.deniedWindowMs = options.deniedWindowMs ?? 10 * 60 * 1000;
    this.alertCooldownMs = options.alertCooldownMs ?? 30 * 60 * 1000;
    this.retentionDays = options.retentionDays ?? 90;
  }

  public setOwnerNotifier(fn: (message: string) => Promise<void>): void {
    this.notifyOwnerFn = fn;
  }

  public startRetention(): void {
    if (this.retentionTimer) return;
    this.sweep();
  }

  public stopRetention(): void {
    clearTimeout(this.retentionTimer);
    this.retentionTimer = undefined;
  }

  // One timer per database. Fix the cutoff for the entire run and yield
  // between transactions so the socket and other SQLite users can progress.
  private sweep(): void {
    const now = Date.now();
    const cutoff = now - this.retentionDays * dayMs;
    const inactive = this.store.purgeInactiveData(now);
    let auditDone = false;
    const started = performance.now();
    let deleted = 0;
    const step = () => {
      try {
        if (!auditDone) {
          const n = this.store.purgeAuditBatch(cutoff, batchSize);
          deleted += n;
          auditDone = n < batchSize;
        }
        if (!auditDone || !inactive.next().done) {
          this.retentionTimer = setTimeout(step, 25).unref();
          return;
        }
        this.logger?.info({ deleted, retentionDays: this.retentionDays, ...this.store.fileSizes() },
          "Pembersihan audit selesai");
      } catch {
        this.logger?.warn({ deleted }, "Pembersihan data terhenti, coba ulang dalam satu jam");
        this.retentionTimer = setTimeout(() => this.sweep(), 3_600_000).unref();
        return;
      }
      const delay = Math.max(1, dayMs - (performance.now() - started));
      this.retentionTimer = setTimeout(() => this.sweep(), delay).unref();
    };
    step();
  }

  public record(params: RecordAuditParams): number | null {
    try {
      const tsMs = params.tsMs ?? Date.now();
      const severity: AuditSeverity =
        params.severity ??
        (params.status === "failed"
          ? "error"
          : params.status === "denied" || params.status === "limited"
            ? "warning"
            : params.status === "blocked"
              ? "alert"
              : "info");

      const cleanDetail = sanitizeAuditDetail(params.detail);
      const id = this.store.insertAuditLog({
        tsMs,
        actorId: params.actorId,
        actorName: auditText(params.actorName ?? "").trim().slice(0, 80),
        action: auditText(params.action),
        target: auditText(params.target ?? "").trim().slice(0, 140),
        status: params.status,
        severity,
        detailJson: JSON.stringify(cleanDetail),
      });

      return id;
    } catch (err) {
      this.logger?.error({ err: String(err), action: params.action }, "Gagal menyimpan audit log");
      return null;
    }
  }

  public logAccessDenied(params: {
    readonly actorId: string;
    readonly actorName?: string;
    readonly target: string;
    readonly reason: string;
    readonly nowMs?: number;
  }): void {
    const nowMs = params.nowMs ?? Date.now();
    this.record({
      tsMs: nowMs,
      actorId: params.actorId,
      actorName: params.actorName,
      action: "ACCESS_DENIED",
      target: params.target,
      status: "denied",
      severity: "warning",
      detail: { reason: params.reason },
    });

    this.evaluateIntrusionAlert(params.actorId, params.actorName ?? "Unknown", params.target, nowMs);
  }

  private evaluateIntrusionAlert(
    actorId: string,
    actorName: string,
    lastTarget: string,
    nowMs: number,
  ): void {
    try {
      const lastAlertAt = this.alertCooldownByActor.get(actorId) ?? 0;
      if (nowMs - lastAlertAt < this.alertCooldownMs) {
        return;
      }

      const recentDenied = this.store.countRecentDeniedAttempts(
        actorId,
        nowMs - this.deniedWindowMs,
      );
      if (recentDenied < this.deniedAlertThreshold) {
        return;
      }

      this.alertCooldownByActor.set(actorId, nowMs);

      this.record({
        tsMs: nowMs,
        actorId,
        actorName,
        action: "SECURITY_ALERT",
        target: lastTarget,
        status: "blocked",
        severity: "alert",
        detail: {
          deniedCount: recentDenied,
          windowMinutes: Math.round(this.deniedWindowMs / 60_000),
        },
      });

      if (this.notifyOwnerFn) {
        const actorDisplay = jidToDigits(actorId) || actorId;
        const winMin = Math.round(this.deniedWindowMs / 60_000);
        const cdMin = Math.round(this.alertCooldownMs / 60_000);
        const alertMsg = [
          "🚨 *PERINGATAN KEAMANAN OTOMATIS (AAA)*",
          "Terdeteksi percobaan akses tanpa izin berulang ke bot Anda!",
          "",
          `• *Pelaku:* \`${actorDisplay}\` (_${auditText(actorName) || "Tanpa Nama"}_)`,
          `• *JID Mentah:* \`${actorId}\``,
          `• *Percobaan Ditolak:* ${recentDenied}x dalam ${winMin} menit terakhir`,
          `• *Target Terakhir:* \`${auditText(lastTarget)}\``,
          `• *Waktu:* ${formatJakartaTimestamp(nowMs)} WIB`,
          `• *Status Proteksi:* Tetap diblokir/diabaikan otomatis (cooldown notifikasi ${cdMin}m)`,
        ].join("\n");

        void this.notifyOwnerFn(alertMsg).catch((err: unknown) => {
          this.logger?.warn({ err: String(err) }, "Gagal mengirim WhatsApp Security Alert ke Owner");
        });
      }
    } catch (err) {
      this.logger?.warn({ err: String(err) }, "Gagal mengevaluasi ambang Security Alert");
    }
  }

  public query(filter: AuditLogQueryFilter = {}): {
    readonly rows: AuditLogRow[];
    readonly total: number;
  } {
    const { rows, total } = this.store.queryAuditLogs(filter);
    return { total, rows: rows.map(sanitizedRow) };
  }

  public formatExecutiveReport24h(nowMs: number = Date.now()): string {
    const sinceMs = nowMs - 24 * 60 * 60 * 1000;
    const summary = this.store.getAuditSummary24h(sinceMs);
    const recentProblems = this.query({
      severities: ["error", "alert"],
      sinceMs,
      limit: 5,
    });

    const okCount = summary.byStatus["ok"] ?? 0;
    const deniedCount = summary.byStatus["denied"] ?? 0;
    const failedCount = summary.byStatus["failed"] ?? 0;
    const limitedCount = summary.byStatus["limited"] ?? 0;
    const blockedCount = summary.byStatus["blocked"] ?? 0;

    const infoSev = summary.bySeverity["info"] ?? 0;
    const warnSev = summary.bySeverity["warning"] ?? 0;
    const errSev = summary.bySeverity["error"] ?? 0;
    const alertSev = summary.bySeverity["alert"] ?? 0;

    const lines: string[] = [
      "📊 *LAPORAN AUDIT & MASALAH (24 JAM TERAKHIR)*",
      `_Standar RFC 5424 Syslog / AAA Accounting_`,
      "",
      `📈 *Total Event Tercatat:* *${summary.total}* kejadian`,
      "",
      "🚦 *Distribusi Severity (Tingkat Keparahan)*",
      `• 🚨 Alert (Kritis/Intrusi): *${alertSev}*`,
      `• ❌ Error (Kegagalan Sistem/Provider): *${errSev}*`,
      `• ⚠️ Warning (Ditolak/Rate-Limit): *${warnSev}*`,
      `• Info (Operasional Normal): *${infoSev}*`,
      "",
      "🔐 *Status Otorisasi & Eksekusi (AAA)*",
      `• ✅ Berhasil (\`ok\`): *${okCount}*`,
      `• ⛔ Akses Ditolak (\`denied\`): *${deniedCount}*`,
      `• ❌ Eksekusi Gagal (\`failed\`): *${failedCount}*`,
      `• ⏳ Kena Anti-Spam (\`limited\`): *${limitedCount}*`,
      `• Security Block (\`blocked\`): *${blockedCount}*`,
      "",
      "🧩 *Rincian per Modul*",
      `• Command Umum: *${summary.byAction["COMMAND"] ?? 0}*`,
      `• Pengiriman pengingat: *${summary.byAction["REMINDER"] ?? 0}*`,
      `• Downloader: *${summary.byAction["DOWNLOAD"] ?? 0}*`,
      `• AI & Vision: *${(summary.byAction["AI_QUERY"] ?? 0) + (summary.byAction["AI_MODEL"] ?? 0)}*`,
      `• Sticker & Sound: *${(summary.byAction["STICKER"] ?? 0) + (summary.byAction["SOUND_STICKER"] ?? 0)}*`,
      `• Perubahan Admin/WL: *${summary.byAction["ROLE_CHANGE"] ?? 0}*`,
      `• Moderasi Grup: *${summary.byAction["GROUP_MOD"] ?? 0}*`,
      `• Event Sistem/Koneksi: *${summary.byAction["SYSTEM"] ?? 0}*`,
    ];

    lines.push("", "🩺 *5 Masalah / Insiden Terbaru (24 Jam)*");
    if (recentProblems.rows.length === 0) {
      lines.push("• _Tidak ada error atau insiden keamanan dalam 24 jam terakhir._ ✨");
    } else {
      for (const row of recentProblems.rows) {
        const icon = row.severity === "alert" ? "🚨" : "❌";
        const actor = jidToDigits(row.actorId) || row.actorId;
        let errNote = "";
        try {
          const parsed = JSON.parse(row.detailJson) as Record<string, unknown>;
          if (typeof parsed.err === "string") errNote = ` — _${parsed.err.slice(0, 90)}_`;
          else if (typeof parsed.reason === "string") errNote = ` — _${parsed.reason}_`;
        } catch {
          // Ignore invalid JSON
        }
        lines.push(
          `• ${icon} [${formatJakartaTimestamp(row.tsMs)}] *${row.action}* \`${row.target || "-"}\` oleh \`${actor}\`${errNote}`,
        );
      }
    }

    return lines.join("\n");
  }

  public async exportCsvToFile(params: {
    readonly destPath: string;
    readonly filter?: AuditLogQueryFilter;
    readonly maxRows?: number;
  }): Promise<{ readonly rowCount: number; readonly totalMatched: number }> {
    const limit = Math.min(Math.max(params.maxRows ?? 500, 1), 5_000);
    const { batches, total } = this.store.auditExport({ ...params.filter, limit });
    await fs.mkdir(path.dirname(params.destPath), { recursive: true });
    const file = await fs.open(params.destPath, "wx", 0o600);
    let rowCount = 0;
    try {
      try {
        // Each awaited write yields to the socket and bounds the formatted CSV in RAM.
        await file.writeFile("\uFEFFid,timestamp_wib,timestamp_iso,severity,action,status,actor_id,actor_name,target,detail_json\n");
        for (const batch of batches) {
          requireAccess();
          const lines = batch.map(raw => {
            const r = sanitizedRow(raw);
            return [
              r.id, formatJakartaTimestamp(r.tsMs), new Date(r.tsMs).toISOString(),
              r.severity, r.action, r.status, auditText(r.actorId), r.actorName, r.target, r.detailJson,
            ].map(escapeCsvCell).join(",");
          });
          if (lines.length) await file.writeFile(lines.join("\n") + "\n");
          rowCount += lines.length;
        }
        if (!rowCount) await file.writeFile("\n");
      } finally {
        await file.close();
      }
    } catch (error) {
      await fs.rm(params.destPath, { force: true });
      throw error;
    }
    return { rowCount, totalMatched: total };
  }
}
