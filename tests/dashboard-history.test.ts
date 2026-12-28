import { it,expect } from "vitest";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PerformanceHistory, minute, hour, groups } from "../src/services/health/history.js";
import { snapshot } from "../src/dashboard/data.js";

const now = Date.UTC(2026,11,28,12,59);
const point = {cpu:15,rss:100,ram:600,swap:0};
const temp = () => mkdtempSync(join(tmpdir(),"bot2-history-"));

it("keeps peaks, empty intervals and weighted latency across restart, outages and categories",()=>{
  const root = temp();
  let log = new PerformanceHistory(root,"dev");
  try {
    expect(snapshot(root,false,1,"all",now).history).toBeNull();
    const start = now-4*hour;
    for (let i=0;i<100;i++) log.record("tools","ok",7,start);
    log.record("ai","failed",4500,start);
    log.sample(true,start,{...point,rss:950});
    log.sample(false,start+minute,point);
    log.sample(true,start+2*minute,point);
    log.close();
    log = new PerformanceHistory(root,"dev");
    log.record("tools","full",8900,now);
    log.sample(true,now,point);
    log.sample(true,now+500,point);
    const read = (days:number)=>snapshot(root,false,1,"tools",now+500,days);
    expect(read(1).service.releases).toBeUndefined();
    expect(read(1).history?.events?.map(r=>r.state)).toEqual(["online","start","recovered","offline","online","start"]);
    const week = read(7).history!.trend!.points;
    expect(week.at(-5)).toMatchObject({n:1,rssMax:950,total:100,ratio:0});
    expect(week.at(-4)).toMatchObject({n:2,rssMax:100,total:0});
    expect(week.at(-2)).toMatchObject({n:0,rss:null,total:null,p95:null,ratio:null});
    expect(week.at(-1)).toMatchObject({n:1,total:1,p95:10000,ratio:100});
    expect(read(30).history?.trend?.points.at(-1)).toMatchObject({rssMax:950,n:4,timed:101,p95:8,total:101,failed:1});
    expect(snapshot(root,false,1,"all",now,30).history?.trend?.points.at(-1)?.total).toBe(102);
    expect(read(1).history?.trend?.points.at(-1)).toMatchObject({rss:100,cpu:15,total:1});
    const file = join(root,"diagnostics","deployments.json");
    const releases = [{at:now,from:"0123456789",to:"abcde12345",result:"failed",step:"restart",rollback:"restored",raw:"privateString"}];
    writeFileSync(file,JSON.stringify(releases));
    writeFileSync(join(root,"wa-health.json"),JSON.stringify({connected:true,updatedAtMs:now,
      monitoring:{profile:"web",uptime:9,rss:91,providers:[],categories:{},build:"0123456789"}}));
    expect(read(1).service).toMatchObject({build:"0123456789",releases:[{step:"restart",result:"failed",rollback:"restored"}]});
    expect(JSON.stringify(read(1))).not.toContain("privateString");
    expect(snapshot(root,false,1,"all",now+4*minute).service.build).toBeNull();
    writeFileSync(file,JSON.stringify([{...releases[0],to:"privateString"}]));
    expect(read(1).service.releases).toBeUndefined();
  } finally { log.close(); rmSync(root,{recursive:true,force:true}); }
});

it("isolates recording failures and retries at the next heartbeat",()=>{
  const root = temp(), file = join(root,"diagnostics");
  const log = new PerformanceHistory(root,"dev");
  try {
    writeFileSync(file,"blocked");
    log.record("general","ok",4,now);
    log.sample(true,now,point);
    expect(log.missed).toBe(1);
    rmSync(file);
    log.sample(true,now+minute,point);
    expect(snapshot(root,false,1,"all",now+minute).history?.trend?.points.at(-1)).toMatchObject({n:1,total:0});
  } finally { log.close(); rmSync(root,{recursive:true,force:true}); }
});

it("bounds dense minute and hourly data across the retention boundary including WAL",()=>{
  const root = temp(), dir = join(root,"diagnostics");
  const log = new PerformanceHistory(root,"dev");
  try {
    for (let i=750*60;i>=0;i-=i>1500 ? 60 : 1) {
      const at = now-i*minute;
      for (const category of groups) log.record(category,"ok",12,at);
      log.sample(true,at,point);
    }
    expect(log.missed).toBe(0);
    const db = new DatabaseSync(join(dir,"performance.db"),{readOnly:true});
    try {
      expect(db.prepare("SELECT count(*) n FROM metrics_v1 GROUP BY step ORDER BY step").all()).toMatchObject([{n:1440},{n:720}]);
    } finally { db.close(); }
    const files = readdirSync(dir);
    expect(files.reduce((n,f)=>n+statSync(join(dir,f)).size,0)).toBeLessThan(16*1024**2);
    expect(snapshot(root,false,1,"all",now).history?.trend?.points.every(p=>p.n===15 && p.total===105)).toBe(true);
  } finally { log.close(); rmSync(root,{recursive:true,force:true}); }
},20000);

it("a dashboard reader holding a snapshot does not block heartbeat or duplicate command counts",()=>{
  const root = temp(), log = new PerformanceHistory(root,"dev");
  try {
    log.sample(true,now,point);
    const reader = new DatabaseSync(join(root,"diagnostics","performance.db"),{readOnly:true});
    try {
      reader.exec("BEGIN; SELECT * FROM metrics_v1");
      for (let i=0;i<40;i++) {
        log.record("ai","failed",100,now);
        log.sample(true,now,point);
      }
      expect(log.missed).toBe(0);
      expect(snapshot(root,false,1,"ai",now).history?.trend?.points.at(-1)).toMatchObject({n:1,total:40,failed:40,timed:40});
    } finally { reader.close(); }
  } finally { log.close(); rmSync(root,{recursive:true,force:true}); }
});

it("caps WAL growth under a stalled reader and resumes recording after release",()=>{
  const root = temp(), dir = join(root,"diagnostics"), log = new PerformanceHistory(root,"dev");
  try {
    log.sample(true,now,point);
    const reader = new DatabaseSync(join(dir,"performance.db"),{readOnly:true});
    let at = now;
    try {
      reader.exec("BEGIN; SELECT * FROM metrics_v1");
      for (let i=0;i<1500 && !log.missed;i++) {
        at += minute;
        log.record("media","ok",100,at);
        log.sample(true,at,point);
      }
      expect(log.missed).toBe(1);
      expect(readdirSync(dir).reduce((n,f)=>n+statSync(join(dir,f)).size,0)).toBeLessThan(16*1024**2);
    } finally { reader.close(); }
    log.sample(true,at+minute,point);
    expect(log.missed).toBe(1);
    expect(snapshot(root,false,7,"media",at+minute).history?.trend?.points.at(-1)?.rssMax).toBe(100);
  } finally { log.close(); rmSync(root,{recursive:true,force:true}); }
});
