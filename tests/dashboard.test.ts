import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { dashboard, dashboardPort } from "../src/dashboard/server.js";
import { BotDatabase } from "../src/services/db/store.js";
import { snapshot, dashboardSnapshot, readIssues, issueScope, auditSql } from "../src/dashboard/data.js";
import { CommandTrace } from "../src/services/health/command-trace.js";
import { IncidentJournal } from "../src/services/health/incidents.js";
import { ProviderMetrics, beginProvider, providerFormat, providerDelivered, retainProviderSample } from "../src/services/downloader/provider-metrics.js";
import { ProviderHealth } from "../src/services/downloader/provider-health.js";

const now = Date.UTC(2026,11,28,18,10);
const temp = () => mkdtempSync(join(tmpdir(),"kai-dashboard-"));

it("keeps journal outcomes, category, WIB day, last verification and provider cooldown separate", () => {
  const root = temp();
  let at = now - 86400000;
  const journal = new IncidentJournal(join(root,"diagnostics","incidents.db"), "dev", () => at);
  const db = new DatabaseSync(join(root,"bot.db"));
  try {
    const old = new CommandTrace("dl");
    journal.record(old);
    at = now;
    for (const outcome of ["ok","denied","cancelled","partial","unconfirmed","fallback","limited"] as const) {
      const trace = new CommandTrace("s");
      trace.outcome = outcome;
      journal.record(trace);
    }
    const metrics = new ProviderMetrics(), health = new ProviderHealth();
    health.pause("yt-rate",30000);
    metrics.record("yt","yt-public",{ms:480,fallback:true,failure:"privateString"});
    writeFileSync(join(root,"wa-health.json"), JSON.stringify({ connected:true, updatedAtMs:now, monitoring:{
      uptime:30000, profile:"desktop", rss:45000000, categories:{s:"media",dl:"downloader"}, providers:metrics.snapshot(health),
      limits:{groq:12}, extra:"privateString",
    }}));
    writeFileSync(join(root,"bot.db.backup-status.json"), JSON.stringify({updatedAt:now,failed:false,
      snapshot:{size:300,verifiedAt:now-10000,drive:"failed",name:"privateString"}}));
    db.exec(`CREATE TABLE api_usage(service TEXT, day TEXT, attempts INTEGER, limited INTEGER, retry_at INTEGER);
      INSERT INTO api_usage VALUES('groq','2026-12-29',9,2,0),('gemini','2026-12-28',99,1,0);`);
    const result = snapshot(root,false,1,"media",now);
    expect(result.service).toMatchObject({status:"online",profile:"desktop",backup:{failed:false,snapshot:{drive:"failed"}}});
    expect(result.series?.at(-1)).toMatchObject({total:7,ok:2,denied:1,failed:2});
    expect(result.providers?.[0]).toMatchObject({provider:"yt-dlp publik",calls:1,failed:1,fallback:1,p95:480});
    expect(result.providers?.[0]?.retryAt).toBeGreaterThan(now);
    expect(result.quota?.[1]).toMatchObject({calls:9,limited:2,limit:12});
    expect(result.quota?.[3]?.calls).toBe(0);
    expect(JSON.stringify(result)).not.toContain("privateString");
    expect(snapshot(root,false,1,"downloader",now).top).toEqual([]);
    expect(snapshot(root,false,7,"downloader",now).top).toEqual([["dl",1]]);
    expect(snapshot(root,false,1,"all",now+180001).service.status).toBe("stale");
    expect(journal.report(false)).toContain("7 permintaan");
  } finally {
    db.close(); journal.close(); rmSync(root,{recursive:true,force:true});
  }
});

it("handles missing data, invalid or linked inputs, and ignores legacy index metadata", () => {
  const root = temp();
  try {
    expect(snapshot(root,false,1,"all").source).toBeNull();
    expect(readdirSync(root)).toEqual([]);
    mkdirSync(join(root,"diagnostics"));
    const path = join(root,"diagnostics","index.json");
    const item = {source:"Drive",name:"sample.zip",size:300,at:now,tags:["tes"]};
    writeFileSync(path, JSON.stringify({items:[{...item,url:"privateString"}]}));
    writeFileSync(join(root,"wa-health.json"), "{");
    symlinkSync(path,join(root,"bot.db"));
    const result = snapshot(root,false,1,"all");
    expect(result.service.status).toEqual("unknown");
    expect(result).not.toHaveProperty("index");
    expect(JSON.stringify(result)).not.toContain(item.name);
    writeFileSync(path,JSON.stringify({items:[{...item,name:"123456789@lid"}]}));
    expect(JSON.stringify(snapshot(root,false,1,"all"))).not.toContain("@lid");
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("reads aggregate audit fields without altering SQLite or reflecting errors and identities", () => {
  const root = temp(), path = join(root,"bot.db");
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TABLE audit_logs(ts_ms INTEGER, action TEXT, status TEXT, target TEXT, severity TEXT, detail_json TEXT, actor_id TEXT)");
      for (let i=1;i<=20;i++) db.prepare("INSERT INTO audit_logs VALUES(?,'COMMAND','ok','.ping',?,?,'privateActor')")
        .run(now, i===1?"alert":"info", JSON.stringify({durationMs:i,category:"general",err:"privateString"}));
    } finally { db.close(); }
    const bytes = readFileSync(path);
    const result = snapshot(root,false,1,"general",now);
    expect(result).toMatchObject({source:"audit",alerts:1,p95:19,mean:11,top:[["ping",20]]});
    expect(JSON.stringify(result)).not.toContain("private");
    expect(result.issues).toBeNull();
    expect(result.quota).toBeNull();
    expect(issueScope(root,1,"general",now)).toEqual(dashboardSnapshot(root,false,1,"general",now).scope);
    expect(issueScope(root,1,"general",now).filter).toBe('["ping"]');
    expect(readFileSync(path).equals(bytes)).toBe(true);
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("serves only allowlisted GET routes on loopback with optional bearer authentication", async () => {
  const root=temp(),token=crypto.randomUUID();
  const app=dashboard({root,token});
  try {
    app.listen(0,"127.0.0.1");
    await once(app,"listening");
    const address=app.address();
    if (!address || typeof address==="string") throw new Error();
    const url="http://127.0.0.1:"+address.port;
    const api=url+"/api/snapshot",headers={authorization:"Bearer "+token};
    expect((await fetch(api+"?analytics=7")).status).toBe(401);
    expect((await fetch(api+"?analytics=90",{headers})).status).toBe(400);
    expect(await (await fetch(api+"?analytics=30",{headers})).json()).toMatchObject({analysisDays:30,usage:null});
    const home=await fetch(url);
    expect(home.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(home.headers.get("cache-control")).toEqual("no-store");
    expect(await home.text()).not.toContain(token);
    expect((await fetch(api)).status).toBe(401);
    expect((await fetch(api,{headers:{...headers,origin:"https://example.invalid"}})).status).toBe(403);
    expect((await fetch(api,{headers,method:"POST"})).status).toBe(405);
    const queues=url+"/api/queues";
    expect((await fetch(queues)).status).toBe(401);
    expect((await fetch(queues+"?url=private",{headers})).status).toBe(400);
    expect((await fetch(queues,{headers,method:"POST"})).status).toBe(405);
    expect(await (await fetch(queues,{headers})).json()).toMatchObject({status:"missing"});
    expect((await fetch(api+"?history=30")).status).toBe(401);
    expect((await fetch(api+"?history=90",{headers})).status).toBe(400);
    expect(await (await fetch(api+"?history=30",{headers})).json()).toMatchObject({historyDays:30});
    expect(await (await fetch(api+"?history=7",{headers})).json()).toMatchObject({historyDays:7});
    expect((await fetch(api+"?days=30",{headers})).status).toBe(400);
    expect((await fetch(api+"?category=owner&category=media",{headers})).status).toBe(400);
    expect((await fetch(url+"/.env",{headers})).status).toBe(404);
    expect(await (await fetch(api+"?days=7&category=ai",{headers})).json()).toMatchObject({service:{name:"Bot 2"},days:7,category:"ai"});
    expect(readdirSync(root)).toEqual([]);
  } finally { app.closeAllConnections(); app.close(); rmSync(root,{recursive:true,force:true}); }
});

it("requires a production token and an explicit SSH-only choice without Access", async () => {
  const root=temp(), token=crypto.randomUUID();
  const opts={root,production:true};
  expect(()=>dashboard(opts)).toThrow(/DASHBOARD_TOKEN/);
  expect(()=>dashboard({...opts, token})).toThrow(/Access/);
  expect(()=>dashboard({...opts, sshOnly:true, token:"short"})).toThrow(/DASHBOARD_TOKEN/);
  const app=dashboard({...opts,sshOnly:true,token});
  try {
    app.listen(0,"127.0.0.1");
    await once(app,"listening");
    const addr=app.address();
    if (!addr || typeof addr==="string") throw Error();
    const api="http://127.0.0.1:"+addr.port+"/api/queues";
    const headers={authorization:"Bearer "+token};
    const res=await fetch(api,{headers:{"x-wa-probe":"auth"}});
    expect(res.status).toBe(401);
    expect(res.headers.get("x-wa-auth-ready")).toBe("1");
    expect(await res.text()).toBe("");
    expect((await fetch(api,{headers})).status).toBe(200);
    expect((await fetch(api,{headers:{...headers,"cf-ray":"test"}})).status).toBe(403);
    expect((await fetch(api,{headers:{...headers,"cf-access-jwt-assertion":"bad"}})).status).toBe(403);
  } finally { app.closeAllConnections(); app.close(); rmSync(root,{recursive:true,force:true}); }
});

it("reserves 3847 for the production tunnel and validates the local override", () => {
  expect(dashboardPort(true)).toBe(3847);
  expect(dashboardPort(true, "3850")).toBe(3847);
  expect(dashboardPort(false)).toBe(3848);
  expect(dashboardPort(false, "3850")).toBe(3850);
  for (const port of ["", "0", "80", "1023", "3847", "03847", "65536", "3848x", "1e4", " 3848"]) {
    expect(dashboardPort(false, port)).toBeNull();
  }
});

it("reports EADDRINUSE without a stack and leaves the original listener intact", async () => {
  const root = temp();
  const app = dashboard({ root });
  try {
    app.listen(0, "127.0.0.1");
    await once(app, "listening");
    const address = app.address();
    if (!address || typeof address === "string") throw new Error();
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/dashboard/server.ts"], {
      env: { ...process.env, DASHBOARD_PORT: String(address.port), DASHBOARD_TOKEN: undefined },
      encoding: "utf8", timeout: 5000,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("EADDRINUSE");
    expect(result.stderr).toContain("DASHBOARD_PORT=");
    expect(result.stderr).not.toMatch(/Unhandled|\n\s+at /);
    const response = await fetch("http://127.0.0.1:" + address.port + "/api/snapshot");
    expect(response.status).toBe(200);
  } finally { app.closeAllConnections(); app.close(); rmSync(root,{recursive:true,force:true}); }
});

it("Bot 2 accepts signed Owner navigation from Access, isolates SSH and denies forged or expired sessions", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const { accessVerifier } = await import("../src/dashboard/access.js");
  const root=temp(), cfg=join(root,"cfg"), keys=join(root,"keys");
  const {privateKey,publicKey}=generateKeyPairSync("rsa",{modulusLength:2048});
  const email="owner@example.invalid", aud="a".repeat(64), iss="https://test.cloudflareaccess.com";
  const now=Math.floor(Date.now()/1000);
  const jwks={keys:[{...publicKey.export({format:"jwk"}),kid:"example",alg:"RS256"}]};
  const encode=(v:unknown)=>Buffer.from(JSON.stringify(v)).toString("base64url");
  const jwt=(extra={},alg="RS256")=>{
    const msg=encode({kid:"example",alg})+"."+encode({iss,email,aud:[aud],type:"app",iat:now,exp:now+300,...extra});
    return msg+"."+sign("RSA-SHA256",Buffer.from(msg),privateKey).toString("base64url");
  };
  writeFileSync(cfg,JSON.stringify({team:"test",email,aud}));
  writeFileSync(keys,JSON.stringify({issuer:iss,at:Date.now(),jwks}));
  const token=crypto.randomUUID();
  const access=accessVerifier(cfg,keys);
  const server=dashboard({root,token,production:true,access});
  try {
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const address=server.address();
    if (!address || typeof address==="string") throw Error();
    const base="http://127.0.0.1:"+address.port;
    const {get}=await import("node:http");
    const call=(path:string, headers:Record<string,string>)=>new Promise<number|undefined>((resolve,reject)=>{
      get(base+path,{headers},res=>{res.resume();resolve(res.statusCode)}).on("error",reject);
    });
    const api="/api/snapshot", field="cf-access-jwt-assertion";
    const remote={[field]:jwt(),"cf-ray":"test",cookie:"x="+"a".repeat(5000)};
    const nav={...remote,"sec-fetch-site":"cross-site","sec-fetch-mode":"navigate","sec-fetch-dest":"document"};
    expect(await call("/",nav)).toBe(200);
    expect(await call(api,nav)).toBe(403);
    for (const path of ["/api/issues","/api/issue?id=E001","/api/queues"]) {
      expect(await call(path,remote)).toBe(200);
      expect(await call(path,{})).toBe(401);
      expect(await call(path,{...remote,[field]:jwt({email:"other@example.invalid"})})).toBe(403);
      expect(await call(path,{...remote,origin:"https://example.invalid"})).toBe(403);
    }
    expect(await call(api,{...remote,origin:"https://bot.muhayara.my.id"})).toBe(200);
    expect(await call(api,{...remote,origin:"https://example.invalid"})).toBe(403);
    expect(await call(api,{})).toBe(401);
    expect(await call(api,{authorization:"Bearer "+token})).toBe(200);
    expect(await call(api,{"cf-ray":"test",authorization:"Bearer "+token})).toBe(403);
    for (const bad of [jwt({email:"other@example.invalid"}),jwt({aud:"b".repeat(64)}),jwt({iss:"other"}),
      jwt({nbf:now+100}),jwt({exp:now-1}),jwt({type:"org"}),jwt({},"none"),jwt()+"x","bad"]) {
      expect(await call(api,{[field]:bad})).toBe(403);
    }
    const readiness=async()=>{
      const result=await fetch(base+"/api/queues",{headers:{"x-wa-probe":"auth"}});
      expect(result.status).toBe(401);
      return result.headers.get("x-wa-auth-ready");
    };
    expect(await readiness()).toBe("1");
    for (const data of [{issuer:iss,at:0,jwks},{issuer:iss,at:Date.now()+60000,jwks},
      {issuer:"other",at:Date.now(),jwks},{issuer:iss,at:Date.now(),jwks:{keys:[]}}]) {
      writeFileSync(keys,JSON.stringify(data));
      expect(await call(api,remote)).toBe(403);
      expect(await readiness()).toBeNull();
    }
    const rotated = {keys:jwks.keys.map(key=>({...key,kid:"rotated"}))};
    writeFileSync(keys+".temp",JSON.stringify({issuer:iss,at:Date.now(),jwks:rotated}));
    renameSync(keys+".temp",keys);
    expect(await readiness()).toBe("1");
    expect(await call(api,remote)).toBe(403);
    rmSync(keys);
    expect(await readiness()).toBeNull();
    expect(await call(api,{authorization:"Bearer "+token})).toBe(200);
    writeFileSync(keys,JSON.stringify({issuer:iss,at:Date.now(),jwks}));
    expect(await readiness()).toBe("1");
    expect(await call(api,remote)).toBe(200);
    rmSync(cfg);
    expect(await readiness()).toBeNull();
    expect(await call(api,remote)).toBe(403);
    expect(()=>accessVerifier(cfg,keys)).toThrow();
  } finally { server.closeAllConnections(); server.close(); rmSync(root,{recursive:true,force:true}); }
});

it("Bot 2 counts all open groups and applies status and filters before pagination even beyond the newest 100", async () => {
  const root=temp(), file=join(root,"diagnostics","incidents.db");
  const at=Date.now()-60000;
  const journal=new IncidentJournal(file,"dev",()=>at);
  const token=crypto.randomUUID();
  const server=dashboard({root,token});
  try {
    writeFileSync(join(root,"wa-health.json"),JSON.stringify({updatedAtMs:at,connected:true,monitoring:{
      uptime:200,rss:15000,profile:"web",providers:[],categories:{dl:"downloader",s:"media"},
    }}));
    const fail=(cmd:string, code:string)=>{
      const t=new CommandTrace(cmd);
      t.attempt("TikWM",120,code,false);
      t.fail();
      journal.record(t);
    };
    for(let i=0;i<101;i++){
      fail("dl","http_"+(400+i));
      if(i) journal.detail(i+1,true);
    }
    fail("s","empty");
    expect(journal.missed).toBe(0);
    const initial=snapshot(root,false,1,"downloader");
    expect(initial.issues).toMatchObject({open:1,rows:[{id:"E001",n:1,total:101}]});
    expect(initial.issues?.rows[0]).not.toHaveProperty("events");
    expect(snapshot(root,false,1,"all").issues?.open).toBe(2);
    server.listen(0,"127.0.0.1");
    await once(server,"listening");
    const addr=server.address();
    if(!addr || typeof addr==="string") throw Error();
    const base="http://127.0.0.1:"+addr.port+"/api/";
    const get=(path:string)=>fetch(base+path,{headers:{authorization:"Bearer "+token}});
    for(const path of ["issues","issue?id=E001"]) expect((await fetch(base+path)).status).toBe(401);
    const list=async (params:string)=>(await get("issues?category=downloader&"+params)).json();
    expect(await list("status=open")).toMatchObject({matched:1,open:1,rows:[{id:"E001"}]});
    expect(await list("status=done&sort=latest&page=5")).toMatchObject({matched:100,pageSize:20});
    expect(await list("page=6&sort=latest")).toMatchObject({matched:101,rows:[{id:"E001"}]});
    expect(await list("id=E001&cmd=dl&provider=TikWM&code=http_400")).toMatchObject({matched:1,rows:[{code:"http_400"}]});
    for (const param of ["cmd=s","provider=JereXD","code=timeout","status=done&id=E001"])
      expect(await list(param)).toMatchObject({matched:0,rows:[]});
    expect(await (await get("issue?id=E001&category=media")).json()).toBeNull();
    expect(await (await get("issue?id=E001")).json()).toMatchObject({id:"E001",events:[{build:"dev"}]});
    for (const path of ["issue","issue?id=E001&id=E002","issue?id=E00!","issues?status=test","issues?page=-1",
      "issues?page=0","issues?sort=raw","issues?cmd=../db","issues?provider=private","issues?code=abc","issues?x=1"])
      expect((await get(path)).status,path).toBe(400);
    fail("dl","http_400");
    expect(await list("sort=impact")).toMatchObject({matched:101,open:1});
    const result=await list("sort=impact") as {rows: {id:string,n:number}[]};
    expect(result.rows[0]).toMatchObject({id:"E001",n:2});
    expect(result.rows.length).toBe(20);
  } finally {
    server.closeAllConnections(); server.close(); journal.close(); rmSync(root,{recursive:true,force:true});
  }
});

it("compares a single incident against all requests for its command across periods and versions", () => {
  const root=temp(),file=join(root,"diagnostics","incidents.db");
  try {
    for (const [version,at,total,bad] of [["abcdef1",now-86400000,40,8],["abcdef2",now,10,4]] as const) {
      const journal=new IncidentJournal(file,version,()=>at);
      try {
        for (let i=0;i<total;i++){
          const t=new CommandTrace("dl");
          if (i<bad) {
            for(let j=0;j<10;j++) t.attempt("TikWM",5,"timeout",true);
            t.fail();
          } else t.outcome=i===bad?"cancelled":i===bad+1?"denied":"fallback";
          journal.record(t);
        }
        journal.record(new CommandTrace("yt"));
      } finally {journal.close();}
    }
    const {scope}=dashboardSnapshot(root,false,1,"all",now);
    const detail=readIssues(root,scope,"E001");
    expect(detail).toMatchObject({
      current:{n:4,total:10,denied:1,cancelled:1,incomplete:false}, previous:{n:8,total:40,incomplete:false},
      versions:[{build:"abcdef2",n:4,total:10},{build:"abcdef1",n:8,total:40}],
    });
    if(!detail || !("events" in detail)) throw Error();
    expect(detail.events[0]?.detail?.omitted).toBe(2);
    expect(detail.events[0]?.detail?.attempts).toHaveLength(8);
    const db=new DatabaseSync(file);
    try {
      db.exec("DELETE FROM events WHERE rowid=1; UPDATE events SET detail='invalid',execution='privateString' WHERE rowid=12");
    } finally {db.close();}
    const partial=readIssues(root,scope,"E001");
    expect(partial).toMatchObject({previous:{incomplete:true},versions:[{incomplete:false},{incomplete:true}]});
    expect(JSON.stringify(partial)).not.toContain("privateString");
    const journal=new IncidentJournal(file,"abcdef3",()=>now+60000);
    try {journal.record(new CommandTrace("dl"));} finally {journal.close();}
    expect(readIssues(root,scope,"E001")).toMatchObject({versions:[{build:"abcdef3",n:0,total:1},{build:"abcdef2",n:4,total:10}]});
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("Bot 2 separates requests, fallback attempts, incomplete albums and confirmed files without echoing inputs", async () => {
  const root=temp(), metrics=new ProviderMetrics(), health=new ProviderHealth();
  const status=()=>snapshot(root,false,1,"all",now);
  const heartbeat=()=>writeFileSync(join(root,"wa-health.json"),JSON.stringify({
    updatedAtMs:now, connected:true, monitoring:{profile:"web",rss:1,uptime:20,categories:{},
      providers:metrics.snapshot(health),providerRequests:metrics.requestSnapshot()},
  }));
  try {
    await metrics.run("x",async()=>{
      beginProvider("fx")?.(new Error("HTTP 429 privateString"));
      beginProvider("vx")?.();
      const file={}, saved={};
      providerFormat()(file);
      retainProviderSample(file,saved);
      providerDelivered(saved,true);
      providerDelivered(file,true);
    });
    heartbeat();
    const first=status();
    expect(first.providerRequests).toEqual([{platform:"Twitter/X",requests:1,calls:2,fallback:1,sent:1,files:1}]);
    expect(first.providers).toMatchObject([
      {provider:"FxTwitter",failed:1,causes:[{code:"http_429",count:1}],sent:0},
      {provider:"VxTwitter",responses:1,results:1,formatted:1,sent:1,files:1,fallback:1},
    ]);
    expect(status().providerRequests).toEqual(first.providerRequests);
    await metrics.run("x",async()=>{
      beginProvider("vx")?.();
      const file={};
      providerFormat()(file,false);
      providerDelivered(file,false,3);
    });
    heartbeat();
    expect(status().providerRequests?.[0]).toMatchObject({requests:2,calls:3,sent:1,files:4});
    expect(status().providers?.[1]).toMatchObject({incomplete:1,formatIssues:1,files:4});
    expect(JSON.stringify(status())).not.toContain("privateString");
    expect(snapshot(root,false,1,"all",now+180001).providerRequests).toBeUndefined();
    expect(new ProviderMetrics().requestSnapshot()).toEqual([]);
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("Bot 2 preserves the last upload across partial, skipped and local failures, caps history and detects a late weekly run", () => {
  const root=temp(),db=join(root,"bot.db"),file=db+".backup-status.json", archive=join(root,"bot-20261228-101010.db.gz");
  const run=(source:string,result:string,step="upload")=>{
    const proc=spawnSync(process.execPath,["scripts/backup-status.mjs",db,archive,result,String(Math.floor(Date.now()/1000)),step],
      {env:{BACKUP_SOURCE:source}});
    expect(proc.status).toBe(0);
  };
  const read=(time=Date.now())=>snapshot(root,false,1,"all",time).service.backup;
  try {
    writeFileSync(archive,"fixture");
    const legacy=Date.now()-86400000;
    writeFileSync(file,JSON.stringify({updatedAt:legacy,failed:false,snapshot:{
      name:"bot-20261227-101010.db.gz",size:3,verifiedAt:legacy,drive:"uploaded",
    }}));
    expect(read()?.lastUploadAt).toBe(legacy);
    run("weekly","pending");
    expect(read()?.monitor?.history).toHaveLength(1);
    run("weekly","failed");
    const partial=read();
    expect(partial).toMatchObject({failed:false,lastUploadAt:legacy,weeklyOverdue:false,snapshot:{drive:"failed"},
      monitor:{history:[{result:"failed",source:"weekly",step:"upload"}]}});
    run("manual","uploaded");
    const last=read()?.lastUploadAt;
    expect(last).toBeGreaterThan(legacy);
    run("update","skipped","no_remote");
    run("manual","local-failure","verify");
    expect(read()).toMatchObject({failed:true,lastUploadAt:last,snapshot:{drive:"skipped"}});
    for(let i=0;i<12;i++) run("untrusted-source","local-failure","raw-path");
    const late=read(Date.now()+8*86400000);
    expect(late?.monitor?.history).toHaveLength(12);
    expect(late?.monitor?.weekly?.result).toBe("failed");
    expect(late?.weeklyOverdue).toBe(true);
    expect(late?.lastUploadAt).toBe(last);
    expect(readFileSync(file,"utf8")).not.toMatch(/raw-path|untrusted-source/);
    expect(JSON.stringify(late)).not.toContain("db.gz");
    const bad=JSON.parse(readFileSync(file,"utf8"));
    bad.monitor.lastUploadAt=Date.now()+86400000;
    writeFileSync(file,JSON.stringify(bad));
    expect(read()).toBeNull();
  } finally {rmSync(root,{recursive:true,force:true});}
});

it("indexes command time ranges on upgrade and keeps the audit read bounded and ordered", () => {
  const root=temp(), file=join(root,"bot.db");
  try {
    new BotDatabase(file).close();
    const before=new DatabaseSync(file);
    try {
      before.exec(`DROP INDEX idx_audit_logs_action_ts;
        WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<20003)
        INSERT INTO audit_logs(ts_ms,actor_id,action,target,status,detail_json)
        SELECT ${now}-i,'test','COMMAND','.ping','ok',json_object('durationMs',i,'category','general') FROM seq`);
    } finally { before.close(); }
    new BotDatabase(file).close();
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      const plan=db.prepare("EXPLAIN QUERY PLAN "+auditSql).all(now-1000,now).map(r=>r.detail).join(" ");
      expect(plan).toContain("idx_audit_logs_action_ts");
      expect(plan).not.toContain("TEMP B-TREE");
    } finally { db.close(); }
    const result=snapshot(root,false,1,"general",now);
    expect(result).toMatchObject({source:"audit",sampled:true,top:[["ping",20000]],p95:19000});
  } finally { rmSync(root,{recursive:true,force:true}); }
});

it("keeps current and legacy deliveries out of the audit sample while counting user .remind", () => {
  const root = temp();
  const store = new BotDatabase(join(root, "bot.db"));
  try {
    for (const action of ["COMMAND", "REMINDER"]) {
      store.insertAuditLog({ tsMs: now, actorId: "fixture", action, target: "scheduler.reminder.deliver",
        status: "failed", detailJson: JSON.stringify({ category: "tools", durationMs: 5000 }) });
    }
    store.insertAuditLog({ tsMs: now, actorId: "fixture", action: "COMMAND", target: ".remind",
      status: "ok", detailJson: JSON.stringify({ category: "tools", durationMs: 2 }) });
    expect(store.getAuditSummary24h(now - 1)).toMatchObject({ total: 3, byAction: { COMMAND: 1, REMINDER: 2 } });
    for (const category of ["all", "tools"] as const) {
      const result = snapshot(root, false, 1, category, now);
      expect(result).toMatchObject({ source: "audit", top: [["remind", 1]], mean: 2, p95: 2 });
      expect(result.series?.reduce((sum, point) => sum + point.total, 0)).toBe(1);
    }
    expect(issueScope(root, 1, "tools", now).filter).toEqual('["remind"]');
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});
