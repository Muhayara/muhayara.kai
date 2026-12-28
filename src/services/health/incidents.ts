import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { safeProvider, type CommandTrace, type Outcome, type Attempt, type Stage, outcomes, phases } from "./command-trace.js";

const day = 86400000;
export const retentionStart = (now: number) => now - 30 * day;
const batch = 128;
const MiB = 1024 * 1024;
const issues: Outcome[] = ["failed", "full", "partial", "unconfirmed"];
const codes = new Set(["unknown", "timeout", "queue_full", "unconfirmed", "rejected", "connection", "verification",
  "storage_full", "format", "size", "empty", "ok", "preflight", "backup_drive", "backup_local", "config", "incomplete"]);
export const safeCode = (code: string) => codes.has(code) || /^http_[45]\d\d$/.test(code) ? code : "unknown";
const safeName = (name: string) => /^[a-z][a-z0-9_]{0,31}$/.test(name) ? name : "unknown";
const percent = (n: number, total: number) => total ? (100 * n / total).toFixed(1) + "%" : "–";
const wib = (ms: number) => new Date(ms + 7 * 3600000).toISOString().slice(0, 19).replace("T", " ");
const issueId = (id: number) => "E" + id.toString(36).toUpperCase().padStart(3, "0");
type Group = {
  id: number; cmd: string; stage: Stage; provider: string; code: string; resolved: number;
  n: number; first: number; last: number; previous: number
};
type Detail = {
  attempts: Attempt[]; stages: Partial<Record<Stage, number>>; confirmed: number; expected: number;
  ms: number; rss: number; omitted: number
};
type Event = { at: number; build: string; outcome: Outcome; execution: string; detail: string };
export const guidance: Record<string, string> = {
  queue_full: "Cek waktu tunggu dan pekerjaan aktif di .health resources.",
  unconfirmed: "Periksa kiriman di chat sebelum mencoba lagi agar tidak ganda.",
  rejected: "Server menolak kiriman. Periksa ukuran dan jenis media.",
  timeout: "Bandingkan latensi provider dan jaringan. Timeout tidak membuktikan sumber mati.",
  verification: "Verifikasi diminta. Periksa ketersediaan publik sumber.",
  http_429: "Periksa cooldown dan .health quota sebelum mengulang.",
  empty: "Provider tanpa hasil yang dapat dipakai. Periksa format respons dan sumber.",
  backup_drive: "Periksa .health backup dan izin konfigurasi rclone akun layanan.",
  config: "Periksa konfigurasi fitur pada instans ini. Jangan kirim kunci melalui chat.",
  storage_full: "Periksa kapasitas volume data dan berkas sementara.",
  connection: "Periksa status koneksi dan jaringan pada saat kejadian.",
  preflight: "Cek dependensi di .health resources dan batas di .health quota.",
};

// Minute buckets keep successful traffic small. Only incidents have individual traces.
// This database has one writer per bot and never joins or exports the application DB.
export class IncidentJournal {
  private db?: DatabaseSync;
  private timer?: NodeJS.Timeout;
  private trimming = false;
  private groupCursor = 0;
  private sweeping = false;
  private writes = 0;
  private degraded = false;
  private nextOpen = 0;
  private readonly build: string;
  missed = 0;

  constructor(private readonly file: string, build: string, private readonly now = Date.now) {
    this.build = /^[a-f0-9]{7,64}$/.test(build) ? build.slice(0, 10) : build === "dev" ? build : "unknown";
    this.open();
  }

  private open() {
    if (this.db || this.now() < this.nextOpen) return this.db;
    let db: DatabaseSync | undefined;
    try {
      if (this.file !== ":memory:") mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      db = new DatabaseSync(this.file);
      db.exec(`PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
        PRAGMA busy_timeout=25; PRAGMA wal_autocheckpoint=64; PRAGMA journal_size_limit=1048576;
        PRAGMA max_page_count=6144;
        CREATE TABLE IF NOT EXISTS groups_ (
          id INTEGER PRIMARY KEY AUTOINCREMENT, cmd TEXT, stage TEXT, provider TEXT, code TEXT,
          resolved INTEGER DEFAULT 0, UNIQUE(cmd,stage,provider,code));
        CREATE TABLE IF NOT EXISTS events (
          at INTEGER, build TEXT, outcome TEXT, execution TEXT, detail TEXT, gid INTEGER);
        CREATE INDEX IF NOT EXISTS event_time ON events(at);
        CREATE INDEX IF NOT EXISTS event_group ON events(gid,at);
        CREATE TABLE IF NOT EXISTS counts (
          at INTEGER, cmd TEXT, build TEXT, outcome TEXT, n INTEGER,
          PRIMARY KEY(at,cmd,build,outcome)) WITHOUT ROWID;`);
      this.db = db;
      this.schedule(25);
    } catch {
      db?.close();
      this.nextOpen = this.now() + 60000;
    }
    return this.db;
  }

  close() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.db?.close();
    this.db = undefined;
  }

  health() {
    return "Jurnal insiden " + (!this.db ? "tidak tersedia" : this.degraded ? "gagal menulis" : "aktif") + " • catatan terlewat sejak mulai " + this.missed;
  }

  private schedule(delay: number) {
    this.sweeping = delay < 60_000;
    this.timer = setTimeout(() => {
      const db = this.db;
      if (!db) return;
      let more = false;
      try { more = this.sweep(db); }
      catch { this.degraded = true; }
      this.schedule(more ? 25 : 60_000);
    }, delay);
    this.timer.unref();
  }

  private checkWal(db: DatabaseSync) {
    if (this.file === ":memory:") return;
    const busy = () => (statSync(this.file + "-wal", { throwIfNoEntry: false })?.size ?? 0) >= 5 * MiB;
    if (!busy()) return;
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    if (busy()) throw new Error("wal busy");
  }

  // At high write rates timers may not run between bursts. Reuse pages before
  // the hard 24 MiB ceiling, with at most one bounded eviction per call.
  private trim(db: DatabaseSync) {
    const used = Number(db.prepare("SELECT (page_count-freelist_count)*page_size bytes FROM pragma_page_count,pragma_freelist_count,pragma_page_size").get()!.bytes);
    this.trimming = used >= (this.trimming ? 20 : 22) * MiB;
    if (!this.trimming) return false;
    const { a, b } = db.prepare("SELECT min(at) a,(SELECT min(at) FROM counts) b FROM events").get()!;
    if (a == null && b == null) return false;
    if (b == null || (a != null && Number(a) < Number(b) + 60000)) {
      db.prepare("DELETE FROM events WHERE rowid IN (SELECT rowid FROM events ORDER BY at LIMIT ?)").run(batch);
    } else {
      // Keep the minute containing the oldest retained trace, even for sparse counters.
      db.prepare(`DELETE FROM counts WHERE (at,cmd,build,outcome) IN
        (SELECT at,cmd,build,outcome FROM counts WHERE at<=? ORDER BY at LIMIT ?)`)
        .run(a == null ? Number.MAX_SAFE_INTEGER : Number(a) - 60000, batch * 4);
    }
    return true;
  }

  private sweep(db: DatabaseSync) {
    this.checkWal(db);
    const cutoff = retentionStart(this.now());
    const events = db.prepare("DELETE FROM events WHERE rowid IN (SELECT rowid FROM events WHERE at < ? LIMIT ?)")
      .run(cutoff, batch).changes;
    const counts = db.prepare(`DELETE FROM counts WHERE (at,cmd,build,outcome) IN
      (SELECT at,cmd,build,outcome FROM counts WHERE at < ? LIMIT ?)`)
      .run(Math.floor(cutoff / 60000) * 60000, batch * 4).changes;
    // Bound rows examined as well as rows deleted when most groups are live.
    const last = db.prepare("SELECT max(id) last FROM (SELECT id FROM groups_ WHERE id>? ORDER BY id LIMIT ?)")
      .get(this.groupCursor, batch)!.last;
    if (last != null) {
      db.prepare("DELETE FROM groups_ WHERE id>? AND id<=? AND NOT EXISTS (SELECT 1 FROM events WHERE gid=groups_.id)")
        .run(this.groupCursor, last);
    }
    this.groupCursor = Number(last ?? 0);
    // Avoid a second eviction in a turn that already deleted expired data.
    return events > 0 || counts > 0 || last != null || this.trim(db);
  }

  record(trace: CommandTrace) {
    const db = this.open();
    if (!db) { this.missed++; return; }
    try {
      const now = this.now();
      const { outcome, stage, provider, code } = trace.result();
      const cmd = safeName(trace.command);
      this.checkWal(db);
      if (++this.writes >= batch / 2) {
        this.writes = 0;
        if (this.trim(db) && !this.sweeping) {
          clearTimeout(this.timer);
          this.schedule(25);
        }
      }
      db.exec("BEGIN IMMEDIATE");
      db.prepare(`INSERT INTO counts VALUES(?,?,?,?,1)
        ON CONFLICT(at,cmd,build,outcome) DO UPDATE SET n=n+1`)
        .run(Math.floor(now / 60000) * 60000, cmd, this.build, outcome);
      if (issues.includes(outcome)) {
        // Do not let a new occurrence revive an expired ID before the next sweep.
        const identity = [cmd, stage, provider, safeCode(code)];
        db.prepare(`DELETE FROM groups_ WHERE cmd=? AND stage=? AND provider=? AND code=?
          AND NOT EXISTS (SELECT 1 FROM events WHERE gid=groups_.id AND at>=?)`)
          .run(...identity, retentionStart(now));
        const group = db.prepare(`INSERT INTO groups_(cmd,stage,provider,code) VALUES(?,?,?,?)
          ON CONFLICT(cmd,stage,provider,code) DO UPDATE SET resolved=0 RETURNING id`)
          .get(...identity)!;
        const detail: Detail = {
          stages: trace.stages, attempts: trace.attempts.map(a => ({ ...a, provider: safeProvider(a.provider), code: safeCode(a.code) })),
          confirmed: trace.confirmed, expected: trace.expected, omitted: trace.omitted,
          ms: Math.round(performance.now() - trace.started), rss: Math.round(process.memoryUsage.rss() / MiB),
        };
        db.prepare("INSERT INTO events VALUES(?,?,?,?,?,?)").run(now, this.build, outcome, trace.id, JSON.stringify(detail), group.id!);
      }
      db.exec("COMMIT");
      this.degraded = false;
    } catch {
      this.missed++;
      this.degraded = true;
      try { db.exec("ROLLBACK"); } catch { /* SQLite may already have rolled back */ }
    }
  }

  private read() {
    const db = this.open();
    if (!db) throw new Error("Jurnal tidak tersedia");
    return db;
  }

  private groups(since: number, cmd: string | null, limit: number) {
    return this.read().prepare(`SELECT g.*,count(*) n,min(e.at) first,max(e.at) last,
      EXISTS(SELECT 1 FROM events old WHERE old.gid=g.id AND old.at>=? AND old.at<?) previous
      FROM events e JOIN groups_ g ON e.gid=g.id WHERE e.at>=? AND (? IS NULL OR g.cmd=?)
      GROUP BY g.id ORDER BY resolved ASC,n DESC,last DESC LIMIT ?`)
      .all(retentionStart(this.now()), since, since, cmd, cmd, limit) as unknown as Group[];
  }

  report(week: boolean, cmd: string | null = null) {
    const db = this.read();
    const span = week ? 7 * day : day;
    const until = (Math.floor(this.now() / 60000) + 1) * 60000;
    const since = until - span;
    const totals = (from: number, to: number) => {
      const rows = db.prepare(`SELECT outcome,sum(n) n FROM counts WHERE at>=? AND at<? AND (? IS NULL OR cmd=?)
        GROUP BY outcome`).all(from, to, cmd, cmd) as { outcome: Outcome; n: number }[];
      return { rows, total: rows.reduce((s, r) => s + r.n, 0), bad: rows.reduce((s, r) => s + (issues.includes(r.outcome) ? r.n : 0), 0) };
    };
    const now = totals(since, until);
    const prev = totals(since - span, since);
    const lines = [
      "*Insiden " + (cmd ? "." + cmd + " • " : "") + (week ? "7 hari" : "24 jam") + " WIB*",
      now.total + " permintaan • " + now.bad + " insiden (" + percent(now.bad, now.total) + ")",
      ...now.rows.map(r => outcomes[r.outcome] + " " + r.n),
      "Periode sebelumnya • " + (prev.total ? prev.bad + "/" + prev.total + " (" + percent(prev.bad, prev.total) + ")" : "belum ada data"),
    ];
    for (const g of this.groups(since, cmd, 10)) {
      lines.push(`${issueId(g.id)} .${g.cmd} • ${g.n}× (${percent(g.n, now.total)}) • ${g.resolved ? "selesai" : (g.previous || g.n > 1) ? "berulang" : "baru"}`,
        `${phases[g.stage]} / ${g.provider} / ${g.code} • ${wib(g.first)} – ${wib(g.last)}`);
    }
    if (this.missed) lines.push(this.health());
    lines.push("Maks. 10 kelompok. Detail dengan .errors <ID> • .errors export 7d");
    return lines.join("\n");
  }

  detail(id: number, resolve = false) {
    const db = this.read();
    const cutoff = retentionStart(this.now());
    const g = db.prepare("SELECT * FROM groups_ WHERE id=? AND EXISTS(SELECT 1 FROM events WHERE gid=? AND at>=?)")
      .get(id, id, cutoff) as unknown as Group | undefined;
    if (!g) return "ID insiden tidak ditemukan atau sudah kedaluwarsa.";
    if (resolve) {
      db.prepare("UPDATE groups_ SET resolved=1 WHERE id=?").run(id);
      return issueId(id) + " ditandai selesai. Kejadian baru akan membukanya kembali.";
    }
    const events = db.prepare("SELECT * FROM events WHERE gid=? AND at>=? ORDER BY at DESC,rowid DESC LIMIT 3").all(id, cutoff) as unknown as Event[];
    const builds = db.prepare(`SELECT recent.build, recent.total,
      (SELECT count(*) FROM events e WHERE e.gid=? AND e.build=recent.build AND e.at>=?) n
      FROM (SELECT build,sum(n) total FROM counts WHERE cmd=? AND at>=? GROUP BY build ORDER BY max(at) DESC LIMIT 2) recent`)
      .all(id, cutoff, g.cmd, Math.floor(cutoff / 60000) * 60000);
    const range = db.prepare("SELECT min(at) first,max(at) last,count(*) n FROM events WHERE gid=? AND at>=?").get(id, cutoff)!;
    const lines = [
      `*${issueId(id)} .${g.cmd}* • ${g.resolved ? "selesai" : "terbuka"} • ${range.n}×`,
      `${wib(Number(range.first))} – ${wib(Number(range.last))} WIB`,
      `Fakta • ${phases[g.stage]} / ${g.provider} / ${g.code}`,
      "Insiden / permintaan per versi • " + builds.map(b => b.build + " (" + b.n + "/" + b.total + ")").join(" ← ") + (builds.length < 2 ? " • belum ada pembanding" : ""),
    ];
    for (const [i, e] of events.entries()) {
      const data = JSON.parse(e.detail) as Detail;
      lines.push(`${wib(e.at)} • ${outcomes[e.outcome]} • ${e.execution.slice(0, 8)} • ${data.ms} ms • RSS ${data.rss} MiB`);
      if (!i) {
        if (data.expected) lines.push(`Bagian terkonfirmasi ${data.confirmed}/${data.expected}`);
        lines.push(...Object.entries(data.stages).map(([k, v]) => phases[k as Stage] + " " + Math.round(v) + " ms"));
        if (data.omitted) lines.push(data.omitted + " percobaan awal diringkas.");
        lines.push(...data.attempts.map(a => `${a.provider} • ${a.code} • ${a.ms} ms${a.fallback ? " (cadangan)" : ""}`));
      }
    }
    lines.push(g.code === "unknown" ? "Keyakinan rendah • penyebab belum diketahui."
      : "Kode teramati. Akar masalah belum dipastikan. Durasi tahap bisa tumpang tindih.",
      "Pemeriksaan • " + (guidance[g.code] ?? "Bandingkan .health perf " + g.cmd + " dan .health provider. Bukti belum cukup untuk menyimpulkan penyebab."));
    return lines.join("\n");
  }

  exportWeek() {
    const rows = this.groups((Math.floor(this.now() / 60000) + 1) * 60000 - 7 * day, null, 5000);
    const lines = ["ID,Command,Tahap,Provider,Kode,Jumlah,Pertama_WIB,Terakhir_WIB,Status"];
    for (const g of rows) lines.push([issueId(g.id), g.cmd, g.stage, g.provider === "-" ? "unknown" : g.provider, g.code, g.n,
    wib(g.first), wib(g.last), g.resolved ? "selesai" : "terbuka"].join(","));
    return lines.join("\r\n") + "\r\n";
  }
}
