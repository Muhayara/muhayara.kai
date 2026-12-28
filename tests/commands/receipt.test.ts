import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import sharp from "sharp";
import pino from "pino";
import { createReceiptCommand } from "../../src/commands/tools/receipt.js";
import { normalizeInboundMessage } from "../../src/core/normalizer.js";
import { CommandRegistry } from "../../src/core/registry.js";
import { CommandRouter } from "../../src/core/router.js";
import { parseEnv } from "../../src/config/env.js";
import { AiService, type InteractionClientLike } from "../../src/services/ai/ai-service.js";
import { parseReceipt, reconcile, editReceipt, splitBill } from "../../src/services/ai/receipt.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { MediaJobQueue } from "../../src/services/media-job-queue.js";

const a="100000001@s.whatsapp.net", b="100000002@s.whatsapp.net", lid="1234@lid";
const receipt = {
  status:"ok",store:"Kedai Pagi",date:"2026-12-28",
  items:[{name:"Kopi",qty:2,amount:36000},{name:"Roti",qty:1,amount:12000}],
  discount:3000,tax:4500,service:1500,total:51000,
};
let db:BotDatabase, dir:string, image:Buffer;
beforeEach(async()=>{
  db=new BotDatabase(":memory:");
  dir=mkdtempSync(join(tmpdir(),"wa-receipt-"));
  image=await sharp({create:{width:90,height:150,channels:3,background:"white"}})
    .withExif({ IFD0: { Artist:"privateExIf" } }).png().toBuffer();
});
afterEach(()=>{
  try {expect(readdirSync(dir)).toEqual([]);}
  finally {db.close();rmSync(dir,{recursive:true,force:true});vi.useRealTimers();}
});

function setup(limit=0, preflight?: (name:string,args:string[])=>Promise<undefined>) {
  const create=vi.fn<InteractionClientLike["interactions"]["create"]>(async()=>({output_text:JSON.stringify(receipt)}));
  const ai=new AiService(parseEnv({OWNER_NUMBERS:"12345678"}),db,pino({level:"silent"}),undefined,{interactions:{create}});
  const registry=new CommandRegistry();
  const queue=new MediaJobQueue(1);
  const command=createReceiptCommand({
    defaultPackMeta:{packName:"test",publisher:"test"},
    queueLocalMedia:(_,task,wait)=>queue.add(()=>task(dir),wait),
  },ai);
  registry.register({...command,cooldownMs:0});
  const router=new CommandRouter({preflight,registry,store:db,accessMode:"whitelist",prefixes:["."],antiSpamMaxPerWindow:100,
    dailyLimits:{gemini:limit,cloudconvert:0,iloveapi:0,groq:0}});
  for (const pn of [a,b]) db.addWhitelistedUser({pn,addedBy:a});
  db.upsertJidMapping(lid,a);
  const download=vi.fn(async()=>{
    const filePath=join(dir,randomUUID());
    writeFileSync(filePath,image);
    return {filePath,cleanup:()=>rmSync(filePath,{force:true})};
  });
  const sent=vi.fn(async (file:string):Promise<string|undefined>=>readFileSync(file,"utf8"));
  async function run(args:string, who=a, opt:{media?:boolean;group?:string;once?:boolean;fromMe?:boolean;id?:string;direct?:boolean}={}) {
    const text=(".receipt "+args).trim(), replies:string[]=[];
    const pic={mimetype:"image/png",mediaKey:Buffer.alloc(32),viewOnce:opt.once,caption:text};
    const message=opt.direct ? {imageMessage:pic} : opt.media ? {extendedTextMessage:{text,
      contextInfo:{stanzaId:"test",quotedMessage:{imageMessage:{...pic,caption:"private-caption"}}}}} : {conversation:text};
    const ctx=normalizeInboundMessage({msg:{key:{id:opt.id??randomUUID(),remoteJid:opt.group??who,
      participant:opt.group?who:undefined,fromMe:opt.fromMe},message},
      botSelfJid:a,ownerNumbers:[],store:db,responder:{
        downloadMedia:download,react:async()=>{},
        reply:async(_,body)=>{replies.push(body);return "ok";},
        sendMedia:async(_,file,_quoted,opts)=>{
          expect(opts?.requireAck).toBe(true);
          expect(file).toMatchObject({kind:"document",mimetype:"text/plain",fileName:"ringkasan-struk.txt"});
          const result=await sent(file.filePath);
          if(result)replies.push(result);
          return result?"sent":undefined;
        },
      }})!;
    await router.dispatch(ctx);
    return replies.at(-1)??"";
  }
  return {run,create,download,sent};
}

it("does not export a replacement receipt after a delayed save",async()=>{
  let resume!:()=>void;
  const hold = new Promise<void>(resolve=>{resume=resolve;});
  const {run,sent} = setup(0,async (_,args)=>{
    if(args[0]==="simpan") await hold;
    return undefined;
  });
  await run("api",a,{direct:true});
  const old = run("simpan");
  await run("batal");
  await run("api",a,{direct:true});
  resume();
  await old;
  expect(sent).not.toHaveBeenCalled();
  await run("simpan");
  expect(sent).toHaveBeenCalledOnce();
});

it("Bot 2 scans only with explicit consent in a DM, omits metadata and ignores three groups",async()=>{
  const {run,create,download}=setup();
  for (const group of ["101@g.us","102@g.us","103@g.us"]) {
    db.addWhitelistedGroup({jid:group,name:"room",addedBy:a});
    expect(await run("api",a,{group,media:true})).toContain("DM pribadi");
  }
  expect(await run("",a,{media:true})).toContain("Gemini");
  await run("api",a,{media:true,once:true});
  await run("api",a,{direct:true,fromMe:true});
  await run("api",a,{direct:true,once:true});
  expect(download).not.toHaveBeenCalled();
  create.mockImplementationOnce(async (payload,opts)=>{
    expect(readdirSync(dir)).toHaveLength(0);
    expect(payload).toMatchObject({store:false,response_format:{type:"text",mime_type:"application/json"}});
    expect(payload.previous_interaction_id).toBeUndefined();
    expect(opts?.maxRetries).toBe(0);
    expect(JSON.stringify(payload)).not.toContain("private-caption");
    const block=payload.input[1]!;
    if (typeof block==="string" || block.type!=="image") throw Error("no image");
    const meta=await sharp(Buffer.from(block.data,"base64")).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.exif).toBeUndefined();
    return {output_text:JSON.stringify(receipt)};
  });
  const result=await run("api",a,{media:true,id:"one"});
  expect(result).toContain("Rp51.000");
  expect(result).toContain("Jumlah cocok");
  expect(await run("api",a,{media:true,id:"one"})).toContain("sudah diproses");
  expect(create).toHaveBeenCalledOnce();
  expect(download).toHaveBeenCalledOnce();
});

it("blocks mismatches and unreadable fields until corrected, splits every rupiah and exports only on request",async()=>{
  const {run,create,sent}=setup(1);
  create.mockResolvedValueOnce({output_text:JSON.stringify({...receipt,tax:null,total:51001})});
  expect(await run("api",a,{direct:true})).toContain("Pajak ?");
  expect(await run("simpan")).toContain("belum lengkap");
  expect(await run("koreksi pajak 4.500",lid)).toContain("Selisih Rp1");
  expect(await run("bagi 3")).toContain("belum cocok");
  expect(await run("simpan")).toContain("belum cocok");
  expect(sent).not.toHaveBeenCalled();
  expect(await run("koreksi total 51000")).toContain("Jumlah cocok");
  expect(await run("bagi 7")).toContain("5 orang × Rp7.286");
  expect(await run("bagi 7")).toContain("2 orang × Rp7.285");
  expect(await run("bagi 1")).toContain("2 sampai 100");
  expect(await run("api",b,{media:true})).toContain("Batas harian Gemini");
  expect(await run("lihat",b)).not.toContain("Kedai");
  sent.mockResolvedValueOnce(undefined);
  expect(await run("simpan")).toContain("belum dikonfirmasi");
  expect(await run("simpan")).toContain("Kedai Pagi");
  expect(create).toHaveBeenCalledOnce();
  expect(await run("batal")).toContain("dihapus");
  expect(await run("lihat")).toContain("kosong");
});

it("separates chats, blocks simultaneous replacements and purges a revoked draft",async()=>{
  const {run,create}=setup();
  let release!:()=>void, start!:()=>void;
  const hold=new Promise<void>(r=>{release=r;}), started=new Promise<void>(r=>{start=r;});
  create.mockImplementationOnce(async()=>{start();await hold;return {output_text:JSON.stringify(receipt)};});
  const first=run("api",a,{media:true});
  await started;
  expect(await run("api",a,{direct:true})).toContain("masih diproses");
  create.mockResolvedValueOnce({output_text:JSON.stringify({...receipt,store:"Toko Senja"})});
  const second=run("api",b,{media:true});
  release();
  expect(await first).toContain("Kedai Pagi");
  expect(await second).toContain("Toko Senja");
  expect(await run("lihat",lid)).not.toContain("Senja");
  db.removeWhitelistedUser(a);
  db.addWhitelistedUser({pn:a,addedBy:a});
  expect(await run("lihat",a)).toContain("kosong");
  expect(await run("lihat",b)).toContain("Senja");
});

it("rejects broken input and invalid Gemini output without leaking payloads or reusing an old draft",async()=>{
  const {run,create}=setup();
  await run("api",a,{media:true});
  create.mockResolvedValueOnce({output_text:JSON.stringify({...receipt,store:"Kartu 1234 5678",trx:"sensitive"})});
  const result=await run("api",a,{media:true});
  expect(result).toContain("tidak valid");
  expect(result).not.toMatch(/1234|sensitive/);
  expect(await run("simpan")).toContain("kosong");
  image=Buffer.from("invalid file");
  expect(await run("api",a,{media:true})).toContain("JPG");
  expect(create).toHaveBeenCalledTimes(2);
});

it("sanitizes 429 and checks cooldown before another download",async()=>{
  const {run,create,download}=setup();
  create.mockRejectedValueOnce(Error("429 sensitive"));
  const first=await run("api",a,{media:true});
  expect(first).toContain("Kuota");
  expect(first).not.toContain("sensitive");
  expect(await run("api",b,{media:true})).toContain("sedang dibatasi");
  expect(download).toHaveBeenCalledOnce();
});

it("supports line edits without inferring missing amounts or accepting identifiers",()=>{
  const r=parseReceipt(JSON.stringify(receipt));
  expect(reconcile(r)).toBe(0);
  const next=editReceipt(r,["item","2","1","13.000","Roti","Bakar"])!;
  expect(reconcile(next)).toBe(1000);
  const removed=editReceipt(next,["hapus","2"])!;
  expect(reconcile(editReceipt(removed,["tambah","1","12000","Roti"])!)).toBe(0);
  for (const bad of ["koreksi tanggal 2026-02-29","koreksi toko TRX 123456","koreksi total 1.5",
    "koreksi diskon -30","item 3 2 123","tambah 2 5000","tambah 0 5400 Ayam","hapus 100"])
    expect(editReceipt(r,bad.split(" "))).toBeUndefined();
  for (const data of [{...receipt,items:Array(31).fill(r.items[0])},{...receipt,store:"Nama 12345678901234"},
    {...receipt,total:42.5},{...receipt,status:"bukan_struk"},{...receipt,store:"x\ny"}])
    expect(()=>parseReceipt(JSON.stringify(data))).toThrow();
  expect(splitBill(60000,3)).toContain("3 orang × Rp20.000");
});

it("expires the original draft after ten minutes even if edited and never writes a conversation",async()=>{
  const {run,create}=setup();
  const now=performance.now();
  const clock=vi.spyOn(performance,"now").mockReturnValue(now);
  try {
    expect(await run("API",a,{direct:true})).toContain("Subtotal Rp48.000");
    expect(db.getAiSession(a)).toBeNull();
    clock.mockReturnValue(now+540000);
    expect(await run("KOREKSI TOKO Kedai Baru")).toContain("Kedai Baru");
    await new Promise(resolve=>setTimeout(resolve,10));
    clock.mockReturnValue(now+601000);
    expect(await run("lihat")).toContain("kedaluwarsa");
    expect(create).toHaveBeenCalledOnce();
  } finally { clock.mockRestore(); }
});

it("drops results that arrive after whitelist removal",async()=>{
  const {run,create}=setup();
  create.mockImplementationOnce(async()=>{
    db.removeWhitelistedUser(a);
    return {output_text:JSON.stringify(receipt)};
  });
  expect(await run("api",a,{media:true})).not.toContain("Kedai");
  db.addWhitelistedUser({pn:a,addedBy:a});
  expect(await run("lihat",a)).toContain("kosong");
});
