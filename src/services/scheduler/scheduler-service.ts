import { AsyncLocalStorage } from "node:async_hooks";
import type { Logger } from "pino";
import { formatJakartaTimestamp, type AuditService } from "../audit/audit-service.js";
import type { BotDatabase, ReminderRow } from "../db/store.js";
import { cleanStaleTempFiles } from "../health/health-service.js";
import { isGroupJid, jidToDigits } from "../../utils/jid.js";

const WIB_OFFSET_MS = 7 * 60 * 60 * 1000; // Asia/Jakarta UTC+7 (tanpa DST)
const MIN_DURATION_MS = 10_000; // minimal 10 detik
const MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000; // maksimal 1 tahun
export const MAX_ACTIVE_REMINDERS_PER_USER = 10;
export const MISSED_GRACE_WINDOW_MS = 15 * 60 * 1000; // >= 15 menit terlambat saat bot mati => missed

export interface ParsedReminderInput {
  readonly triggerAtMs: number;
  readonly message: string;
}

/**
 * Mem-parsing input `.remind <spesifikasi_waktu> <pesan>`:
 * 1) Durasi relatif: `30s`, `10m`, `2h`, `1d`, `1h30m`, `15menit`, `2jam`, `1hari`
 * 2) Jam WIB hari ini / besok: `07:30` atau `21.15` (WIB / UTC+7)
 * 3) Tanggal & jam WIB spesifik: `2026-12-09 08:30`
 */
export function parseReminderCommandInput(
  rawArgs: string,
  nowMs: number = Date.now(),
): ParsedReminderInput | null {
  const trimmed = rawArgs.trim();
  if (!trimmed) return null;

  // Format 1: Tanggal + Jam eksplisit `YYYY-MM-DD HH:mm` <pesan>
  const dateTimeMatch =
    /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2})[:.](\d{2})(?:\s+([\s\S]+))?$/.exec(trimmed);
  if (dateTimeMatch) {
    const year = Number(dateTimeMatch[1]);
    const month = Number(dateTimeMatch[2]);
    const day = Number(dateTimeMatch[3]);
    const hour = Number(dateTimeMatch[4]);
    const minute = Number(dateTimeMatch[5]);
    const message = (dateTimeMatch[6] ?? "").trim();

    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      hour < 0 ||
      hour > 23 ||
      minute < 0 ||
      minute > 59 ||
      !message
    ) {
      return null;
    }

    // Date.UTC normalizes invalid dates (e.g. 31 April) into the following month.
    const local = Date.UTC(year, month - 1, day, hour, minute);
    if (new Date(local).getUTCDate() !== day) {
      throw new Error("Tanggal pengingat tidak valid. Periksa jumlah hari pada bulan tersebut.");
    }
    const triggerAtMs = local - WIB_OFFSET_MS;
    const diff = triggerAtMs - nowMs;
    if (diff < MIN_DURATION_MS || diff > MAX_DURATION_MS) {
      throw new Error(
        diff < MIN_DURATION_MS
          ? "Waktu pengingat sudah lewat atau kurang dari 10 detik dari sekarang."
          : "Waktu pengingat maksimal 365 hari ke depan.",
      );
    }

    return { triggerAtMs, message };
  }

  const firstSpace = trimmed.search(/\s/);
  if (firstSpace <= 0) return null;

  const timeSpec = trimmed.slice(0, firstSpace).trim().toLowerCase();
  const message = trimmed.slice(firstSpace).trim();
  if (!message) return null;

  // Format 2: Jam harian WIB `HH:mm` atau `HH.mm`
  const clockMatch = /^(\d{1,2})[:.](\d{2})$/.exec(timeSpec);
  if (clockMatch) {
    const hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
      return null;
    }

    const wibNow = new Date(nowMs + WIB_OFFSET_MS);
    let candidateMs =
      Date.UTC(
        wibNow.getUTCFullYear(),
        wibNow.getUTCMonth(),
        wibNow.getUTCDate(),
        hour,
        minute,
        0,
        0,
      ) - WIB_OFFSET_MS;

    if (candidateMs <= nowMs) {
      candidateMs += 24 * 60 * 60 * 1000; // Jadwalkan besok pada jam yang sama
    }
    if (candidateMs - nowMs < MIN_DURATION_MS) {
      throw new Error("Waktu pengingat minimal 10 detik dari sekarang. Pilih jam yang lebih lambat.");
    }

    return { triggerAtMs: candidateMs, message };
  }

  // Format 3: Komposit durasi relatif `1h30m`, `15m`, `45s`, `2jam`, `10menit`, `1hari`
  const unitRegex = /(\d+)\s*(hari|jam|menit|min|detik|sec|d|h|j|m|s)/gy;
  let totalMs = 0;
  let matchedChars = 0;
  let m: RegExpExecArray | null;

  while ((m = unitRegex.exec(timeSpec)) !== null) {
    const amount = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    matchedChars += m[0].length;

    if (unit === "d" || unit === "hari") {
      totalMs += amount * 24 * 60 * 60 * 1000;
    } else if (unit === "h" || unit === "j" || unit === "jam") {
      totalMs += amount * 60 * 60 * 1000;
    } else if (unit === "m" || unit === "min" || unit === "menit") {
      totalMs += amount * 60 * 1000;
    } else {
      totalMs += amount * 1000;
    }
  }

  if (matchedChars !== timeSpec.replace(/\s+/g, "").length || totalMs <= 0) {
    return null;
  }

  if (totalMs < MIN_DURATION_MS) {
    throw new Error("Durasi pengingat minimal 10 detik (contoh: `30s` atau `5m`).");
  }
  if (totalMs > MAX_DURATION_MS) {
    throw new Error("Durasi pengingat maksimal 365 hari.");
  }

  return {
    triggerAtMs: nowMs + totalMs,
    message,
  };
}

export interface ReminderDelivery {
  readonly chatId: string;
  readonly text: string;
  readonly mentions?: readonly string[];
  readonly claim: () => boolean;
}

export type ReminderResult = "accepted" | "rejected" | "unconfirmed" | "skipped";

export interface SchedulerServiceDeps {
  readonly store: BotDatabase;
  readonly tmpRoot: string;
  readonly logger: Logger;
  readonly audit?: AuditService;
  readonly isConnected?: () => boolean;
  readonly canSendToDm?: (chatId: string) => boolean;
  readonly canSendToGroup?: (chatId: string) => boolean;
  readonly sendReminder: (params: ReminderDelivery) => Promise<ReminderResult>;
  readonly tickIntervalMs?: number;
}

export class SchedulerService {
  private tickTimer?: ReturnType<typeof setTimeout>;
  private wakeAt = Infinity;
  private housekeepingTimer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;
  private idle?: Promise<void>;

  constructor(private readonly deps: SchedulerServiceDeps) {}

  public start(): void {
    if (this.housekeepingTimer) return;
    this.stopping = false;

    // Pembersihan berkala tiap 1 jam: file temp > 1 jam & sesi AI tidak aktif > 7 hari
    this.housekeepingTimer = setInterval(() => {
      try {
        cleanStaleTempFiles(this.deps.tmpRoot, 60 * 60 * 1000);
        this.deps.store.purgeStaleAiSessions(7 * 24 * 60 * 60 * 1000);
      } catch (err) {
        this.deps.logger.debug({ err: String(err) }, "Housekeeping berkala dilewati");
      }
    }, 60 * 60 * 1000);
    this.housekeepingTimer.unref?.();
    void this.tick();
  }

  // New reminders can precede the next poll. Keep only the earliest deadline.
  // Bind outside message processing so the timer never inherits a user's grant or trace.
  public readonly notifyReminder = AsyncLocalStorage.bind((triggerAt: number): void => {
    if (this.stopping || !this.housekeepingTimer || triggerAt >= this.wakeAt) return;
    clearTimeout(this.tickTimer);
    const now = Date.now();
    const delay = Math.max(0, Math.min(triggerAt - now, this.deps.tickIntervalMs ?? 15_000));
    this.wakeAt = now + delay;
    this.tickTimer = setTimeout(() => {
      this.wakeAt = Infinity;
      void this.tick();
    }, delay);
    this.tickTimer.unref();
  });

  private async tick(): Promise<void> {
    const started = Date.now();
    try {
      await this.processDueReminders(started);
      if (this.stopping) return;
      // Already-due rows (offline/rejected) must wait for the fallback poll.
      const next = this.deps.store.nextReminderAfter(started);
      if (next !== undefined) this.notifyReminder(next);
    } catch {
      this.deps.logger.warn("Pemeriksaan pengingat gagal, akan dicoba kembali.");
    } finally {
      this.notifyReminder(Date.now() + (this.deps.tickIntervalMs ?? 15_000));
    }
  }

  public stop(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.tickTimer);
    this.tickTimer = undefined;
    this.wakeAt = Infinity;
    if (this.housekeepingTimer) {
      clearInterval(this.housekeepingTimer);
      this.housekeepingTimer = null;
    }
    return this.idle ?? Promise.resolve();
  }

  public async processDueReminders(nowMs: number = Date.now()): Promise<{
    readonly sent: number;
    readonly missed: number;
  }> {
    if (this.stopping || this.idle) return { sent: 0, missed: 0 };
    if (this.deps.isConnected && !this.deps.isConnected()) {
      return { sent: 0, missed: 0 };
    }
    let resolveIdle!: () => void;
    this.idle = new Promise(resolve => { resolveIdle = resolve; });

    const started = Date.now();
    const clock = () => nowMs + Math.max(0, Date.now() - started);
    let sent = 0;
    let missed = 0;

    try {
      const dueRows: ReminderRow[] = this.deps.store.listDuePendingReminders(nowMs, 20);

      for (const row of dueRows) {
        if (this.stopping) break;
        const isGroup = isGroupJid(row.chatId);
        // The batch and the Sender queue can each outlive a cancellation.
        const grant = !isGroup && this.deps.canSendToDm ? this.deps.store.grants.capture(row.chatId) : undefined;
        const hasAccess = () => isGroup
          ? (this.deps.canSendToGroup?.(row.chatId) ?? this.deps.store.isGroupWhitelisted(row.chatId))
          : !grant?.signal.aborted && (this.deps.canSendToDm?.(row.chatId) ?? true);
        const canSend = () => {
          const { store } = this.deps;
          if (!store.isReminderPending(row.id)) return false;
          if (!hasAccess()) {
            store.updateReminderStatus(row.id, "cancelled");
            return false;
          }
          return true;
        };
        if (!canSend()) continue;
        const expiresAt = row.triggerAt + MISSED_GRACE_WINDOW_MS;
        const expired = () => {
          const now = clock();
          if (now < expiresAt) return false;
          if (this.deps.store.updateReminderStatus(row.id, "missed")) {
            missed++;
            this.deps.logger.info({ reminderId: row.id, delayMinutes: Math.round((now - row.triggerAt) / 60_000) },
              "Pengingat melewati toleransi 15 menit");
          }
          return true;
        };
        if (expired()) continue;
        const delayMs = clock() - row.triggerAt;
        const isLate = delayMs >= 90_000;
        const lateBadge = isLate ? " _(terlambat)_" : "";
        const userTagPart = row.userId.split("@")[0] ?? (jidToDigits(row.userId) || "User");
        const header = isGroup
          ? `⏰ *PENGINGAT* untuk @${userTagPart}${lateBadge}`
          : `⏰ *PENGINGAT WAKTU*${lateBadge}`;

        const body = [
          header,
          `📝 ${row.message}`,
          `🕒 Jadwal: ${formatJakartaTimestamp(row.triggerAt)} WIB`,
        ].join("\n");

        try {
          const result = await this.deps.sendReminder({
            chatId: row.chatId,
            text: body,
            // Persist before handing the message to WhatsApp. A crash or a lost
            // ACK must never cause an automatic duplicate after restart.
            claim: () => !this.stopping && canSend() && !expired() && this.deps.store.updateReminderStatus(row.id, "unconfirmed"),
            ...(isGroup ? { mentions: [row.userId] } : {}),
          });
          if (result === "skipped") continue;
          if (result !== "accepted") {
            if (result === "rejected") {
              if (hasAccess()) this.deps.store.retryRejectedReminder(row.id, clock(), expiresAt);
              else this.deps.store.settleReminder(row.id, "cancelled");
            }
            this.deps.logger.warn({ reminderId: row.id, result }, "Pengingat belum dikonfirmasi WhatsApp");
            this.deps.audit?.record({
              actorId: row.userId, action: "REMINDER", target: "scheduler.reminder.deliver",
              status: "failed", severity: "warning", detail: { reminderId: row.id, result },
            });
            continue;
          }
          if (!this.deps.store.settleReminder(row.id, "done")) continue;
          sent += 1;
          this.deps.audit?.record({
            actorId: row.userId,
            action: "REMINDER",
            target: "scheduler.reminder.deliver",
            status: "ok",
            severity: "info",
            detail: { reminderId: row.id, late: isLate },
          });
        } catch (err) {
          this.deps.logger.warn(
            { reminderId: row.id, err: String(err) },
            "Gagal mengirim pengingat. Hanya status pending yang akan dicoba ulang.",
          );
        }
      }
    } finally {
      resolveIdle();
      this.idle = undefined;
    }

    return { sent, missed };
  }
}
