/**
 * Pure JID & LID utilities tailored for Baileys v7 (@s.whatsapp.net & @lid).
 */

export function extractDigits(input: string): string {
  return input.replace(/\D+/g, "");
}

/**
 * Strips `:deviceId` suffixes from user JIDs/LIDs while preserving domain.
 * Examples:
 * - "628123456:41@s.whatsapp.net" -> "628123456@s.whatsapp.net"
 * - "99887766:2@lid" -> "99887766@lid"
 */
export function normalizeUserJid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const atIndex = trimmed.indexOf("@");
  if (atIndex === -1) return null;

  const userPart = trimmed.slice(0, atIndex);
  const serverPart = trimmed.slice(atIndex + 1).toLowerCase();
  if (!userPart || !serverPart) return null;

  if (serverPart === "s.whatsapp.net" || serverPart === "c.us") {
    const baseUser = userPart.split(":")[0] ?? "";
    const digits = extractDigits(baseUser);
    return digits ? `${digits}@s.whatsapp.net` : null;
  }

  if (serverPart === "lid") {
    const baseLid = userPart.split(":")[0]?.trim() ?? "";
    return baseLid ? `${baseLid}@lid` : null;
  }

  return `${userPart}@${serverPart}`;
}

export function toPnJid(phoneOrJid: string): string | null {
  const normalized = normalizeUserJid(phoneOrJid);
  if (normalized && isPnJid(normalized)) {
    return normalized;
  }
  const digits = extractDigits(phoneOrJid);
  if (digits.length < 8 || digits.length > 16) {
    return null;
  }
  return `${digits}@s.whatsapp.net`;
}

export function isPnJid(jid: string | null | undefined): jid is string {
  return typeof jid === "string" && jid.endsWith("@s.whatsapp.net");
}

export function isLidJid(jid: string | null | undefined): jid is string {
  return typeof jid === "string" && jid.endsWith("@lid");
}

export function isGroupJid(jid: string | null | undefined): boolean {
  return typeof jid === "string" && jid.endsWith("@g.us");
}

export function isIgnoredChatJid(jid: string | null | undefined): boolean {
  if (!jid) return true;
  return (
    jid === "status@broadcast" ||
    jid.endsWith("@broadcast") ||
    jid.endsWith("@newsletter")
  );
}

export function jidToDigits(jid: string | null | undefined): string {
  if (!jid) return "";
  const atIndex = jid.indexOf("@");
  const left = atIndex >= 0 ? jid.slice(0, atIndex) : jid;
  const withoutDevice = left.split(":")[0] ?? "";
  return extractDigits(withoutDevice);
}
