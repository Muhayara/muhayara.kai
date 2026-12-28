import { mkdtempSync, rmSync, statSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { CommandJobs, JobCancelledError } from "../src/services/command-jobs.js";
import { commandChat, MediaJobQueue } from "../src/services/media-job-queue.js";
import { QueueMonitor } from "../src/services/health/queue-monitor.js";
import { readQueues } from "../src/dashboard/status.js";
import { ChatQueue } from "../src/services/chat-queue.js";

const base = 1800000000000;
const temp = () => mkdtempSync(join(tmpdir(),"bot2-queues-"));
const beat = (dir:string,epoch=base,at=base)=>writeFileSync(join(dir,"wa-health.json"),
  JSON.stringify({updatedAtMs:at,monitoring:{queueEpoch:epoch},secret:"private"}));
const lanes = () => ["Text","Media","Downloader","Metadata YouTube","Groq Whisper","CloudConvert",
  "Analisis AI","Sticker (ringan)","Komputasi bersama","AI"].map(name=>({name,queued:0,running:0,oldestMs:0}));

it("counts unique requests across three groups, nested tickets and confirmation, then removes cancelled and failed jobs",async()=>{
  const root = temp(), jobs = new CommandJobs();
  const compute = new MediaJobQueue(1), work = new MediaJobQueue(2);
  const monitor = new QueueMonitor(root,base,jobs,()=>lanes().map(l=>l.name==="Komputasi bersama"
    ? {...l,running:compute.pending,queued:compute.size,oldestMs:compute.oldestMs} : l));
  let tick=0;
  const clock=vi.spyOn(performance,"now").mockImplementation(()=>tick);
  function barrier() {
    let resolve!:()=>void, reject!:(error:Error)=>void;
    const promise=new Promise<void>((ok,fail)=>{resolve=ok;reject=fail;});
    return {promise,resolve,reject};
  }
  const hold=barrier(), ack=barrier();
  const run=(chat:string)=>commandChat.run(chat,()=>jobs.run(chat,"secret",async()=>{
    CommandJobs.progress("unduh");
    await work.add(async()=>{
      CommandJobs.progress("validasi format");
      await compute.add(async()=>hold.promise);
    });
    CommandJobs.progress("konfirmasi");
    await ack.promise;
  },"downloader"));
  const tasks:Promise<void>[]=[];
  try {
    beat(root);
    tasks.push(run("private1@g.us"),run("private2@g.us"));
    tick+=900;
    tasks.push(run("private3@g.us"));
    tick+=200;
    monitor.publish(base+1100);
    const sample=readQueues(root,base+1200);
    expect(sample).toMatchObject({status:"fresh",jobs:[
      {stage:"validasi format",running:1,queued:1,oldestMs:1100},
      {stage:"unduh",running:0,queued:1,oldestMs:200},
    ]});
    expect(JSON.stringify(sample)).not.toMatch(/private|secret|@g.us/);
    expect(readQueues(root,base+16100)).toEqual({status:"stale",at:base+1100,now:base+16100});
    const id=jobs.list("private3@g.us")[0]!.id;
    expect(jobs.cancel("private3@g.us",id)).toBe("cancelled");
    await expect(tasks[2]).rejects.toBeInstanceOf(JobCancelledError);
    expect(jobs.snapshot()).toHaveLength(1);
    hold.resolve();
    await vi.waitFor(()=>expect(jobs.snapshot()).toMatchObject([{running:2,queued:0,stage:"konfirmasi"}]));
    ack.reject(Error("private"));
    await Promise.allSettled(tasks);
    expect(jobs.snapshot()).toEqual([]);
    monitor.publish(base+20000);
    expect(readQueues(root,base+20000)).toMatchObject({status:"fresh",jobs:[]});
  } finally {
    hold.resolve(); ack.resolve(); await Promise.allSettled(tasks);
    clock.mockRestore(); monitor.stop(); rmSync(root,{recursive:true,force:true});
  }
});

it("isolates roots, refuses old epochs, late heartbeat, future data, symlinks, invalid rows and recovers",()=>{
  const root=temp(),other=temp(),file=join(root,"wa-queues.json");
  const monitor=new QueueMonitor(root,base,new CommandJobs(),lanes);
  try {
    monitor.publish(base);
    expect(readQueues(root,base).status).toBe("missing");
    beat(root); beat(other);
    expect(readQueues(other,base).status).toBe("missing");
    expect(readQueues(root,base).status).toBe("fresh");
    expect(statSync(file).mode&0o777).toBe(0o600);
    const record=JSON.parse(readFileSync(file,"utf8"));
    monitor.publish(base+10000);
    expect(readQueues(root,base+10000)).toMatchObject({at:base});
    expect(readQueues(root,base+45000).status).toBe("stale");
    monitor.publish(base+181000);
    expect(readQueues(root,base+181000).status).toBe("stale");
    beat(root,base+181000,base+181000);
    expect(readQueues(root,base+181000).status).toBe("missing");
    beat(root);
    const put=(v:unknown)=>writeFileSync(file,JSON.stringify(v));
    put({...record,at:base+1});
    expect(readQueues(root,base).status).toBe("missing");
    put({...record,lanes:record.lanes.slice(1)});
    expect(readQueues(root,base).status).toBe("missing");
    put({...record,jobs:[{category:"ai",stage:"private",queued:1,running:0,oldestMs:5}]});
    expect(readQueues(root,base).status).toBe("missing");
    put({...record,lanes:record.lanes.map((r:object)=>({...r,url:"private"}))});
    expect(JSON.stringify(readQueues(root,base))).not.toContain("private");
    rmSync(file);
    symlinkSync(join(other,"wa-health.json"),file);
    expect(readQueues(root,base).status).toBe("missing");
    monitor.publish(base+1000);
    expect(readQueues(root,base+1000).status).toBe("fresh");
    monitor.stop();
    expect(readQueues(root,base+1000).status).toBe("missing");
  } finally { rmSync(root,{recursive:true,force:true}); rmSync(other,{recursive:true,force:true}); }
});

it("samples every five seconds, tolerates a failed source and stops without another write",()=>{
  const root=temp();
  const source=vi.fn(lanes).mockImplementationOnce(()=>{throw Error("private")});
  const monitor=new QueueMonitor(root,base,new CommandJobs(),source);
  vi.useFakeTimers({now:base});
  try {
    beat(root);
    monitor.start(); monitor.start();
    expect(readQueues(root).status).toBe("missing");
    vi.advanceTimersByTime(5000);
    expect(readQueues(root).status).toBe("fresh");
    monitor.stop();
    vi.advanceTimersByTime(5000);
    expect(source).toHaveBeenCalledTimes(2);
    expect(readQueues(root).status).toBe("missing");
  } finally { monitor.stop(); vi.useRealTimers(); rmSync(root,{recursive:true,force:true}); }
});

it("reports sender wait age across priority levels and clears idle and removed queues",async()=>{
  const queue=new ChatQueue({concurrency:1});
  const clock=vi.spyOn(performance,"now");
  try {
    queue.pause(); clock.mockReturnValue(30);
    const a=queue.add(async()=>1,{chatId:"a"});
    clock.mockReturnValue(180);
    const b=queue.add(async()=>2,{chatId:"b",priority:1});
    clock.mockReturnValue(350);
    expect(queue.oldestMs).toBe(320);
    queue.start();
    await Promise.all([a,b]);
    expect(queue.oldestMs).toBe(0);
    queue.pause();
    void queue.add(async()=>3,{chatId:"a"});
    queue.clear();
    expect(queue.oldestMs).toBe(0);
  } finally { clock.mockRestore(); }
});

it("publishes guard changes while idle, sanitizes fields and hides stale state", () => {
  const root=temp();
  const state={level:"Sedang", reason:"CPU", slots:3, running:0, limited:0, changes:1, raw:"secret"} as const;
  let limited=0;
  const monitor=new QueueMonitor(root,base,new CommandJobs(),lanes,()=>({...state,limited}));
  try {
    beat(root);
    monitor.publish(base);
    limited++;
    monitor.publish(base+5000);
    const sample=readQueues(root,base+5001);
    expect(sample).toMatchObject({status:"fresh",guard:{level:"Sedang",slots:3,limited:1}});
    expect(JSON.stringify(sample)).not.toContain("secret");
    expect(readQueues(root,base+50000)).not.toHaveProperty("guard");
  } finally { monitor.stop(); rmSync(root,{recursive:true,force:true}); }
});
