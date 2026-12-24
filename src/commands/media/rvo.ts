import { DeliveryError, sendConfirmed } from "../../core/delivery.js";
import { linkCommandAudit, markCommandFailure } from "../../services/health/command-perf.js";
import fs from "node:fs";
import type { WaBrowserProfile } from "../../config/env.js";
import { JobCancelledError } from "../../services/command-jobs.js";
import { accessRevoked, requireAccess } from "../../services/group-access.js";
import { MediaQueueFullError } from "../../services/media-job-queue.js";
import type { Command, DownloadedInboundMedia } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import {
  viewOnceToInboundMedia,
  type ViewOnceMediaDescriptor,
} from "../../services/media/view-once.js";

const MAX_VIEW_ONCE_BYTES = 35 * 1024 * 1024; // 35 MB streaming guard

export interface CreateViewOnceCommandOptions {
  readonly audit?: AuditService;
  readonly primaryOwnerJid?: string | null;
  readonly defaultPrefix?: string;
  readonly waBrowserProfile?: WaBrowserProfile;
  readonly wasWebRestrictedStub?: (chatId: string, stanzaId: string | null | undefined) => boolean;
  readonly requestViewOnceResend?: (params: {
    readonly chatId: string;
    readonly stanzaId: string;
    readonly participant?: string | null;
  }) => Promise<ViewOnceMediaDescriptor | null>;
}

export function createViewOnceCommand(options: CreateViewOnceCommandOptions = {}): Command {
  const defaultPrefix = options.defaultPrefix ?? ".";

  return {
    name: "rvo",
    aliases: ["vo", "viewonce", "buka"],
    category: "media",
    description: "Buka & unduh foto, video, atau voice note View-Once (1x Lihat) menjadi media normal.",
    usage: "rvo [dm]",
    permission: "whitelist",
    cooldownMs: 2_000,
    async run(ctx, args) {
      let targetVo = ctx.quoted?.viewOnceMedia ?? ctx.viewOnceMedia ?? null;

      const sub = (args[0] ?? "").trim().toLowerCase();
      const sendToPrivateDm = sub === "dm" || sub === "p" || sub === "private" || sub === "pribadi";
      const targetDmJid = ctx.isOwner
        ? (options.primaryOwnerJid ?? ctx.senderPn ?? ctx.senderId)
        : (ctx.senderPn ?? ctx.senderId);

      const startedAt = Date.now();
      let stage: "input" | "availability" | "download" | "send" = "input";
      let outcome = "missing_input";
      let downloaded: DownloadedInboundMedia | undefined;
      let sizeBytes = 0;
      let cleanupFailed = false;
      // A failed notice must not replace the original reason or expose transport errors.
      const notice = async (text: string) => {
        if (!accessRevoked()) await ctx.reply(text).catch(() => {});
      };
      try {
        const quotedStanzaId = ctx.quoted?.stanzaId ?? null;
        const knownRestrictedStub = Boolean(
          quotedStanzaId && options.wasWebRestrictedStub?.(ctx.chatId, quotedStanzaId),
        );

        if (!targetVo && !knownRestrictedStub) {
          await notice([
            "Balas pesan sekali lihat dengan `" + defaultPrefix + "rvo`.",
            "Gunakan `" + defaultPrefix + "rvo dm` untuk tujuan pribadi.",
          ].join("\n"));
          return;
        }

        stage = "availability";
        if ((!targetVo || !targetVo.hasDownloadKeys) && quotedStanzaId && options.requestViewOnceResend) {
          void ctx.react("🔄").catch(() => {});
          const recovered = await options.requestViewOnceResend({
            chatId: ctx.chatId,
            stanzaId: quotedStanzaId,
            participant: ctx.quoted?.senderId ?? null,
          });
          if (recovered?.hasDownloadKeys) {
            targetVo = recovered;
          }
        }

        if (!targetVo || !targetVo.hasDownloadKeys) {
          outcome = "unavailable";
          void ctx.react("⚠️").catch(() => {});
          await notice("Media sekali lihat tidak tersedia untuk bot. Jika diperlukan, minta pengirim membagikan salinan biasa.");
          return;
        }

        if (!ctx.downloadMedia) {
          outcome = "module_unavailable";
          await notice("⚠️ Modul pengunduh media belum siap.");
          return;
        }

        if (sendToPrivateDm && ctx.isGroup && (!targetDmJid || targetDmJid.endsWith("@g.us"))) {
          outcome = "invalid_destination";
          await notice("Tujuan DM tidak tersedia. Media tidak dikirim.");
          return;
        }

        stage = "download";
        void ctx.react("⏳").catch(() => {});
        downloaded = await ctx.downloadMedia(viewOnceToInboundMedia(targetVo), MAX_VIEW_ONCE_BYTES);
        const { filePath } = downloaded;
        sizeBytes = fs.statSync(filePath).size;
        if (!sizeBytes) {
          outcome = "empty_file";
          await notice("Berkas media kosong. Media tidak dikirim.");
          return;
        }
        const caption = targetVo.caption || undefined;

        requireAccess();
        stage = "send";
        if (targetVo.kind === "image") {
          const payload = {
            kind: "image" as const,
            filePath,
            mimetype: targetVo.mimetype,
            caption,
          };
          await sendConfirmed(ctx, payload, sendToPrivateDm ? targetDmJid : undefined);
        } else if (targetVo.kind === "video") {
          const payload = {
            kind: "video" as const,
            filePath,
            mimetype: targetVo.mimetype,
            caption,
          };
          await sendConfirmed(ctx, payload, sendToPrivateDm ? targetDmJid : undefined);
        } else {
          const payload = {
            kind: "audio" as const,
            filePath,
            mimetype: targetVo.mimetype,
            ptt: false,
            fileName: "viewonce_audio.ogg",
          };
          await sendConfirmed(ctx, payload, sendToPrivateDm ? targetDmJid : undefined);
        }
        outcome = "confirmed";
        await ctx.react("✅").catch(() => {});
      } catch (err) {
        if (accessRevoked() || err instanceof JobCancelledError || err instanceof MediaQueueFullError) {
          outcome = accessRevoked() ? "revoked" : err instanceof JobCancelledError ? "cancelled" : "queue_full";
          throw err;
        }
        // Never forward provider exceptions, signed URLs or filesystem paths to chat or audit.
        const delivery = stage === "send" && err instanceof DeliveryError ? err.status : undefined;
        outcome = delivery ?? stage + "_failed";
        const message = delivery === "unconfirmed"
          ? "Pengiriman belum dikonfirmasi WhatsApp. Periksa chat sebelum mencoba lagi."
          : delivery === "rejected" ? "WhatsApp menolak pengiriman media."
          : stage === "send" ? "Pengiriman media bermasalah. Periksa chat sebelum mencoba lagi."
          : stage === "download" ? "Media tidak berhasil diunduh."
          : "Media tidak dapat diperiksa.";
        void ctx.react("❌").catch(() => {});
        await notice(message);
      } finally {
        const confirmed = outcome === "confirmed";
        if (!confirmed) markCommandFailure();
        try {
          downloaded?.cleanup();
        } catch {
          // Cleanup problems do not change an already confirmed delivery.
          cleanupFailed = true;
        }
        const auditId = options.audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "VIEW_ONCE",
          target: targetVo?.kind ?? "input",
          status: confirmed ? "ok" : "failed",
          severity: !cleanupFailed && (confirmed || stage === "input") ? "info" : "warning",
          detail: {
            stage, outcome, cleanupFailed,
            delivery: sendToPrivateDm ? "dm" : "chat",
            ...(options.waBrowserProfile ? { profile: options.waBrowserProfile } : {}),
            ...(ctx.quoted?.stanzaId && options.wasWebRestrictedStub?.(ctx.chatId, ctx.quoted.stanzaId)
              ? { webRestricted: true }
              : {}),
            ...(confirmed ? { sizeBytes, recoveredFromCache: Boolean(targetVo?.recoveredFromCache) } : {}),
            durationMs: Date.now() - startedAt,
          },
        });
        if (auditId) linkCommandAudit(auditId);
      }
    },
  };
}
