import { markCommandFailure, markInvalidInput, markCommandDenied } from "../../services/health/command-perf.js";
import type { ParticipatingGroupSummary } from "../../core/connection.js";
import type { Command } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import type { BotDatabase } from "../../services/db/store.js";
import {
  extractDigits,
  isGroupJid,
  isLidJid,
  isPnJid,
  jidToDigits,
  toPnJid,
} from "../../utils/jid.js";
import type { LidResolverFn } from "./whitelist.js";

export interface AddCommandGroupProviders {
  readonly listParticipatingGroups?: () => Promise<readonly ParticipatingGroupSummary[]>;
  readonly getGroupSummary?: (groupJid: string) => Promise<ParticipatingGroupSummary | null>;
}

export type ParsedAddTarget =
  | { readonly kind: "empty" }
  | {
      readonly kind: "phone";
      readonly pnJid: string;
      readonly digits: string;
      readonly note: string;
    }
  | {
      readonly kind: "group_jid";
      readonly groupJid: string;
      readonly note: string;
    }
  | {
      readonly kind: "group_name";
      readonly groupQuery: string;
      readonly note: string;
    };

export type GroupMatchResult =
  | { readonly kind: "none" }
  | {
      readonly kind: "unique";
      readonly matchType: "exact" | "partial";
      readonly group: ParticipatingGroupSummary;
    }
  | {
      readonly kind: "ambiguous";
      readonly candidates: readonly ParticipatingGroupSummary[];
    };

function normalizeGroupSearchText(input: string): string {
  return input.trim().replace(/\s+/g, " ").toLowerCase();
}

export function matchParticipatingGroups(
  groups: readonly ParticipatingGroupSummary[],
  rawQuery: string,
): GroupMatchResult {
  const query = normalizeGroupSearchText(rawQuery);
  if (!query) return { kind: "none" };

  const exact = groups.filter((g) => normalizeGroupSearchText(g.subject) === query);
  if (exact.length === 1) {
    return { kind: "unique", matchType: "exact", group: exact[0]! };
  }
  if (exact.length > 1) {
    return { kind: "ambiguous", candidates: exact };
  }

  const partial = groups.filter((g) => normalizeGroupSearchText(g.subject).includes(query));
  if (partial.length === 1) {
    return { kind: "unique", matchType: "partial", group: partial[0]! };
  }
  if (partial.length > 1) {
    return { kind: "ambiguous", candidates: partial };
  }

  return { kind: "none" };
}

/**
 * Memisahkan input `.add`:
 * - JID grup eksplisit (`120363...@g.us [catatan]`)
 * - Nomor telepon (`628...`, `08...`, `+62 812-... [catatan]`)
 * - Nama grup (`<nama grup> [| catatan]`)
 */
export function parseAddTargetInput(rawArgs: string): ParsedAddTarget {
  const trimmed = rawArgs.trim();
  if (!trimmed) {
    return { kind: "empty" };
  }

  const groupJidMatch = trimmed.match(/^([^\s@|]+@g\.us)(?:\s*\|\s*(.*)|\s+(.*))?$/i);
  if (groupJidMatch) {
    const groupJid = groupJidMatch[1]!.toLowerCase();
    const note = (groupJidMatch[2] ?? groupJidMatch[3] ?? "").trim();
    return {
      kind: "group_jid",
      groupJid,
      note,
    };
  }

  const pnJidMatch = trimmed.match(/^([^\s@|]+@s\.whatsapp\.net)(?:\s*\|\s*(.*)|\s+(.*))?$/i);
  if (pnJidMatch) {
    const pnJid = toPnJid(pnJidMatch[1]!);
    if (pnJid) {
      const note = (pnJidMatch[2] ?? pnJidMatch[3] ?? "").trim();
      return {
        kind: "phone",
        pnJid,
        digits: jidToDigits(pnJid),
        note,
      };
    }
  }

  const phoneMatch = trimmed.match(/^(\+?[\d][\d\s().-]{6,23})(?=$|\s|\|)/);
  if (phoneMatch) {
    const rawPhoneChunk = phoneMatch[1]!;
    const rest = trimmed.slice(rawPhoneChunk.length).trim();
    const note = rest.startsWith("|") ? rest.slice(1).trim() : rest;
    let digits = extractDigits(rawPhoneChunk);

    if (
      !rawPhoneChunk.trim().startsWith("+") &&
      digits.startsWith("08") &&
      digits.length >= 9 &&
      digits.length <= 14
    ) {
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

  const pipeIdx = trimmed.indexOf("|");
  const groupQuery = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();
  const note = pipeIdx >= 0 ? trimmed.slice(pipeIdx + 1).trim() : "";
  if (!groupQuery) {
    return { kind: "empty" };
  }

  return {
    kind: "group_name",
    groupQuery,
    note,
  };
}

export function createAddCommand(
  store: BotDatabase,
  resolveLidForPn?: LidResolverFn,
  audit?: AuditService,
  defaultPrefix: string = ".",
  groupProviders?: AddCommandGroupProviders,
): Command {
  return {
    name: "add",
    category: "owner",
    description: "Tambah cepat nomor user atau grup WhatsApp ke daftar whitelist (khusus Owner).",
    usage: "add [nomor_target | nama_grup] [| catatan]",
    permission: "owner",
    cooldownMs: 0,
    async run(ctx, _args, rawArgs) {
      if (ctx.isGroup && (rawArgs.trim() || ctx.quoted)) {
        markCommandDenied();
        if (store.isGroupWhitelisted(ctx.chatId)) await ctx.reply("Tambahkan pengguna atau grup lain melalui DM Owner.");
        return;
      }
      const parsed = parseAddTargetInput(rawArgs);

      if (parsed.kind === "empty") {
        // 1. Jika Owner me-reply pesan user di DM -> whitelist user tersebut
        const quotedSender = ctx.quoted?.senderId ?? null;
        const quotedPn = isPnJid(quotedSender)
          ? quotedSender
          : isLidJid(quotedSender)
            ? store.getPnForLid(quotedSender)
            : null;

        if (quotedPn) {
          let resolvedLid: string | null = isLidJid(quotedSender) ? quotedSender : null;
          if (!resolvedLid && resolveLidForPn) {
            try {
              resolvedLid = await resolveLidForPn(quotedPn);
            } catch {
              resolvedLid = null;
            }
          }
          const saved = store.addWhitelistedUser({
            pn: quotedPn,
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
          await ctx.reply(`Nomor *${digits}* berhasil ditambahkan ke whitelist.${lidInfo}`);
          return;
        }

        // 2. Jika Owner mengetik `.add` tanpa argumen langsung di dalam grup -> daftarkan grup tersebut
        if (ctx.isGroup && isGroupJid(ctx.chatId)) {
          let summary: ParticipatingGroupSummary | null = null;
          if (groupProviders?.getGroupSummary) {
            try {
              summary = await groupProviders.getGroupSummary(ctx.chatId);
            } catch {
              summary = null;
            }
          }

          const saved = store.addWhitelistedGroup({
            jid: ctx.chatId,
            name: summary?.subject?.trim() || ctx.chatId,
            note: "",
            addedBy: ctx.senderId,
          });

          audit?.record({
            actorId: ctx.senderId,
            actorName: ctx.pushName,
            action: "ROLE_CHANGE",
            target: saved.jid,
            status: "ok",
            severity: "info",
            detail: {
              op: "group_whitelist_add",
              via: "add_in_group",
              groupName: saved.name,
            },
          });

          await ctx.reply(
            `Grup *${saved.name}* (\`${saved.jid}\`) berhasil ditambahkan ke whitelist.`,
          );
          return;
        }

        await ctx.reply(
          [
            "➕ *Tambah Whitelist Cepat (User & Grup)*",
            `• Nomor internasional: \`${defaultPrefix}add 6281234567890 [catatan]\``,
            `• Nomor lokal: \`${defaultPrefix}add 081234567890 Teman\``,
            `• Nama grup: \`${defaultPrefix}add <nama grup> [| catatan]\``,
            `• Di dalam grup: ketik \`${defaultPrefix}add\` langsung di grup tersebut`,
            `• Lihat/hapus daftar: \`${defaultPrefix}wl list\` / \`${defaultPrefix}wl del <nomor | nama grup>\``,
          ].join("\n"),
        );
        return;
      }

      if (parsed.kind === "group_jid") {
        let resolvedName = parsed.groupJid;
        if (groupProviders?.getGroupSummary) {
          try {
            const summary = await groupProviders.getGroupSummary(parsed.groupJid);
            if (summary?.subject?.trim()) {
              resolvedName = summary.subject.trim();
            }
          } catch {
            // fallback ke JID bila metadata belum tersedia
          }
        } else if (groupProviders?.listParticipatingGroups) {
          try {
            const allGroups = await groupProviders.listParticipatingGroups();
            const found = allGroups.find((g) => g.jid.toLowerCase() === parsed.groupJid);
            if (found?.subject?.trim()) {
              resolvedName = found.subject.trim();
            }
          } catch {
            // fallback ke JID
          }
        }

        const saved = store.addWhitelistedGroup({
          jid: parsed.groupJid,
          name: resolvedName,
          note: parsed.note,
          addedBy: ctx.senderId,
        });

        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "ROLE_CHANGE",
          target: saved.jid,
          status: "ok",
          severity: "info",
          detail: {
            op: "group_whitelist_add",
            via: "add_group_jid",
            groupName: saved.name,
            note: saved.note,
          },
        });

        const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
        await ctx.reply(
          `Grup *${saved.name}* (\`${saved.jid}\`) berhasil ditambahkan ke whitelist.${noteInfo}`,
        );
        return;
      }

      if (parsed.kind === "group_name") {
        if (!groupProviders?.listParticipatingGroups) {
          markCommandFailure("belum dikonfigurasi");
          await ctx.reply(
            [
              `⚠️ Pencarian daftar grup untuk *"${parsed.groupQuery}"* belum tersedia saat ini.`,
              `• Gunakan JID grup: \`${defaultPrefix}add 120363...@g.us\``,
              `• Atau ketik \`${defaultPrefix}add\` langsung di dalam grup target.`,
            ].join("\n"),
          );
          return;
        }

        let groups: readonly ParticipatingGroupSummary[];
        try {
          groups = await groupProviders.listParticipatingGroups();
        } catch {
          markCommandFailure();
          await ctx.reply(
            "⚠️ Gagal mengambil daftar grup dari WhatsApp. Pastikan koneksi bot stabil atau ketik `.add` langsung di dalam grup.",
          );
          return;
        }

        const match = matchParticipatingGroups(groups, parsed.groupQuery);
        if (match.kind === "none") {
          markInvalidInput();
          await ctx.reply(
            [
              `Tidak ditemukan grup yang diikuti bot dengan nama *"${parsed.groupQuery}"*.`,
              `• Pastikan bot sudah tergabung di grup tersebut.`,
              `• Atau ketik \`${defaultPrefix}add\` langsung di dalam grup target.`,
            ].join("\n"),
          );
          return;
        }

        if (match.kind === "ambiguous") {
          const maxShown = 10;
          const candidateLines = match.candidates.slice(0, maxShown).map((g, idx) => {
            const memberLabel = g.participantsCount > 0 ? ` (${g.participantsCount} anggota)` : "";
            return `${idx + 1}. *${g.subject}*${memberLabel} — \`${g.jid}\``;
          });
          if (match.candidates.length > maxShown) {
            candidateLines.push(`…dan ${match.candidates.length - maxShown} grup lainnya.`);
          }

          markInvalidInput();
          await ctx.reply(
            [
              `⚠️ Ditemukan *${match.candidates.length} grup* dengan nama mirip *"${parsed.groupQuery}"*:`,
              ...candidateLines,
              "",
              `Ketik nama grup yang lebih spesifik atau gunakan JID grup (\`${defaultPrefix}add <jid@g.us>\`).`,
            ].join("\n"),
          );
          return;
        }

        const saved = store.addWhitelistedGroup({
          jid: match.group.jid,
          name: match.group.subject.trim() || match.group.jid,
          note: parsed.note,
          addedBy: ctx.senderId,
        });

        audit?.record({
          actorId: ctx.senderId,
          actorName: ctx.pushName,
          action: "ROLE_CHANGE",
          target: saved.jid,
          status: "ok",
          severity: "info",
          detail: {
            op: "group_whitelist_add",
            via: "add_group_name",
            matchType: match.matchType,
            groupName: saved.name,
            note: saved.note,
          },
        });

        const noteInfo = saved.note ? `\n• Catatan: ${saved.note}` : "";
        await ctx.reply(
          `Grup *${saved.name}* (\`${saved.jid}\`) berhasil ditambahkan ke whitelist.${noteInfo}`,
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
        `Nomor *${parsed.digits}* berhasil ditambahkan ke whitelist.${noteInfo}${lidInfo}`,
      );
    },
  };
}
