import { isLidJid, isPnJid, normalizeUserJid } from "../utils/jid.js";
import type { PerformanceHistory } from "../services/health/history.js";
import { accessRevoked, groupAccess, requireAccess } from "../services/group-access.js";
import type { IncidentJournal } from "../services/health/incidents.js";
import { CommandTrace } from "../services/health/command-trace.js";
import { safeErrorText } from "../utils/logger.js";
import { ApiQuota } from "../services/health/quota.js";
import { markInvalidInput, CommandPerf, commandAuditId, commandFailed, markCommandFailure } from "../services/health/command-perf.js";
import { withTempFiles } from "../services/active-temp.js";
import { LRUCache } from "lru-cache";
import type { Logger } from "pino";
import type { AccessMode, AppEnv } from "../config/env.js";
import type { AuditService } from "../services/audit/audit-service.js";
import type { BotDatabase } from "../services/db/store.js";
import { DeliveryError } from "./delivery.js";
import { draftKey } from "./draft-key.js";
import { CommandJobs, JobCancelledError } from "../services/command-jobs.js";
import type { MediaCapacity } from "../services/media-capacity.js";
import { commandChat, MediaQueueFullError } from "../services/media-job-queue.js";
import type { CommandRegistry } from "./registry.js";
import type { BotContext, Command } from "./types.js";

import type { Wrapped } from "../services/wrapped.js";

export interface CommandRouterOptions {
  readonly wrapped?: Wrapped;
  readonly incidents?: IncidentJournal;
  readonly history?: PerformanceHistory;
  readonly mediaCapacity?: MediaCapacity;
  readonly prefixes: readonly string[];
  readonly accessMode: AccessMode;
  readonly registry: CommandRegistry;
  readonly store: BotDatabase;
  readonly audit?: AuditService;
  readonly logger?: Logger;
  readonly dailyLimits?: AppEnv["dailyLimits"];
  readonly preflight?: (command: string, args: string[], ctx: BotContext) => Promise<string | undefined>;
  readonly antiSpamMaxPerWindow?: number;
  readonly antiSpamWindowMs?: number;
}

export class CommandRouter {
  private readonly wrapped?: Wrapped;
  private readonly incidents?: IncidentJournal;
  private readonly history?: PerformanceHistory;
  readonly quota: ApiQuota;
  readonly jobs = new CommandJobs();
  readonly perf = new CommandPerf();
  private readonly sortedPrefixes: readonly string[];
  private readonly accessMode: AccessMode;
  private readonly registry: CommandRegistry;
  private readonly store: BotDatabase;
  private readonly audit?: AuditService;
  private readonly logger?: Logger;
  private readonly antiSpamMax: number;
  private readonly antiSpamWindowMs: number;

  private readonly mediaCapacity?: MediaCapacity;
  private readonly checkingYoutube = new Map<string, symbol>();
  private readonly preflight?: CommandRouterOptions["preflight"];
  private readonly cooldownMap = new LRUCache<string, number>({ max: 5_000, ttl: 1000 * 60 * 10 });
  private readonly spamWindowMap = new LRUCache<string, number[]>({ max: 2_000, ttl: 1000 * 60 });

  constructor(options: CommandRouterOptions) {
    this.sortedPrefixes = [...options.prefixes].sort((a, b) => b.length - a.length);
    this.accessMode = options.accessMode;
    this.registry = options.registry;
    this.store = options.store;
    this.quota = new ApiQuota(options.store, options.dailyLimits);
    this.wrapped = options.accessMode === "self" ? undefined : options.wrapped;
    this.incidents = options.incidents;
    this.history = options.history;
    this.audit = options.audit;
    this.preflight = options.preflight;
    this.mediaCapacity = options.mediaCapacity;
    this.logger = options.logger;
    this.antiSpamMax = options.antiSpamMaxPerWindow ?? 8;
    this.antiSpamWindowMs = options.antiSpamWindowMs ?? 10_000;
  }

  public async dispatch(ctx: BotContext): Promise<void> {
    if (!ctx.text) return;

    const matchedPrefix = this.sortedPrefixes.find((p) => ctx.text.startsWith(p));
    if (!matchedPrefix) return;

    const withoutPrefix = ctx.text.slice(matchedPrefix.length).trim();
    if (!withoutPrefix) return;

    const parts = withoutPrefix.split(/\s+/);
    const trigger = parts[0]?.toLowerCase() ?? "";
    if (!trigger) return;

    const command = this.registry.get(trigger);
    if (!command) return;

    const self = this.accessMode === "self";
    const control = self ? command.name === "bl" && ctx.raw.key?.fromMe
      : ctx.isOwner && command.name === "add" && parts.length === 1 && !ctx.quoted;
    if (ctx.isGroup && !control) {
      if (accessRevoked()) return;
      if (self ? this.store.isGroupBlacklisted(ctx.chatId) : !this.store.isGroupWhitelisted(ctx.chatId)) return;
    }
    // A mapping may have changed while a passive hook was awaiting I/O.
    const mappedPn = ctx.senderLid && !ctx.raw.key?.fromMe ? this.store.getPnForLid(ctx.senderLid) : null;
    if (mappedPn && ctx.senderPn && mappedPn !== ctx.senderPn) return;
    // An outgoing DM has the bot as actor but the other person as destination.
    // Check the recipient before preflight, even for aliases and destructive actions.
    if (!ctx.isGroup && ctx.isOwner && command.permission === "owner" && command.name !== "bl") {
      const peer = normalizeUserJid(ctx.chatId);
      const ownChat = isPnJid(peer) ? peer === ctx.senderPn
        : isLidJid(peer) && peer === ctx.senderLid && (self || (!!mappedPn && mappedPn === ctx.senderPn));
      if (!ownChat || (ctx.raw.key?.fromMe && !self)) {
        this.audit?.logAccessDenied({ actorId: ctx.senderId, target: matchedPrefix + command.name, reason: "owner_dm_required" });
        return;
      }
    }
    const managedDm = !ctx.isGroup && (ctx.isOwner || (ctx.isWhitelisted && this.accessMode === "whitelist"));
    const grant = managedDm ? this.store.grants.capture(ctx.senderId)
      : ctx.isGroup && !control ? this.store.grants.capture(ctx.chatId) : undefined;
    const rawArgs = withoutPrefix.slice(parts[0]!.length).trim();
    return groupAccess.run(grant, async () => {
      const trace = this.incidents || this.wrapped || this.history || this.audit ? new CommandTrace(command.name) : undefined;
      // The gate stays closed until all access and throttle checks pass.
      if (trace) trace.outcome = "denied";
      try {
        await this.execute(ctx, command, matchedPrefix, parts, rawArgs, trace);
      } finally {
        if (trace) {
          if (accessRevoked()) trace.outcome = "denied";
          try { this.wrapped?.record(ctx, command, trace); }
          catch { this.logger?.warn("Penghitung Wrapped gagal diperbarui."); }
          this.incidents?.record(trace);
          this.history?.record(command.category,trace.result().outcome,trace.durationMs);
        }
      }
    });
  }

  private async execute(ctx: BotContext, command: Command, matchedPrefix: string, parts: string[], rawArgs: string, trace?: CommandTrace): Promise<void> {
    const cmdLabel = matchedPrefix + command.name;

    // 1. Access Mode Gate (strangers are ignored silently on WA, logged in AAA audit + triggers owner alert on 5x/10m)
    if (this.accessMode === "self") {
      if (!ctx.raw.key?.fromMe) {
        return;
      }
    }
    if (this.accessMode === "owner" && !ctx.isOwner) {
      this.logger?.info(
        { cmd: command.name, group: ctx.isGroup },
        "Command diabaikan (mode owner): pengirim bukan Owner.",
      );
      this.audit?.logAccessDenied({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        target: cmdLabel,
        reason: "mode_owner",
      });
      return;
    }
    if (this.accessMode === "whitelist" && !ctx.isOwner && !ctx.isWhitelisted) {
      this.logger?.info(
        { cmd: command.name, group: ctx.isGroup },
        "Command diabaikan (mode whitelist): pengirim belum ada di OWNER_NUMBERS atau whitelist.",
      );
      this.audit?.logAccessDenied({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        target: cmdLabel,
        reason: "not_whitelisted",
      });
      return;
    }

    // Group admin resolution can also yield while another message replaces a draft.
    const args = parts.slice(1);
    const draft = command.captureDraft?.(ctx, args);

    // 2. Group Mute Gate (when bot is muted in a whitelisted group, only Group Admins & Owner can run commands)
    if (ctx.isGroup && !ctx.isOwner && this.store.getGroupSettings(ctx.chatId).muted) {
      const isSenderAdmin = (await ctx.group?.isSenderAdmin()) ?? false;
      if (!isSenderAdmin) {
        this.logger?.debug(
          { cmd: command.name, group: true },
          "Command diabaikan karena mode mute grup aktif untuk member non-admin.",
        );
        return;
      }
    }

    // 3. Anti-Spam Sliding Window (applies to non-owners on valid command triggers only)
    const now = Date.now();
    if (!ctx.isOwner) {
      const timestamps = (this.spamWindowMap.get(ctx.senderId) ?? []).filter(
        (ts) => now - ts < this.antiSpamWindowMs,
      );
      if (timestamps.length >= this.antiSpamMax) {
        if (trace) trace.outcome = "limited";
        this.logger?.warn({ cmd: command.name }, "Rate-limited oleh anti-spam.");
        this.audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "RATE_LIMITED",
          target: cmdLabel,
          status: "limited",
          severity: "warning",
          detail: { windowMs: this.antiSpamWindowMs, maxHits: this.antiSpamMax },
        });
        return;
      }
      timestamps.push(now);
      this.spamWindowMap.set(ctx.senderId, timestamps);
    }

    // 4. Group-Only & Command Permission Gate
    if (command.groupOnly && !ctx.isGroup) {
      await ctx.reply("Perintah ini hanya dapat digunakan di dalam Grup Whitelist.");
      return;
    }

    const requiredPerm = command.permission ?? "whitelist";
    if (requiredPerm === "owner" && !ctx.isOwner) {
      this.audit?.logAccessDenied({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        target: cmdLabel,
        reason: "owner_only_command",
      });
      await ctx.reply("⛔ Perintah ini khusus Owner.");
      return;
    }
    if (requiredPerm === "admin" && !ctx.isOwner) {
      if (!ctx.isGroup) {
        await ctx.reply("Perintah ini hanya dapat digunakan di dalam Grup Whitelist.");
        return;
      }
      const isSenderAdmin = (await ctx.group?.isSenderAdmin()) ?? false;
      if (!isSenderAdmin) {
        this.audit?.logAccessDenied({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          target: cmdLabel,
          reason: "group_admin_only_command",
        });
        await ctx.reply("⛔ Perintah ini khusus Admin Grup atau Owner.");
        return;
      }
    }
    if (requiredPerm === "whitelist" && !ctx.isOwner && !ctx.isWhitelisted && this.accessMode !== "everyone") {
      this.audit?.logAccessDenied({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        target: cmdLabel,
        reason: "whitelist_only_command",
      });
      return;
    }

    // 4. Per-Command Cooldown
    const cooldownMs = command.cooldownMs ?? 1_500;
    const cancelYt = command.name === "yt" && rawArgs === "0";
    if (!ctx.isOwner && cooldownMs > 0 && !cancelYt) {
      const cdKey = `${ctx.senderId}:${command.name}`;
      const expiresAt = this.cooldownMap.get(cdKey) ?? 0;
      if (now < expiresAt) {
        if (trace) trace.outcome = "limited";
        const waitSec = Math.ceil((expiresAt - now) / 1000);
        await ctx.reply(`⏳ Tunggu ${waitSec} detik sebelum memakai perintah ini lagi.`);
        return;
      }
      this.cooldownMap.set(cdKey, now + cooldownMs);
    }

    // 5. Safe Execution
    if (trace) trace.outcome = "ok";
    const trigger = parts[0]!.toLowerCase();
    const startedAt = Date.now();
    const owner = draftKey(ctx);
    let auditId: number | undefined;

    try {
      const failed = await this.perf.track(command.name, () =>
        this.jobs.run(owner, matchedPrefix + trigger, () =>
          commandChat.run(ctx.chatId, () => withTempFiles(async () => {
            if (typeof draft === "string") {
              markInvalidInput();
              await ctx.reply(draft);
              return true;
            }
            // A cold FFprobe check can outlive a newer search or a plain .yt 0.
            // Once admitted, the downloader owns the menu version.
            const checking = command.name === "yt" && rawArgs && !/^\d+$/.test(rawArgs);
            const token = checking ? Symbol() : undefined;
            if (token) this.checkingYoutube.set(owner, token);
            if (cancelYt && !ctx.quoted) this.checkingYoutube.delete(owner);
            let issue: string | undefined;
            try {
              issue = this.quota.check(command.name, args, !!(ctx.media ?? ctx.quoted?.media), ctx);
              if (issue && trace) trace.outcome = "limited";
              const rejection = !issue && this.mediaCapacity?.rejectCritical(ctx, command, args);
              if (rejection) { await rejection; return true; }
              issue ??= this.preflight && await this.preflight(command.name, args, ctx);
              if (token && this.checkingYoutube.get(owner) !== token) {
                if (trace) trace.outcome = "cancelled";
                return true;
              }
            } finally {
              if (token && this.checkingYoutube.get(owner) === token) this.checkingYoutube.delete(owner);
            }
            if (issue) {
              if (trace) trace.code = "preflight";
              markCommandFailure();
              await ctx.reply(issue);
              return true;
            }
            requireAccess();
            const run = () => this.quota.run(ctx, () => {
              if (draft?.signal?.aborted || draft?.current?.() === false) throw new JobCancelledError();
              return command.run(ctx, args, rawArgs);
            });
            const groupHint = ctx.isGroup && command.name === "logexport";
            if (this.mediaCapacity && !groupHint) await this.mediaCapacity.runCommand(ctx, command, args, run, draft?.signal);
            else await run();
            requireAccess();
            auditId = commandAuditId();
            return commandFailed();
          })),
          command.category,
        ),
        ctx.receivedAtMonotonicMs, trace,
      );
      const durationMs = Date.now() - startedAt;
      if (trace) trace.durationMs = durationMs;
      if (!failed) this.store.incrementCommandStat(command.name);
      const outcome = trace?.result().outcome;
      this.audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "COMMAND",
        target: cmdLabel,
        status: outcome === "denied" || outcome === "limited" ? outcome : failed ? "failed" : "ok",
        severity: failed ? "warning" : "info",
        detail: { durationMs, category: command.category, ...(trace && { execution: trace.id, outcome }), ...(auditId ? { auditId } : {}) },
      });
      this.logger?.info(
        { cmd: command.name, durationMs },
        "Command selesai",
      );
    } catch (err) {
      if (accessRevoked()) return;
      trace?.fail(err);
      const durationMs = Date.now() - startedAt;
      if (trace) trace.durationMs = durationMs;
      if (err instanceof MediaQueueFullError || err instanceof JobCancelledError) {
        this.audit?.record({
          actorId: ctx.senderId, actorName: ctx.pushName, action: "COMMAND", target: cmdLabel,
          status: err instanceof MediaQueueFullError ? "limited" : "blocked",
          severity: err instanceof MediaQueueFullError ? "warning" : "info",
          detail: { durationMs, category: command.category, execution: trace?.id,
            outcome: err instanceof MediaQueueFullError ? "full" : "cancelled" },
        });
      }
      if (err instanceof MediaQueueFullError) {
        await ctx.reply(err.message).catch(() => {});
        return;
      }
      if (err instanceof JobCancelledError) {
        await ctx.react("🚫").catch(() => {});
        return;
      }
      const message = safeErrorText(err);
      this.audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "COMMAND",
        target: cmdLabel,
        status: "failed",
        severity: "error",
        detail: { durationMs, category: command.category, execution: trace?.id, outcome: trace?.result().outcome, err: message },
      });
      this.logger?.error({ cmd: command.name, err: message }, "Command gagal");
      await ctx.reply(err instanceof DeliveryError ? err.message : "⚠️ Terjadi kesalahan saat menjalankan perintah.").catch(() => {});
    }
  }
}
