import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { dashboard, dashboardPort } from "../src/dashboard/server.js";
import { snapshot } from "../src/dashboard/data.js";
import { CommandTrace } from "../src/services/health/command-trace.js";
import { IncidentJournal } from "../src/services/health/incidents.js";
import { ProviderMetrics } from "../src/services/downloader/provider-metrics.js";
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

it("handles missing data, invalid or linked inputs, and projects only the safe metadata", () => {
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
    expect(result.index).toEqual([item]);
    writeFileSync(path,JSON.stringify({items:[{...item,name:"123456789@lid"}]}));
    expect(snapshot(root,false,1,"all").index).toBeNull();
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
    const home=await fetch(url);
    expect(home.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(home.headers.get("cache-control")).toEqual("no-store");
    expect(await home.text()).not.toContain(token);
    expect((await fetch(api)).status).toBe(401);
    expect((await fetch(api,{headers:{...headers,origin:"https://example.invalid"}})).status).toBe(403);
    expect((await fetch(api,{headers,method:"POST"})).status).toBe(405);
    expect((await fetch(api+"?days=30",{headers})).status).toBe(400);
    expect((await fetch(api+"?category=owner&category=media",{headers})).status).toBe(400);
    expect((await fetch(url+"/.env",{headers})).status).toBe(404);
    expect(await (await fetch(api+"?days=7&category=ai",{headers})).json()).toMatchObject({service:{name:"Bot 2"},days:7,category:"ai"});
    expect(readdirSync(root)).toEqual([]);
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
  const server=dashboard({root,token,access:accessVerifier(cfg,keys)});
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
    expect(await call(api,{...remote,origin:"https://bot.muhayara.my.id"})).toBe(200);
    expect(await call(api,{...remote,origin:"https://example.invalid"})).toBe(403);
    expect(await call(api,{})).toBe(401);
    expect(await call(api,{authorization:"Bearer "+token})).toBe(200);
    expect(await call(api,{"cf-ray":"test",authorization:"Bearer "+token})).toBe(403);
    for (const bad of [jwt({email:"other@example.invalid"}),jwt({aud:"b".repeat(64)}),jwt({iss:"other"}),
      jwt({nbf:now+100}),jwt({exp:now-1}),jwt({type:"org"}),jwt({},"none"),jwt()+"x","bad"]) {
      expect(await call(api,{[field]:bad})).toBe(403);
    }
    writeFileSync(keys,JSON.stringify({issuer:iss,at:0,jwks}));
    expect(await call(api,remote)).toBe(403);
  } finally { server.closeAllConnections(); server.close(); rmSync(root,{recursive:true,force:true}); }
});
