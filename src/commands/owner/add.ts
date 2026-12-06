import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import { extractDigits, isPnJid, jidToDigits, toPnJid } from "../../utils/jid.js";
import type { LidResolverFn } from "./whitelist.js";

export type ParsedAddTarget =
  | { readonly kind: "empty" }
  | {
      readonly kind: "phone";
      readonly pnJid: string;
      readonly digits: string;
      readonly note: string;
    }
  | { readonly kind: "non_phone"; readonly rawText: string };

/**
 * Memisahkan nomor telepon target (mendukung `628...`, `08...`, maupun `+62 812-...`)
 * beserta catatan opsional di belakangnya, serta mendeteksi input teks nama grup (persiapan Slice 2).
 */
export function parseAddTargetInput(rawArgs: string): ParsedAddTarget {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "empty" };
  }

  const phoneMatch = trimmed.match(/^\+?[\d][\d\s().-]{6,23}/);
  if (phoneMatch) {
    const rawPhoneChunk = phoneMatch[0];
    const note = trimmed.slice(rawPhoneChunk.length).trim();
    let digits = extractDigits(rawPhoneChunk);

    if (!rawPhoneChunk.trim().startsWith("+") && digits.startsWith("08") && digits.length >= 9 && digits.length <= 14) {
      digits = `62${digits.slice(1)}`;
    }

    const pnJid = toPnJid(digits);
    if (pnJid) {
      return {
        kind: "phone",
        pnJid,
        digits: jidToDigits(pnJid),
        note,
      };
    }
  }

  return { kind: "non_phone", rawText: trimmed };
}

export function createAddCommand(
  store: BotDatabase,
  resolveLidForPn?: LidResolverFn,
  audit?: AuditService,
  defaultPrefix: string = ".",
): Command {
  return {
    name: "add",
    category: "owner",
    description: "Tambah cepat nomor target ke daftar whitelist (khusus Owner).",
    usage: "add <nomor_target> [catatan]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, _args, rawArgs) {
      const parsed = parseAddTargetInput(rawArgs);

      if (parsed.kind === "empty") {
        // Jika Owner me-reply pesan user di masa depan tanpa mengetik nomor
        const quotedSender = ctx.quoted?.senderId ?? null;
        if (quotedSender && isPnJid(quotedSender)) {
          let resolvedLid: string | null = null;
          if (resolveLidForPn) {
            try {
              resolvedLid = await resolveLidForPn(quotedSender);
            } catch {
              resolvedLid = null;
            }
          }
          const saved = store.addWhitelistedUser({
            pn: quotedSender,
            lid: resolvedLid,
            note: "",
            addedBy: ctx.senderId,
          });
          const digits = jidToDigits(saved.pn);
          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: digits,
            status: "ok",
            severity: "info",
            detail: { op: "whitelist_add", via: "add_reply", lid: saved.lid },
          });
          const lidInfo = saved.lid ? `\n• LID: \`${saved.lid}\`` : "";
          await ctx.reply(`✅ Nomor *${digits}* berhasil ditambahkan ke whitelist.${lidInfo}`);
          return;
        }

        await ctx.reply(
          [
            "➕ *Tambah Whitelist Cepat*",
            `• Contoh internasional: \`${defaultPrefix}add 6281234567890 [catatan]\``,
            `• Contoh nomor lokal: \`${defaultPrefix}add 081234567890 Teman\``,
            `• Lihat/hapus daftar: \`${defaultPrefix}wl list\` / \`${defaultPrefix}wl del <nomor>\``,
          ].join("\n"),
        );
        return;
      }

      if (parsed.kind === "non_phone") {
        await ctx.reply(
          [
            `ℹ️ Input *"${parsed.rawText}"* terdeteksi bukan nomor telepon.`,
            `• Untuk whitelist user saat ini (Slice 1 — DM Only), gunakan: \`${defaultPrefix}add <nomor_target> [catatan]\``,
            `• Dukungan \`${defaultPrefix}add <nama grup>\` sudah disiapkan di rencana **Slice 2**.`,
          ].join("\n"),
        );
        return;
      }

      let resolvedLid: string | null = null;
      if (resolveLidForPn) {
        try {
          resolvedLid = await resolveLidForPn(parsed.pnJid);
        } catch {
          resolvedLid = null;
        }
      }

      const saved = store.addWhitelistedUser({
        pn: parsed.pnJid,
        lid: resolvedLid,
        note: parsed.note,
        addedBy: ctx.senderId,
      });

      audit?.record({
        actorId: ctx.senderId,
        actorName: ctx.pushName,
        action: "ROLE_CHANGE",
        target: parsed.digits,
        status: "ok",
        severity: "info",
        detail: {
          op: "whitelist_add",
          via: "add_cmd",
          lid: saved.lid,
          note: saved.note,
        },
      });

      const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
      const lidInfo = saved.lid ? `\n• LID: \`${saved.lid}\`` : "";
      await ctx.reply(
        `✅ Nomor *${parsed.digits}* berhasil ditambahkan ke whitelist.${noteInfo}${lidInfo}`,
      );
    },
  };
}
