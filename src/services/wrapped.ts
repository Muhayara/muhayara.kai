import { createHmac, randomBytes } from "node:crypto";
import { LRUCache } from "lru-cache";
import type { DatabaseSync } from "node:sqlite";
import type { BotContext, Command } from "../core/types.js";
import type { CommandTrace } from "./health/command-trace.js";
import { PLATFORM_LABELS } from "./downloader/types.js";
import { isLidJid, normalizeUserJid } from "../utils/jid.js";

export const dayMs = 86_400_000;
export const wibDay = (ms: number) => Math.floor((ms + 7 * 3600_000) / dayMs);
export const dayLabel = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
const platforms: Record<string, string> = {
  ...PLATFORM_LABELS, mediafire: "MediaFire", terabox: "TeraBox", ttsticker: "TikTok Sticker", telesticker: "Telegram Sticker",
};
export const platformName = (key: string) => Object.hasOwn(platforms, key) ? platforms[key]! : "";
export type Period = "minggu" | "bulan" | "tahun" | "all";

function start(day: number, period: Period) {
  const date = new Date(day * dayMs);
  if (period === "minggu") return day - 6;
  if (period === "all") return day - 365;
  return Date.UTC(date.getUTCFullYear(), period === "bulan" ? date.getUTCMonth() : 0, 1) / dayMs;
}

const mergeCounts = ` ON CONFLICT(day,hour,actor,room,cmd,platform)
  DO UPDATE SET n=n+excluded.n, ok=ok+excluded.ok`;

// One bucket per active combination, never message IDs, arguments, URLs or names.
export class Wrapped {
  private readonly key: Buffer;
  private swept = -1;
  // Normalization can offer the same verified mapping for every message.
  private readonly linked = new LRUCache<string, string>({ max: 1024 });

  constructor(private readonly db: DatabaseSync, private readonly resolve: (lid: string) => string | null) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wrapped_meta (id INTEGER PRIMARY KEY, secret BLOB NOT NULL, since INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS wrapped_off (actor TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS wrapped_counts (
        day INTEGER NOT NULL, hour INTEGER NOT NULL, actor TEXT NOT NULL, room TEXT NOT NULL,
        cmd TEXT NOT NULL, category TEXT NOT NULL, platform TEXT NOT NULL, n INTEGER NOT NULL, ok INTEGER NOT NULL,
        PRIMARY KEY(day,hour,actor,room,cmd,platform)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS wrapped_actor ON wrapped_counts(actor,day);
      CREATE INDEX IF NOT EXISTS wrapped_room ON wrapped_counts(room,day) WHERE room!='';
    `);
    db.prepare("INSERT OR IGNORE INTO wrapped_meta VALUES(1,?,?)").run(randomBytes(32), Date.now());
    this.key = Buffer.from(db.prepare("SELECT secret FROM wrapped_meta WHERE id=1").get()!.secret as Uint8Array);
    this.prune(wibDay(Date.now()));
  }

  private prune(day: number) {
    if (this.swept === day) return;
    this.db.prepare("DELETE FROM wrapped_counts WHERE day < ?").run(day - 365);
    this.swept = day;
  }

  private digest(value: string) {
    return createHmac("sha256", this.key).update(value).digest("hex").slice(0,32);
  }

  private actor(jid: string) {
    const id = normalizeUserJid(jid) ?? jid;
    return this.digest(isLidJid(id) ? this.resolve(id) ?? id : id);
  }

  private disabled(actor: string) {
    return !!this.db.prepare("SELECT 1 FROM wrapped_off WHERE actor=?").get(actor);
  }

  private atomic(fn: () => void) {
    this.db.exec("SAVEPOINT wrapped");
    try {
      fn();
      this.db.exec("RELEASE wrapped");
    } catch (e) {
      this.db.exec("ROLLBACK TO wrapped; RELEASE wrapped");
      throw e;
    }
  }

  // Old LID-only buckets follow the verified mapping. A prior opt-out wins.
  link(lid: string, pn: string) {
    if (this.linked.get(lid) === pn) return;
    const old = this.digest(lid), actor = this.digest(pn);
    const off = this.disabled(old);
    if (!off && !this.db.prepare("SELECT 1 FROM wrapped_counts WHERE actor=? LIMIT 1").get(old)) {
      this.linked.set(lid,pn);
      return;
    }
    this.atomic(() => {
      if (off) this.db.prepare("INSERT OR IGNORE INTO wrapped_off VALUES(?)").run(actor);
      this.db.prepare(`INSERT INTO wrapped_counts
        SELECT day,hour,?,room,cmd,category,platform,n,ok FROM wrapped_counts WHERE actor=?` + mergeCounts).run(actor,old);
      this.db.prepare("DELETE FROM wrapped_counts WHERE actor=?").run(old);
      this.db.prepare("DELETE FROM wrapped_off WHERE actor=?").run(old);
    });
    this.linked.set(lid,pn);
  }

  // Called in the whitelist revocation transaction. Keep personal counts only.
  detachGroup(jid: string) {
    const room = this.digest(jid);
    this.db.prepare(`INSERT INTO wrapped_counts
      SELECT day,hour,actor,'',cmd,category,platform,n,ok FROM wrapped_counts WHERE room!='' AND room=?` + mergeCounts).run(room);
    this.db.prepare("DELETE FROM wrapped_counts WHERE room!='' AND room=?").run(room);
  }

  preference(jid: string, action: "off" | "on" | "hapus") {
    const actor = this.actor(jid);
    this.atomic(() => {
      if (action === "on") this.db.prepare("DELETE FROM wrapped_off WHERE actor=?").run(actor);
      else this.db.prepare("INSERT OR IGNORE INTO wrapped_off VALUES(?)").run(actor);
      if (action === "hapus") this.db.prepare("DELETE FROM wrapped_counts WHERE actor=?").run(actor);
    });
  }

  record(ctx: BotContext, command: Command, trace: CommandTrace, now = Date.now()) {
    const { outcome } = trace.result();
    if (command.name === "wrapped" || outcome === "denied") return;
    const downloads = trace.downloadPlatforms.filter(platformName);
    const countCommand = !["cancelled","invalid","limited"].includes(outcome);
    if (!countCommand && !downloads.length) return;
    const day = wibDay(now);
    this.prune(day);
    const actor = this.actor(ctx.senderPn ?? ctx.senderId);
    if (this.disabled(actor)) return;
    const hour = (new Date(now).getUTCHours() + 7) % 24;
    const room = ctx.isGroup ? this.digest(ctx.chatId) : "";
    const insert = this.db.prepare(`INSERT INTO wrapped_counts VALUES(?,?,?,?,?,?,?,1,?)` + mergeCounts);
    // Keep historical single-download rows intact. An empty command means an
    // additional confirmed URL only. All buckets share retention and erasure.
    const record = () => {
      if (countCommand) insert.run(day,hour,actor,room,command.name,command.category,
        downloads[0] ?? "", Number(outcome === "ok" || outcome === "fallback"));
      for (let i = countCommand ? 1 : 0; i < downloads.length; i++)
        insert.run(day,hour,actor,room,"","",downloads[i]!,0);
    };
    if (downloads.length > 1) this.atomic(record);
    else record();
  }

  report(jid: string, group: boolean, period: Period, downloadsOnly: boolean, now = Date.now()) {
    const today = wibDay(now);
    const key = group ? this.digest(jid) : this.actor(jid);
    const since = Math.max(start(today,period),wibDay(Number(this.db.prepare("SELECT since FROM wrapped_meta WHERE id=1").get()!.since)));
    const scope = (group ? "room!='' AND room" : "actor") + "=? AND day BETWEEN ? AND ?";
    const args = [key,since,today] as const;
    const lines = [group ? "*Rekap grup*" : "*Wrapped pribadi*", dayLabel(since)+" – "+dayLabel(today)+" WIB"];
    if (!group && this.disabled(key)) lines.push("Pencatatan dijeda. Gunakan .wrapped on untuk melanjutkan.");
    const daily = this.db.prepare(`SELECT day,sum(n) n,sum(ok) ok FROM wrapped_counts WHERE ${scope} AND cmd!='' GROUP BY day ORDER BY day`).all(...args);

    let total = 0, ok = 0, peak = daily[0]!;
    for (const row of daily) {
      if (Number(row.n)>Number(peak.n)) peak = row;
      total += Number(row.n);
      ok += Number(row.ok);
    }
    if (!downloadsOnly && total) {
      lines.push("", `Berhasil ${ok}/${total} perintah (${(100*ok/total).toFixed(1)}%)`,
        `Teraktif ${dayLabel(Number(peak.day))} • ${peak.n} perintah`,
        `${daily.length} hari aktif`, "", "*Perintah teratas*");
      const top = this.db.prepare(`SELECT cmd,sum(n) uses FROM wrapped_counts WHERE ${scope} AND cmd!=''
        GROUP BY cmd ORDER BY uses DESC,cmd LIMIT 5`).all(...args);
      for (const row of top) lines.push(`.${row.cmd}  ${row.uses}×`);
    }
    const downloads = this.db.prepare(`SELECT platform,sum(n) downloads FROM wrapped_counts WHERE ${scope}
      AND platform!='' GROUP BY platform ORDER BY downloads DESC,platform`).all(...args);
    if (!daily.length && !downloads.length) return [...lines,"Belum ada aktivitas tercatat dalam periode ini."].join("\n");
    lines.push("", "*Unduhan terkonfirmasi*");
    for (const row of downloads) lines.push(platformName(String(row.platform)) + "  " + row.downloads + "×");
    if (!downloads.length) lines.push("Belum ada unduhan.");
    if (!group) lines.push("", ".wrapped off untuk jeda • .wrapped hapus untuk hapus dan berhenti");
    return lines.join("\n");
  }
}
