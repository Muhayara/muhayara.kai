import fs from "node:fs";
import type { WaBrowserProfile } from "../../config/env.js";
import type { Command } from "../../core/types.js";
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

      if (!targetVo) {
        await ctx.reply(
          [
            "👁️ *Pembuka Media View-Once (1x Lihat)*",
            `• *Reply* pesan Foto / Video / VN 1x lihat dengan \`${defaultPrefix}rvo\` (atau \`${defaultPrefix}buka\`)`,
            `• Kirim hasil diam-diam ke chat pribadi (DM): \`${defaultPrefix}rvo dm\``,
          ].join("\n"),
        );
        return;
      }

      const quotedStanzaId = ctx.quoted?.stanzaId ?? null;
      if (!targetVo.hasDownloadKeys && quotedStanzaId && options.requestViewOnceResend) {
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

      if (!targetVo.hasDownloadKeys) {
        void ctx.react("⚠️").catch(() => {});
        const webRestricted = Boolean(options.wasWebRestrictedStub?.(ctx.chatId, quotedStanzaId));
        const reason = webRestricted
          ? "Server pusat WhatsApp memfilter kunci enkripsi (`view_once_unavailable_fanout`) untuk pesan 1x lihat ini pada perangkat tertaut berbasis Web/Desktop."
          : "Server WhatsApp tidak menyertakan `mediaKey` pada pesan 1x lihat ini untuk perangkat tertaut (dibatasi kebijakan privasi multi-device WhatsApp terbaru), dan HP utama tidak mengirimkan salinannya via PDO.";

        await ctx.reply(`⚠️ *Media View-Once Dibatasi Server WhatsApp*\n${reason}`);
        return;
      }

      if (!ctx.downloadMedia) {
        await ctx.reply("⚠️ Modul pengunduh media belum siap.");
        return;
      }

      const sub = (args[0] ?? "").trim().toLowerCase();
      const sendToPrivateDm = sub === "dm" || sub === "p" || sub === "private" || sub === "pribadi";
      const targetDmJid = ctx.isOwner
        ? (options.primaryOwnerJid ?? ctx.senderPn ?? ctx.chatId)
        : (ctx.senderPn ?? ctx.senderId);

      const startedAt = Date.now();
      void ctx.react("⏳").catch(() => {});

      const downloaded = await ctx.downloadMedia(
        viewOnceToInboundMedia(targetVo),
        MAX_VIEW_ONCE_BYTES,
      );

      try {
        const sizeBytes = fs.existsSync(downloaded.filePath)
          ? fs.statSync(downloaded.filePath).size
          : 0;
        const caption = targetVo.caption || undefined;

        const deliver = async () => {
          if (targetVo.kind === "image") {
            const payload = {
              kind: "image" as const,
              filePath: downloaded.filePath,
              mimetype: targetVo.mimetype,
              caption,
            };
            if (sendToPrivateDm && ctx.sendMediaTo && targetDmJid !== ctx.chatId) {
              await ctx.sendMediaTo(targetDmJid, payload);
            } else {
              await ctx.sendMedia(payload);
            }
          } else if (targetVo.kind === "video") {
            const payload = {
              kind: "video" as const,
              filePath: downloaded.filePath,
              mimetype: targetVo.mimetype,
              caption,
            };
            if (sendToPrivateDm && ctx.sendMediaTo && targetDmJid !== ctx.chatId) {
              await ctx.sendMediaTo(targetDmJid, payload);
            } else {
              await ctx.sendMedia(payload);
            }
          } else {
            const payload = {
              kind: "audio" as const,
              filePath: downloaded.filePath,
              mimetype: targetVo.mimetype,
              ptt: false,
              fileName: "viewonce_audio.ogg",
            };
            if (sendToPrivateDm && ctx.sendMediaTo && targetDmJid !== ctx.chatId) {
              await ctx.sendMediaTo(targetDmJid, payload);
            } else {
              await ctx.sendMedia(payload);
            }
          }
        };

        await deliver();
        await ctx.react("✅").catch(() => {});

        options.audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "VIEW_ONCE",
          target: targetVo.kind,
          status: "ok",
          severity: "info",
          detail: {
            kind: targetVo.kind,
            delivery: sendToPrivateDm ? "dm" : "chat",
            recoveredFromCache: Boolean(targetVo.recoveredFromCache),
            sizeBytes,
            durationMs: Date.now() - startedAt,
          },
        });
      } catch (err) {
        void ctx.react("❌").catch(() => {});
        const msg = err instanceof Error ? err.message : String(err);
        options.audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "VIEW_ONCE",
          target: targetVo.kind,
          status: "failed",
          severity: "error",
          detail: {
            kind: targetVo.kind,
            err: msg,
            durationMs: Date.now() - startedAt,
          },
        });
        await ctx.reply(`❌ *Gagal Membuka View-Once:* ${msg}`);
      } finally {
        downloaded.cleanup();
      }
    },
  };
}
