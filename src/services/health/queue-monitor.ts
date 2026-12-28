import type { GuardSnapshot } from "./resource-guard.js";
import { renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod/mini";
import { progressStages, type CommandJobs } from "../command-jobs.js";
import type { QueueSnapshot } from "./health-service.js";

// The only data shared with the web process. Parse on both sides to strip
// additional fields and reject unknown labels, incomplete or duplicate rows.
const lanes = ["Text","Media","Downloader","Metadata YouTube","Groq Whisper","CloudConvert",
  "Analisis AI","Sticker (ringan)","Komputasi bersama","AI"] as const;
const count = z.int().check(z.minimum(0),z.maximum(1_000_000));
const fields = { running:count, queued:count, oldestMs:z.int().check(z.minimum(0)) };
const stamp = z.int().check(z.positive());
export const queueSample = z.object({
  at:stamp, epoch:stamp,
  guard:z.optional(z.object({
    level:z.enum(["Normal","Sedang","Tinggi","Kritis"]),
    reason:z.enum(["RAM host","RAM layanan","CPU","Event loop","Pemulihan","Stabil"]),
    slots:count,running:count,limited:count,changes:count,
  })),
  lanes:z.array(z.object({ name:z.enum(lanes), ...fields })).check(z.length(lanes.length)),
  jobs:z.array(z.object({
    category:z.enum(["general","media","downloader","ai","group","owner","tools"]),
    stage:z.enum(progressStages), ...fields,
  })).check(z.maxLength(49)),
}).check(z.refine(s=>s.at>=s.epoch && new Set(s.lanes.map(l=>l.name)).size===lanes.length &&
  new Set(s.jobs.map(j=>j.category+"/"+j.stage)).size===s.jobs.length &&
  [...s.lanes,...s.jobs].every(r=>r.queued>0 || !r.oldestMs)));
export const hasActivity = (s:z.infer<typeof queueSample>) =>
  !!s.guard?.running || s.jobs.length>0 || s.lanes.some(l=>l.running>0 || l.queued>0);

export class QueueMonitor {
  private file: string;
  private timer?: NodeJS.Timeout;
  private idleAt?: number;
  private previousGuard?: string;

  constructor(root:string, private epoch:number, private jobs:CommandJobs,
    private queues:()=>readonly QueueSnapshot[], private guard?:()=>GuardSnapshot) {
    this.file = join(root,"wa-queues.json");
  }

  publish(now=Date.now()) {
    const temp = this.file+"."+process.pid+".tmp";
    try {
      const sample = queueSample.parse({epoch:this.epoch,at:now,lanes:this.queues(),jobs:this.jobs.snapshot(),guard:this.guard?.()});
      const idle = !hasActivity(sample);
      const state = JSON.stringify(sample.guard);
      if (idle && state === this.previousGuard && this.idleAt && now>=this.idleAt && now-this.idleAt<30_000) return;
      writeFileSync(temp,JSON.stringify(sample),{mode:0o600,flag:"wx"});
      renameSync(temp,this.file);
      this.previousGuard = state;
      this.idleAt = idle ? now : undefined;
    } catch {
      // Monitoring must not interfere with admission, delivery or heartbeat.
      try { unlinkSync(temp); } catch { /* unavailable */ }
    }
  }

  start() {
    if (this.timer) return;
    this.publish();
    this.timer = setInterval(()=>this.publish(),5000);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    try { unlinkSync(this.file); } catch { /* expires independently */ }
  }
}
