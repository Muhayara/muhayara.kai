import type { DatabaseSync } from "node:sqlite";
import * as z from "zod/mini";
import { bounds, counters, groups, hour, minute, width } from "../services/health/history.js";
import { build, type Category } from "./status.js";

const event = z.object({
  at: z.int().check(z.positive()), build,
  state: z.enum(["start","online","offline","recovered"]),
});

export function lifecycle(db: DatabaseSync, now: number) {
  return db.prepare("SELECT at,build,state FROM lifecycle WHERE at<=? ORDER BY rowid DESC LIMIT 48")
    .all(now).map(r => event.parse(r));
}

function point(at: number) {
  return { at, n:0, cpu:0, cpuMax:0, cpuN:0, ram:0, ramMax:0, rss:0, rssMax:0,
    swap:0, swapMax:0, swapN:0, bins:new Float64Array(width) };
}
export function trends(db: DatabaseSync, days: number, category: Category, now: number) {
  const resolution = days===1 ? minute : hour;
  const step = days===1 ? 15*minute : days===7 ? hour : 6*hour;
  const start = Math.floor(now/resolution)*resolution + resolution - days*24*hour;
  const points = Array.from({length:days*24*hour/step},(_,i)=>point(start+i*step));
  const sql = "SELECT * FROM metrics_v1 WHERE step=? AND at BETWEEN ? AND ? ORDER BY at LIMIT 1440";
  for (const row of db.prepare(sql).iterate(resolution,start,now)) {
    const p = points[Math.floor((Number(row.at)-start)/step)]!;
    for (const key of ["n","cpu","cpuMax","cpuN","rss","rssMax","ram","ramMax","swap","swapMax","swapN"] as const) {
      const x = row[key];
      if (typeof x !== "number" || x<0 || !Number.isFinite(x)) throw Error();
      p[key] = key.endsWith("Max") ? Math.max(p[key],x) : p[key]+x;
    }
    if (row.counts instanceof Uint8Array && !row.counts.length) continue;
    const counts = counters(row.counts);
    for (let i=0;i<groups.length;i++) {
      if (category!=="all" && groups[i]!==category) continue;
      for (let j=0;j<width;j++) p.bins[j]! += counts[i*width+j]!;
    }
  }
  return { days, step, points:points.map(p => {
    const total = p.bins[0]!, failed = p.bins[1]!;
    const timed = p.bins.reduce((sum,n,i)=>i>=2 ? sum+n : sum,0);
    let target = Math.ceil(timed*.95);
    const index = timed ? bounds.findIndex((_,i)=>(target-=p.bins[i+2]!)<=0) : -1;
    const latency = bounds[index];
    return {
      at:p.at, n:p.n, expected:Math.min(step/minute,Math.floor((now-p.at)/minute)+1),
      cpu:p.cpuN ? p.cpu/p.cpuN : null, cpuMax:p.cpuN ? p.cpuMax : null,
      rss:p.n ? p.rss/p.n : null, rssMax:p.n ? p.rssMax : null,
      ram:p.n ? p.ram/p.n : null, ramMax:p.n ? p.ramMax : null,
      swap:p.swapN ? p.swap/p.swapN : null, swapMax:p.swapN ? p.swapMax : null,
      total:p.n || total ? total : null, failed, ratio:total ? failed*100/total : null,
      timed, p95:latency===Infinity ? bounds.at(-2) : latency ?? null, overflow:latency===Infinity,
    };
  }) };
}
