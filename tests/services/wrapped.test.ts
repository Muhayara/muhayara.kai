import pino from "pino";
import { parseEnv } from "../../src/config/env.js";
import { createDlCommand } from "../../src/commands/downloader/dl.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { createWrappedCommand } from "../../src/commands/general/wrapped.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import type { BotContext, Command } from "../../src/core/types.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { CommandTrace } from "../../src/services/health/command-trace.js";
import { markCommandFailure, markInvalidInput } from "../../src/services/health/command-perf.js";
import { DownloaderService } from "../../src/services/downloader/downloader-service.js";
import { dayMs, wibDay, Wrapped } from "../../src/services/wrapped.js";
import { analytics } from "../../src/dashboard/analytics.js";
import { snapshot } from "../../src/dashboard/data.js";

const owner = "100000001", pn = owner+"@s.whatsapp.net", member="100000002@s.whatsapp.net", lid="1234@lid";
const rooms = ["110@g.us","120@g.us","130@g.us"];
const ping = { name:"ping", category:"general", description:"test", async run() {} } as Command;
const actor = { senderId:pn, senderPn:pn, isGroup:false, chatId:pn } as BotContext;

it("Bot 2 counts canonical commands and confirmed downloads once across three groups, with private DM and scoped group reports", async () => {
  const dir = mkdtempSync(join(tmpdir(),"bot2-wrapped-"));
  const db = new BotDatabase(join(dir,"bot.db"));
  try {
    const wrapped = db.enableWrapped();
    const registry = new CommandRegistry();
    const router = new CommandRouter({registry,store:db,accessMode:"whitelist",prefixes:["."],wrapped,antiSpamMaxPerWindow:50});
    const out:string[] = [];
    const send = async (text:string, from=pn, group?:string, admin=false, fromMe=false) => {
      const ctx = normalizeInboundMessage({
        msg:{key:{id:crypto.randomUUID(),remoteJid:group??from,participant:group?from:undefined,fromMe},message:{conversation:text}},
        botSelfJid:pn,ownerNumbers:[owner],store:db,responder:{
          reply:async(_chat,body)=>{out.push(body);return "ok";}, react:async()=>{},sendMedia:async()=>"ok",
        },
      })!;
      await router.dispatch({...ctx, group:{isSenderAdmin:async()=>admin} as BotContext["group"]});
      return out.at(-1);
    };
    for(const jid of rooms) db.addWhitelistedGroup({jid,name:"test",addedBy:pn});
    db.addWhitelistedUser({pn:member,addedBy:pn});
    db.upsertJidMapping(lid,pn);
    registry.register({...createWrappedCommand(wrapped),cooldownMs:0});
    registry.register({...ping,aliases:["p"],cooldownMs:0});
    registry.register({name:"dl",category:"downloader",description:"test",cooldownMs:0,async run(ctx,[mode]){
      if(mode==="invalid") return markInvalidInput();
      const full=mode==="ok";
      DownloaderService.prototype.recordDelivery.call({store:db} as unknown as DownloaderService,ctx.senderId,"yt",full?2:1,2,!full);
      if (!full) markCommandFailure();
    }});
    await Promise.all(rooms.map(g=>send(".p",pn,g)));
    await send(".dl ok hidden-message",member,rooms[1]);
    await send(".dl partial",member,rooms[2]);
    await send(".dl invalid",member,rooms[0]);
    expect(await send(".wrapped",lid)).toContain(".ping  3×");
    expect(await send(".wrapped",member)).toContain("1/2");
    expect(await send(".wrapped download",member)).toContain("YouTube  1×");
    expect(await send(".wrapped",pn,rooms[0])).not.toContain(".ping");
    expect(await send(".wrapped grup",member,rooms[1])).not.toContain(".dl");
    expect(await send(".wrapped grup",member,rooms[1],true)).toContain(".dl  1×");
    expect(await send(".wrapped grup",pn,rooms[0])).not.toContain(".dl");
    expect(await send(".wrapped",member,undefined,false,true)).not.toContain(".ping");
    const before=snapshot(dir,false,1,"all",Date.now(),1,7);
    expect(before.usage?.current).toEqual({users:2,total:5,ok:4,downloads:1});
    expect(before.usage?.platforms).toEqual([{label:"YouTube",n:1,previous:null}]);
    expect(before.usage?.previous).toBeNull();
    expect(JSON.stringify(before)).not.toMatch(/@lid|@g\.us|@s\.whatsapp|hidden-message|actor|secret/);
    expect(snapshot(dir,false,1,"all").usage).toBeUndefined();
    db.removeWhitelistedGroup(rooms[1]!);
    db.addWhitelistedGroup({jid:rooms[1]!,name:"test",addedBy:pn});
    expect(await send(".wrapped grup",pn,rooms[1])).toContain("Belum ada aktivitas");
    expect(await send(".wrapped",member)).toContain("1/2");
    let release!: () => void;
    const waiting=new Promise<void>(resolve=>{release=resolve;});
    let started!: () => void;
    const running=new Promise<void>(resolve=>{started=resolve;});
    registry.register({...ping,name:"pending",async run(){started();await waiting;}});
    const unfinished=send(".pending",member,rooms[2]);
    await running;
    db.removeWhitelistedGroup(rooms[2]!);
    db.addWhitelistedGroup({jid:rooms[2]!,name:"test",addedBy:pn});
    release();
    await unfinished;
    expect(await send(".wrapped grup",pn,rooms[2])).toContain("Belum ada aktivitas");
    expect(await send(".wrapped",member)).not.toContain(".pending");
    await send(".wrapped off",member,rooms[0]);
    await send(".ping",member);
    expect(await send(".wrapped",member)).toContain("dijeda");
    await send(".wrapped hapus",member);
    expect(await send(".wrapped",member)).toContain("Belum ada aktivitas");
    expect(db.getUserDownloadStats(member)[0]?.count).toBe(1);
    expect(snapshot(dir,false,1,"all",Date.now(),1,7).usage?.current.users).toBe(1);
    await send(".wrapped on",member);
    await send(".ping",member);
    expect(await send(".wrapped",member)).toContain(".ping  1×");
  } finally { db.close(); rmSync(dir,{recursive:true,force:true}); }
});

it("respects calendar boundaries in WIB, coverage, distinct users and 366-day retention",()=>{
  const start=Date.UTC(2025,11,31,16,59);
  const db=new DatabaseSync(":memory:");
  const clock=vi.spyOn(Date,"now").mockReturnValue(start);
  try{
    const wrapped=new Wrapped(db,()=>null);
    const put=(time:number)=>wrapped.record(actor,ping,new CommandTrace("ping"),time);
    put(start);
    const next=start+60000;
    put(next);put(next);put(next+dayMs);
    expect(wrapped.report(pn,false,"tahun",false,next+dayMs)).toContain("3/3");
    expect(wrapped.report(pn,false,"bulan",false,next+dayMs)).toContain("2026-01-01");
    expect(wrapped.report(pn,false,"minggu",false,next+dayMs)).toContain("3 hari aktif");
    const report=analytics(db,next+dayMs,7);
    expect(report.series.map(r=>r.total)).toEqual([1,2,1]);
    expect(report.series[1]?.day).toBe(wibDay(next));
    expect(report.hours[23]).toBe(1);
    expect(report.hours[0]).toBe(3);
    expect(report.active7).toBe(1);
    expect(report.month.total).toBe(3);
    expect(report.lastMonth?.total).toBe(1);
    expect(analytics(db,next+13*dayMs,7).previous?.total).toBe(3);
    put(next+365*dayMs);
    expect(wrapped.report(pn,false,"all",false,next+365*dayMs)).toContain("4/4");
    expect(db.prepare("SELECT min(day) AS d FROM wrapped_counts").get()?.d).toBe(wibDay(next));
    expect(JSON.stringify(db.prepare("SELECT * FROM wrapped_counts").all())).not.toContain(pn);
  }finally{clock.mockRestore();db.close();}
});

it("merges unmapped LID and PN counters once and preserves opt-out across restart",()=>{
  const dir=mkdtempSync(join(tmpdir(),"wrapped-link-")), file=join(dir,"bot.db");
  let store=new BotDatabase(file);
  try {
    let w=store.enableWrapped();
    w.record(actor,ping,new CommandTrace("ping"));
    w.record({...actor,senderId:lid,senderPn:null},ping,new CommandTrace("ping"));
    w.preference(lid,"off");
    store.upsertJidMapping(lid,pn);
    store.upsertJidMapping(lid,pn);
    store.close();
    store=new BotDatabase(file);
    w=store.enableWrapped();
    w.record(actor,ping,new CommandTrace("ping"));
    expect(w.report(pn,false,"all",false)).toContain(".ping  2×");
    expect(w.report(lid,false,"all",false)).toContain("dijeda");
    w.preference(lid,"hapus");
    expect(w.report(pn,false,"all",false)).toContain("Belum ada aktivitas");
  } finally { store.close();rmSync(dir,{recursive:true,force:true}); }
});

it("excludes invalid, denied, cancelled, limited and Wrapped commands, counts fallback as success",()=>{
  const db=new DatabaseSync(":memory:");
  try {
    const w=new Wrapped(db,()=>null);
    for (const outcome of ["denied","cancelled","invalid","limited","failed","unconfirmed","partial","full","fallback"] as const){
      const trace=new CommandTrace("ping");trace.outcome=outcome;
      w.record(actor,ping,trace);
    }
    w.record(actor,createWrappedCommand(w),new CommandTrace("wrapped"));
    expect(w.report(pn,false,"bulan",false)).toContain("1/5");
  } finally { db.close(); }
});

it("counts confirmed URLs per platform once per .dl across three rooms and masks provider failures", async () => {
  const dir = mkdtempSync(join(tmpdir(),"bot2-multi-")), store = new BotDatabase(join(dir,"bot.db"));
  try {
    const wrapped = store.enableWrapped(), registry = new CommandRegistry();
    const service = new DownloaderService(parseEnv({OWNER_NUMBERS:owner,DB_PATH:join(dir,"bot.db")}),store,pino({level:"silent"}));
    registry.register(createDlCommand(service));
    const router = new CommandRouter({registry,store,wrapped,prefixes:["."],accessMode:"whitelist"});
    const reply = vi.fn(async (_text:string)=>"text");
    const sendMedia = vi.fn(async ()=>"ack");
    const download = vi.spyOn(service,"download").mockImplementation(async ({url}) => url.endsWith("fail")
      ? {files:[],errors:["HTTP 403 https://example.org/privateLeak?x=1 Bearer bearerLeak"],async cleanup(){}}
      : {files:[{kind:"video",filePath:"test.mp4",sizeBytes:12}],errors:[],async cleanup(){}});
    const run = (chatId:string) => router.dispatch({...actor,chatId,isGroup:true,isOwner:true,isWhitelisted:true,
      reply,sendMedia,react:async()=>{},text:".dl https://youtu.be/Abcdef12345 https://www.instagram.com/p/ok1/ "+
        "https://www.instagram.com/p/ok2/ https://youtu.be/fixturefail"});
    for (const jid of rooms) store.addWhitelistedGroup({jid,name:"test",addedBy:"owner"});
    await Promise.all(rooms.map(run));
    expect(download).toHaveBeenCalledTimes(12);
    expect(sendMedia).toHaveBeenCalledTimes(9);
    expect(JSON.stringify(reply.mock.calls)).not.toMatch(/Leak/);
    expect(JSON.stringify(reply.mock.calls)).toContain("HTTP 403");
    for (const jid of rooms) {
      const report = wrapped.report(jid,true,"minggu",false);
      expect(report).toContain(".dl  1×");
      expect(report).toContain("Instagram  2×");
      expect(report).toContain("YouTube  1×");
    }
    const usage = snapshot(dir,false,1,"all",Date.now(),1,7).usage!;
    expect(usage.current).toEqual({users:1,total:3,ok:0,downloads:9});
    expect(usage.commands).toEqual([{label:"dl",n:3}]);
    expect(usage.groups).toEqual([{label:"downloader",n:3,ok:0}]);
    expect(usage.hours.reduce((n,x)=>n+x,0)).toBe(3);
    expect(usage.series.at(-1)).toMatchObject({total:3,downloads:9});
    expect(usage.platforms.map(p=>p.n)).toEqual([6,3]);
    store.removeWhitelistedGroup(rooms[0]!);
    expect(wrapped.report(rooms[0]!,true,"minggu",false)).toContain("Belum ada aktivitas");
    expect(wrapped.report(pn,false,"minggu",false)).toContain("Instagram  6×");
    wrapped.preference(pn,"hapus");
    expect(wrapped.report(pn,false,"minggu",true)).toContain("Belum ada aktivitas");
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

it("compares 30 days of platform deliveries without treating incomplete history as zero",()=>{
  const db=new DatabaseSync(":memory:");
  const start=Date.UTC(2026,5,1);
  const clock=vi.spyOn(Date,"now").mockReturnValue(start);
  try {
    const w=new Wrapped(db,()=>null);
    const trace=new CommandTrace("dl");
    trace.downloadPlatforms[0]="yt";
    w.record(actor,ping,trace,start+dayMs);
    expect(analytics(db,start+30*dayMs,30).platforms[0]?.previous).toBeNull();
    trace.downloadPlatforms[0]="ig";
    w.record(actor,ping,trace,start+60*dayMs);
    expect(analytics(db,start+60*dayMs,30).platforms).toEqual([
      {label:"Instagram",n:1,previous:0},{label:"YouTube",n:0,previous:1},
    ]);
  } finally {clock.mockRestore();db.close();}
});

it("forgets the group even if Wrapped was disabled at revocation",()=>{
  const dir=mkdtempSync(join(tmpdir(),"wrapped-revoke-")),file=join(dir,"bot.db");
  let db=new BotDatabase(file);
  try {
    const jid=rooms[0]!;
    db.addWhitelistedGroup({jid,name:"test",addedBy:pn});
    const w=db.enableWrapped();
    w.record(actor,ping,new CommandTrace("ping"));
    w.record({...actor,isGroup:true,chatId:jid},ping,new CommandTrace("ping"));
    db.close();
    db=new BotDatabase(file);
    db.removeWhitelistedGroup(jid);
    db.addWhitelistedGroup({jid,name:"test",addedBy:pn});
    expect(db.enableWrapped().report(jid,true,"all",false)).toContain("Belum ada aktivitas");
    expect(db.enableWrapped().report(pn,false,"all",false)).toContain("2/2");
  } finally { db.close();rmSync(dir,{recursive:true,force:true}); }
});
