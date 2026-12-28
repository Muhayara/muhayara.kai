import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { freemem, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Category } from "../../core/types.js";
import type { Outcome } from "./command-trace.js";

export const minute = 60_000;
export const hour = 60 * minute;
// Persistent v1 layout. Each category holds total, incidents, then counts by upper bound in ms.
export const groups = ["general","media","downloader","ai","group","owner","tools"] as const;
export const bounds = [0,1,2,3,5,8,12,16,25,40,60,80,100,150,200,300,500,750,1000,1500,
  2000,3000,5000,7500,10000,15000,20000,30000,45000,60000,90000,120000,180000,300000,600000,Infinity];
export const width = bounds.length + 2;
const length = width * groups.length;
export function counters(blob?: unknown) {
  if (blob === undefined || (blob instanceof Uint8Array && !blob.length)) return new Uint32Array(length);
  if (!(blob instanceof Uint8Array) || blob.byteLength !== length * 4) throw Error("Invalid histogram");
  return blob.byteOffset % 4 === 0 ? new Uint32Array(blob.buffer,blob.byteOffset,length)
    : new Uint32Array(Uint8Array.from(blob).buffer);
}

function memory() {
  let swap: number | null = null;
  try {
    const mem = readFileSync("/proc/meminfo","utf8");
    const used = Number(/^SwapTotal:\s+(\d+)/m.exec(mem)?.[1]) - Number(/^SwapFree:\s+(\d+)/m.exec(mem)?.[1]);
    if (used >= 0) swap = used * 1024;
  } catch { /* Swap is optional. */ }
  return { rss: process.memoryUsage.rss(), ram: totalmem()-freemem(), swap };
}
export type Measurement = ReturnType<typeof memory> & { cpu: number | null };

export class PerformanceHistory {
  private db?: DatabaseSync;
  private last = -1;
  private connected?: boolean;
  private wasOnline = false;
  private usage = process.cpuUsage();
  private tick = performance.now();
  private batches = new Map<number, Uint32Array>();
  missed = 0;

  private readonly file: string;
  constructor(root: string, private build: string) {
    this.file = join(root,"diagnostics","performance.db");
  }

  private open() {
    if (this.db) return this.db;
    const file = this.file, dir = dirname(file);
    mkdirSync(dir,{recursive:true,mode:0o700});
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (!lstatSync(dir).isDirectory() || (stat && (!stat.isFile() || stat.size > 8*1024*1024))) throw Error();
    const db = new DatabaseSync(file);
    try {
      // Keep readers off the heartbeat write lock. Leave room for WAL, SHM and a bounded prune.
      db.exec(`PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=15; PRAGMA page_size=4096;
        PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA max_page_count=1900;
        PRAGMA wal_autocheckpoint=64; PRAGMA journal_size_limit=1048576; PRAGMA cache_size=-512;
        CREATE TABLE IF NOT EXISTS metrics_v1(
          step INTEGER, at INTEGER, n INTEGER, cpu REAL, cpuMax REAL, cpuN INTEGER,
          rss INTEGER, rssMax INTEGER, ram INTEGER, ramMax INTEGER, swap INTEGER, swapMax INTEGER, swapN INTEGER,
          counts BLOB, PRIMARY KEY(step,at));
        CREATE TABLE IF NOT EXISTS lifecycle(at INTEGER, state TEXT, build TEXT);`);
      return this.db = db;
    } catch (error) { db.close(); throw error; }
  }

  record(category: Category, outcome: Outcome, duration?: number, now = Date.now()) {
    const at = Math.floor(now/minute)*minute;
    let batch = this.batches.get(at);
    if (!batch) {
      if (this.batches.size >= 4) { this.missed++; return; }
      this.batches.set(at,batch=counters());
    }
    const i = groups.indexOf(category)*width;
    batch[i]!++;
    if (["failed","partial","unconfirmed","full"].includes(outcome)) batch[i+1]!++;
    if (duration !== undefined && duration >= 0) batch[i+2+bounds.findIndex(b => duration <= b)]!++;
  }

  private measure(): Measurement {
    const tick = performance.now(), usage = process.cpuUsage();
    const elapsed = tick - this.tick;
    const cpu = elapsed < 1000 ? null : (usage.user + usage.system - this.usage.user - this.usage.system)/(elapsed*10);
    this.tick = tick;
    this.usage = usage;
    return { cpu, ...memory() };
  }

  // Heartbeat and connection events share this path. Never write per command.
  sample(connected: boolean, now = Date.now(), measurement?: Measurement) {
    const at = Math.floor(now/minute)*minute;
    const changed = connected !== this.connected;
    if (at === this.last && !changed && !this.batches.size) return;
    try {
      const db = this.open();
      const largeWal = () => (lstatSync(this.file+"-wal",{throwIfNoEntry:false})?.size ?? 0) >= 4*1024*1024;
      if (largeWal()) {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        if (largeWal()) throw Error("History busy");
      }
      db.exec("BEGIN IMMEDIATE");
      if (changed) {
        const event = db.prepare("INSERT INTO lifecycle VALUES (?,?,?)");
        if (this.connected === undefined) event.run(now,"start",this.build);
        if (connected) event.run(now,this.wasOnline ? "recovered" : "online",this.build);
        else if (this.connected === true) event.run(now,"offline",this.build);
        db.exec("DELETE FROM lifecycle WHERE rowid <= (SELECT max(rowid)-48 FROM lifecycle)");
      }
      if (at !== this.last) {
        const prune = db.prepare("DELETE FROM metrics_v1 WHERE rowid IN (SELECT rowid FROM metrics_v1 WHERE step=? AND at<? LIMIT 90)");
        prune.run(minute,at-24*hour+minute);
        prune.run(hour,Math.floor(at/hour)*hour-719*hour);
      }
      const write = db.prepare(`INSERT INTO metrics_v1 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(step,at) DO UPDATE SET n=n+excluded.n,
        cpu=cpu+excluded.cpu,cpuMax=max(cpuMax,excluded.cpuMax),cpuN=cpuN+excluded.cpuN,
        rss=rss+excluded.rss,rssMax=max(rssMax,excluded.rssMax),
        ram=ram+excluded.ram,ramMax=max(ramMax,excluded.ramMax),
        swap=swap+excluded.swap,swapMax=max(swapMax,excluded.swapMax),swapN=swapN+excluded.swapN,
        counts=excluded.counts`);
      const read = db.prepare("SELECT n,counts FROM metrics_v1 WHERE step=? AND at=?");
      const times = new Set([...this.batches.keys(),at]);
      for (const time of times) {
        const row = read.get(minute,time);
        const point = time === at && !row?.n ? measurement ?? this.measure() : null;
        const batch = this.batches.get(time);
        if (!batch && !point) continue;
        for (const step of [minute,hour]) {
          const start = Math.floor(time/step)*step;
          const old = step === minute ? row : read.get(step,start);
          let bytes = old?.counts as Uint8Array | undefined;
          if (batch) {
            const combined = counters(bytes);
            for (let i=0;i<length;i++) combined[i]! += batch[i]!;
            bytes = new Uint8Array(combined.buffer);
          }
          const {cpu=0,rss=0,ram=0,swap=0} = point ?? {};
          write.run(step,start,Number(!!point),cpu??0,cpu??0,Number(point?.cpu!=null),
            rss,rss,ram,ram,swap??0,swap??0,Number(point?.swap!=null),bytes ?? new Uint8Array());
        }
      }
      db.exec("COMMIT");
      this.last = at;
      this.connected = connected;
      this.wasOnline ||= connected;
    } catch {
      this.missed++;
      try { this.db?.exec("ROLLBACK"); } catch { /* May have rolled back automatically. */ }
      this.closeDb();
    } finally { this.batches.clear(); }
  }

  private closeDb() {
    try { this.db?.close(); } catch { /* best effort */ }
    this.db = undefined;
  }
  close() {
    if (this.batches.size) this.sample(this.connected ?? false);
    this.closeDb();
  }
}
