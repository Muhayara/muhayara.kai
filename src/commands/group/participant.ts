import { DeliveryError } from "../../core/delivery.js";
import type { BotContext, GroupParticipantsAction } from "../../core/types.js";
import type { AuditService } from "../../services/audit/audit-service.js";
import { currentTrace, markCommandFailure } from "../../services/health/command-perf.js";

const operations = { add: "add_member", remove: "kick", promote: "promote", demote: "demote" };

// Only .addmember has additional instructions for specific rejection codes.
export async function changeParticipant(ctx: BotContext, audit: AuditService | undefined,
  member: string, action: GroupParticipantsAction): Promise<string | undefined> {
  let status = "unconfirmed";
  try {
    const result = await ctx.group?.updateParticipant(member, action);
    if (result && /^(200|[45]\d{2})$/.test(result)) status = result;
  } catch {
    // The connection may have dropped after submission. Never retry automatically.
    status = "connection";
  }
  const ok = status === "200";
  audit?.record({
    actorId: ctx.senderId, actorName: ctx.pushName, action: "GROUP_MOD", target: ctx.chatId,
    status: ok ? "ok" : "failed", severity: ok && (action === "add" || action === "promote") ? "info" : "warning",
    detail: { op: operations[action], member, waStatus: status },
  });
  if (ok) return status;
  const uncertain = status === "unconfirmed" || status === "connection";
  markCommandFailure(uncertain ? new DeliveryError("unconfirmed") : "HTTP " + status);
  const trace = currentTrace();
  if (trace) {
    trace.stage = "ack";
    if (status === "connection") trace.code = "connection";
  }
  if (uncertain) {
    const reason = status === "connection" ? "Koneksi WhatsApp terganggu." : "Konfirmasi WhatsApp tidak lengkap.";
    await ctx.reply(reason + " Periksa daftar anggota dan admin sebelum mencoba lagi.");
    return;
  }
  if (action === "add") return status;
  const reason = status === "403" ? "Periksa izin admin bot."
    : status === "404" ? "Anggota tidak ditemukan." : "Periksa status anggota dan izin bot.";
  await ctx.reply("WhatsApp menolak perubahan (" + status + "). " + reason);
}
