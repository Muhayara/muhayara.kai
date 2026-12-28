"use strict";
const $ = selector => document.querySelector(selector);
const icons = {
  ringkasan:"M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  insiden:"M10.3 4a2 2 0 0 1 3.4 0L22 18a2 2 0 0 1-1.7 3H3.7A2 2 0 0 1 2 18zM12 9v4m0 4h.01",
  layanan:"M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2zm0 11h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2zM7 6.5h.01M7 17.5h.01",
  kuota:"M3 18a10 10 0 1 1 18 0M12 14l5-5M12 14h.1",
  analitik:"M3 3v18h18M8 16v-5m5 5V5m5 11V8",
  people:"M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 1 0 0 8M17 3a4 4 0 0 1 0 8m1 4a4 4 0 0 1 4 4v2",
  download:"M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4",
  sun:"M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  moon:"M20.8 14a9 9 0 0 1-11-11 9.3 9.3 0 1 0 11 11Z",
  pause:"M9 5v14M15 5v14",play:"M6 4v16l13-8Z",
  close:"m6 6 12 12M6 18 18 6",refresh:"M20 10a8 8 0 0 0-14-3L3 10m0-6v6h6m-5 4a8 8 0 0 0 14 3l3-3m0 6v-6h-6",
  filter:"M4 6h6m4 0h6M4 12h11m4 0h1M4 18h2m4 0h10M10 4v4m5 2v4m-9 2v4",
  down:"m6 9 6 6 6-6",right:"m9 6 6 6-6 6",arrow:"M4 12h16m-6-6 6 6-6 6",
  command:"M4 5l7 7-7 7m9-1h7",ok:"M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M8 12l3 3 5-6",
  time:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  clock:"M20 14a8 8 0 1 1-16 0 8 8 0 1 1 16 0M10 2h4m4 6 2-2m-8 8 3-3",
  ram:"M2 6h20v11H2zM6 10v3m4-3v3m4-3v3m4-3v3M5 17v2m4-2v2m6-2v2m4-2v2",
  swap:"M7 20V4L3 8m4-4 4 4m6-4v16l4-4m-4 4-4-4",disk:"M2 14l4-10h12l4 10v5H2zM2 14h20M6 16.5h.1",
  lock:"M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3",
  activity:"M2 12h5l3-8 4 16 3-8h5",
};
const icon = (key,size=18) => `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`;
const pages = { ringkasan:"Ringkasan", insiden:"Insiden", layanan:"Layanan", kuota:"Kuota & API", analitik:"Analitik" };
const names = {cloudconvert:"CloudConvert",groq:"Groq",iloveapi:"iLoveAPI",gemini:"Gemini"};
const reasons = {timeout:"Waktu habis",http_429:"Batas permintaan",unconfirmed:"Belum dikonfirmasi",connection:"Koneksi gagal",
  queue_full:"Antrean penuh",config:"Konfigurasi",empty:"Hasil kosong",rejected:"Ditolak",format:"Format salah",unknown:"Belum diketahui",
  verification:"Perlu verifikasi",storage_full:"Penyimpanan penuh",backup_drive:"Backup Drive gagal",backup_local:"Backup lokal gagal"};
const state = { online:["Online","teal"],offline:["Terputus","red"],unknown:["Belum ada status","muted"],stale:["Heartbeat kedaluwarsa","amber"] };
const esc = s => String(s ?? "—").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;");
const fmt = (n,precision=0) => n == null ? "—" : n.toLocaleString("id-ID",{maximumFractionDigits:precision});
const size = v => {
  if (v == null) return "—";
  const i = Math.min(4,Math.max(0,Math.floor(Math.log(v || 1)/Math.log(1024))));
  return fmt(v/1024**i,1)+" "+["B","KiB","MiB","GiB","TiB"][i];
};
const date = (ms, opts={day:"numeric",month:"short",hour:"2-digit",minute:"2-digit"}) => ms ?
  new Date(ms).toLocaleString("id-ID",{timeZone:"Asia/Jakarta",...opts}).replace(" pukul "," · ").replaceAll(".",":") : "—";
const time = ms => date(ms,{hour:"2-digit",minute:"2-digit"});
const uptime = sec => sec == null ? "—" : `${Math.floor(sec/86400)} hari ${Math.floor(sec/3600)%24} jam ${Math.floor(sec/60)%60} mnt`;
const chip = (label,color="muted") => `<span class="chip ${color}"><span class="dot"></span>${esc(label)}</span>`;
const empty = text => `<div class="empty">${text}</div>`;
const row = (label,value) => `<div class="row"><span>${label}</span><strong>${value}</strong></div>`;
const panel = (title,body,aside="",cls="") => `<section class="panel ${cls}"><div class="panelHead"><h2>${title}</h2>${aside}</div>${body}</section>`;
const link = (page,text) => `<a class="textLink" href="#${page}">${text} ${icon("arrow",16)}</a>`;
const more = (action,text) => `<button class="textLink" data-action="${action}">${text} ${icon("arrow",16)}</button>`;
const table = (head,rows) => `<div class="table"><table><thead><tr>${head.map(h=>`<th scope="col">${h}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></div>`;
const tr = cells => `<tr>${cells.map(c=>`<td>${c}</td>`).join("")}</tr>`;
const route = () => Object.hasOwn(pages,location.hash.slice(1)) ? location.hash.slice(1) : "ringkasan";
let data, token="", days=1, paused=false, loading, chartObserver;
const main = $("#view");
const modal = $("dialog");

function path(points) {
  return points.map(([x,y],i) => {
    if (!i) return `M${x} ${y}`;
    const [px,py] = points[i-1], d=(x-px)*.38;
    return `C${px+d} ${py} ${x-d} ${y} ${x} ${y}`;
  }).join("");
}
function gradient(id,color) {
  return `<defs><linearGradient id="${id}" x2="0%" y2="100%"><stop stop-color="var(--${color})" stop-opacity=".32"/><stop offset="100%" stop-color="var(--${color})" stop-opacity=".01"/></linearGradient></defs>`;
}
function spark(values,color) {
  const max=Math.max(...values),min=Math.min(...values);
  if (!max || values.some(n=>n==null)) return "";
  const line=path(values.map((n,i)=>[i*120/(values.length-1),40-(n-min)*34/(max-min||1)]));
  return `<svg aria-hidden="true" class="spark" viewBox="0 0 120 50" preserveAspectRatio="none">
    ${gradient(color,color)}<path d="${line}V50H0Z" fill="url(#${color})"/>
    <path d="${line}" stroke="var(--${color})" fill="none" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>`;
}
function card(label,symbol,color,value,unit,sub,values) {
  return `<section class="panel card"><div class="klabel"><span class="symbol ${color}">${icon(symbol,19)}</span>${label}</div>
    <div class="big">${value}${unit?`<small>${unit}</small>`:""}</div><div class="sub">${sub}</div>${spark(values,color)}</section>`;
}
function drawChart(el) {
  const w=el.clientWidth,h=el.clientHeight;
  if (w<100) return;
  const points=data.series, max=Math.max(...points.map(p=>p.total),4);
  const base=10**Math.floor(Math.log10(max/4));
  const step=[1,1.5,2,2.5,3,4,5,6,8,10].map(x=>Math.ceil(x*base)).find(n=>4*n>=max);
  const left=String(step*4).length*8+16,right=w-20,bottom=h-30;
  const dx=(right-left)/(points.length-1);
  const x=i=>left+i*dx,y=n=>bottom-(bottom-10)*n/(step*4);
  const line=key=>path(points.map((p,i)=>[x(i),y(p[key])]));
  const labels=w<460 ? 4 : 8;
  const grid=Array.from({length:5},(_,i)=>`<text x="0" y="${y(step*i)+4}">${fmt(step*i)}</text>
    <path d="M${left} ${y(step*i)}H${right}" stroke="var(--grid)" stroke-dasharray="3 4"/>`).join("");
  const hits=points.map((p,i)=>{
    const tick = data.days===1 ? time(p.at) : date(p.at,{day:"numeric",month:"short"});
    const show = data.days===1 ? i%Math.ceil(points.length/labels)===0 || i===points.length-1 : i%(w<460?8:4)===0;
    return `${show?`<text x="${x(i)}" y="${h-3}" text-anchor="middle">${tick}</text>`:""}
      <rect class="hit" x="${x(i)-dx/2}" y="0" width="${dx}" height="${bottom+5}" fill="transparent" tabindex="${i===0?0:-1}" role="img"
        aria-label="${date(p.at)}, ${p.ok} berhasil, ${p.failed} gagal" data-idx="${i}"/>
      <g class="guide"><path d="M${x(i)} 10V${bottom}" stroke="var(--muted)" stroke-dasharray="3 4"/>
      <circle cx="${x(i)}" cy="${y(p.ok)}" r="5" fill="var(--teal)" stroke="var(--panel)" stroke-width="2"/></g>`;
  }).join("");
  el.innerHTML=`<svg width="100%" height="100%" role="group" aria-label="Aktivitas perintah. Gunakan panah kiri dan kanan untuk menelusuri grafik.">
    ${gradient("area","teal")}${grid}
    <path d="${line("ok")}V${bottom}H${left}Z" fill="url(#area)"/>
    <path d="${line("ok")}" fill="none" stroke="var(--teal)" stroke-width="2.7" stroke-linecap="round"/>
    <path d="${line("failed")}" fill="none" stroke="var(--red)" stroke-width="2" stroke-dasharray="5 4"/>
    ${hits}</svg><div class="tip" hidden></div>`;
  const tip=el.querySelector(".tip");
  el.onpointermove=e=>{
    const i=Number(e.target.dataset.idx),p=points[i];
    tip.hidden=!p;
    if (p) {
      tip.className="tip "+(i<points.length/2?"right":"left");
      tip.innerHTML=`<b>${date(p.at)} WIB</b><div class="teal">Berhasil ${fmt(p.ok)}</div><div class="red">Gagal ${fmt(p.failed)}</div>Total ${fmt(p.total)}`;
    }
  };
  el.onpointerleave=()=>{tip.hidden=true};
  el.querySelector("svg").addEventListener("focusin",el.onpointermove);
  el.querySelector("svg").addEventListener("focusout",el.onpointerleave);
  el.onkeydown=e=>{
    if (e.key==="Escape") tip.hidden=true;
    if (!["ArrowRight","ArrowLeft"].includes(e.key)) return;
    const i=Number(e.target.dataset.idx)+(e.key==="ArrowRight"?1:-1);
    el.querySelector(`[data-idx="${i}"]`)?.focus();
  };
}

function meter(percent,color) {
  return `<svg class="track" aria-hidden="true"><rect width="100%" height="100%" fill="var(--grid)" rx="4"/><rect width="${Math.min(percent,100)}%" height="100%" fill="var(--${color})" rx="4"/></svg>`;
}
function resources() {
  const s=data.service;
  const meters=[["ram","RAM","teal"],["swap","Swap","sky"],["disk","Disk","purple"]].map(([key,title,color])=>{
    const metric=s[key];
    const pct=metric?.total ? metric.used/metric.total*100 : 0;
    return `<div><div class="meterTitle"><span>${icon(key)}${title}</span><div><small>${metric ? size(metric.used)+" / "+size(metric.total) : "Tidak tersedia"}</small>
      <b>${metric?.total ? fmt(pct)+"%" : "—"}</b></div></div>${meter(pct,pct>=90?"red":color)}</div>`;
  }).join("");
  return panel("Sumber daya",meters+`<div class="line">${icon("time",17)} Uptime bot <strong>${uptime(s.uptime)}</strong></div>`,
    route()==="ringkasan"?link("layanan","Detail"):icon("layanan"),"meters");
}
function ranking() {
  return data.top.length ? data.top.slice(0,5).map(([cmd,n])=>`<div class="top"><code>.${esc(cmd)}</code>${meter(100*n/data.top[0][1],"teal")}<b>${fmt(n)}</b></div>`).join("") : empty("Belum ada perintah.");
}
const initialFilters = () => ({ status:"all", sort:"impact", page:1 });
let filters=initialFilters(), listing, inspecting, pendingIssue;
function ratio(n,total) {
  return total && total>=n ? fmt(n)+" / "+fmt(total)+" · "+fmt(100*n/total,1)+"%" : fmt(n)+" kejadian · total tidak tersedia";
}
function issueRows(items,short=false) {
  if (!items.length) return empty(short?"Tidak ada kelompok terbuka pada periode ini.":"Tidak ada insiden untuk filter ini.");
  return items.map(r=>`<button class="issueRow${short?" brief":""}" data-issue="${r.id}">
    <span><b>.${esc(r.cmd)}</b><small>${r.id}</small></span>
    <span><strong>${esc(reasons[r.code]??r.code)}</strong><small>${esc(r.stage)} · ${esc(r.provider)}</small></span>
    <span class="impact"><strong>${ratio(r.n,r.total)}</strong><small>${date(r.last)}</small></span>
    ${short?"":r.resolved?chip("Selesai","teal"):chip("Terbuka","amber")}${icon("right",16)}
  </button>`).join("");
}
function chooser(name,label,values) {
  return `<label>${label}<span class="select"><select name="${name}">${values.map(([v,t])=>
    `<option value="${esc(v)}" ${(filters[name]??"")===v?"selected":""}>${esc(t)}</option>`).join("")}</select>${icon("down",15)}</span></label>`;
}
function issuePage(list) {
  const facet=(key,title,values)=>chooser(key,title,[["","Semua"],...[...new Set([...values,...(filters[key]?[filters[key]]:[])])]
    .map(v=>[v,key==="cmd"?"."+v:v])]);
  const pages=Math.max(1,Math.ceil(list.matched/list.pageSize));
  return panel("Pusat insiden",`<form id="issueForm">
    ${chooser("status","Status",[["all","Semua"],["open","Terbuka"],["done","Selesai"]])}
    ${facet("cmd","Perintah",list.commands)}${facet("provider","Provider",list.providers)}${facet("code","Kode",list.codes)}
    ${chooser("sort","Urutkan",[["impact","Terbanyak"],["latest","Terbaru"]])}
    <label>ID insiden<input type="search" name="id" value="${esc(filters.id??"")}" maxlength="10" pattern="[Ee][a-zA-Z0-9]{3,9}" title="Contoh E001" placeholder="E001" autocomplete="off"></label>
    <button class="primary">Cari</button></form>
    <div class="issueInfo"><b>${fmt(list.matched)} kelompok</b><span>Kejadian / permintaan perintah · terakhir dalam WIB</span></div>
    ${issueRows(list.rows)}
    ${pages>1?`<div class="pager"><button class="primary" data-step="-1" ${list.page<=1?"disabled":""}>Kembali</button>
    <span>${fmt(list.page)} / ${fmt(pages)}</span><button class="primary" data-step="1" ${list.page>=pages?"disabled":""}>Lanjut</button></div>`:""}`,
    '<button class="textLink" data-action="reset">Atur ulang</button>');
}
async function readDetailApi(path,params,controller) {
  const q=new URLSearchParams({days:data.days,category:data.category,...params});
  const response=await fetch("/api/"+path+(path==="queues"?"":"?"+q),{
    signal:AbortSignal.any([controller.signal,AbortSignal.timeout(12000)]),
    headers:token?{Authorization:"Bearer "+token}:{},cache:"no-store",redirect:"error",
  });
  if (response.status===401 || response.status===403) {
    if (!controller.signal.aborted) {
      loading?.abort();
      loading=undefined;
      $("#refresh").disabled=false;
      main.removeAttribute("aria-busy");
      stopQueues();
      queueInfo=undefined;
      modal.close();
      data=null;
      main.replaceChildren();
      $("#details").replaceChildren();
      $("#status").innerHTML=chip("Akses ditolak","red");
      $("#stamp").textContent="Sesi tidak tersedia";
      $("#error").textContent="Muat ulang dashboard untuk masuk kembali.";
      $("#error").hidden=false;
      token="";
    }
    throw Error();
  }
  if (!response.ok) throw Error();
  return response.json();
}
async function loadIssues(focusName) {
  listing?.abort();
  const request=listing=new AbortController(), box=$("#issues");
  box.setAttribute("aria-busy","true");
  try {
    const list=await readDetailApi("issues",filters,request);
    if (request.signal.aborted || !box.isConnected) return;
    if (!list) { box.innerHTML=empty("Jurnal insiden belum tersedia."); return; }
    if (!list.rows.length && list.page>1) { filters.page=1; return loadIssues(); }
    box.innerHTML=issuePage(list);
    if (focusName) $("#issueForm").elements.namedItem(focusName)?.focus({preventScroll:true});
  } catch {
    if (!request.signal.aborted && box.isConnected) {
      box.innerHTML=empty("Daftar tidak dapat dimuat. Perbarui dashboard atau masuk kembali.");
    }
  } finally { if (request===listing) box.removeAttribute("aria-busy"); }
}
function applyFilters(form,focusName) {
  if (!form.reportValidity()) return;
  filters=initialFilters();
  for (const [key,value] of new FormData(form)) if (value) filters[key]=key==="id"?value.toUpperCase():value;
  loadIssues(focusName);
}
let historyDays=1, metricKey="rss";
const trendNames={rss:"RSS bot",cpu:"CPU bot",ram:"RAM host",swap:"Swap host",total:"Volume perintah",ratio:"Rasio insiden",p95:"Latensi P95"};
const trendNote={
  cpu:"100% setara satu inti. CPU dihitung dari selisih waktu proses antarbacaan.",
  rss:"Memori fisik proses bot, termasuk alokasi di luar heap JavaScript.",
  ram:"RAM seluruh host yang sedang digunakan.",swap:"Pemakaian swap seluruh host.",
  total:"Setiap perintah dihitung sekali, termasuk yang ditolak atau dibatalkan.",
  ratio:"Jumlah gagal, parsial, antrean penuh dan kiriman tanpa konfirmasi dibagi total perintah.",
  p95:"Perkiraan batas atas P95 dari histogram durasi sampai tahap audit. Waktu tampil di HP tidak diukur.",
};
const trendFormat=(v,overflow=false)=>v==null?"—":metricKey==="p95"?(overflow?"> ":"≤ ")+fmt(v)+" ms":
  metricKey==="total"?fmt(v):["ratio","cpu"].includes(metricKey)?fmt(v,2)+"%":size(v);
const trendPeak=()=>["rss","cpu","ram","swap"].includes(metricKey);
function trendReading(p) {
  const extra=trendPeak()?"Puncak "+trendFormat(p[metricKey+"Max"]):metricKey==="p95"?fmt(p.timed)+" durasi":fmt(p.failed)+" insiden";
  return `<span>${date(p.at)} WIB</span><strong>${trendFormat(p[metricKey],p.overflow)}</strong><span>${extra}</span><span>${p.n}/${p.expected} menit</span>`;
}
function trendPanel() {
  const controls=`<div class="trendControls"><select id="trendMetric" aria-label="Metrik historis">${Object.entries(trendNames).map(([k,v])=>
    `<option value="${k}" ${k===metricKey?"selected":""}>${v}</option>`).join("")}</select>
    <div class="segment" aria-label="Rentang grafik">${[1,7,30].map(d=>`<button aria-pressed="${historyDays===d}" data-range="${d}">${d===1?"24 jam":d+" hari"}</button>`).join("")}</div></div>`;
  const trend=data.history?.trend, title="Performa historis";
  if (!trend) return panel(title,empty(data.service.historyMissed?
    fmt(data.service.historyMissed)+" pencatatan terlewat. Periksa penyimpanan diagnostik bot.":
    "Riwayat belum tersedia. Tunggu heartbeat bot berikutnya."),controls,"trend");
  const {points,step}=trend, peak=trendPeak(), maxKey=peak?metricKey+"Max":metricKey;
  const count=points.length, maximum=Math.max(1,...points.map(p=>p[maxKey]??0));
  const value=p=>p[metricKey], last=points.findLast(p=>value(p)!=null);
  const releases=(data.service.releases??[]).filter(e=>e.at>=points[0].at && e.result==="success");
  const y=v=>Math.min(98,100-98*v/maximum);
  const bars=points.map((p,i)=>{
    if (value(p)==null) return "";
    const bar=(v,color)=>`<rect x="${i+.08}" width=".84" y="${y(v)}" height="${100-y(v)}" fill="var(--${color})"/>`;
    return (peak?bar(p[maxKey],"sky"):"")+bar(value(p),"teal");
  }).join("");
  const markers=releases.map(e=>{
    const x=(e.at-points[0].at)/step;
    return `<line x1="${x}" x2="${x}" y1="0" y2="100" stroke="var(--amber)" stroke-width="2" vector-effect="non-scaling-stroke"><title>${date(e.at)} · ${esc(e.to)}</title></line>`;
  }).join("");
  const axis=t=>trend.days===1?time(t):date(t,{day:"numeric",month:"short"});
  const graph=last?`<div class="trendReading">${trendReading(last)}</div>
    <div class="trendChart"><div><small>${trendFormat(maximum)}</small><small>0</small></div>
    <svg role="img" aria-label="${trendNames[metricKey]}, rincian di Lihat data" viewBox="0 0 ${count} 100" preserveAspectRatio="none">
      ${bars}${markers}<rect class="cursor" x="${points.indexOf(last)}" width="1" height="100" fill="var(--ink)" opacity=".25"/></svg>
    <div class="trendAxis">${[points[0].at,points[count/2].at,data.now].map(t=>`<small>${axis(t)}</small>`).join("")}</div></div>`:
    empty("Belum ada sampel untuk metrik ini pada rentang terpilih.");
  const samples=points.reduce((sum,p)=>sum+p.n,0), expected=points.reduce((sum,p)=>sum+p.expected,0);
  const span=step===900000?"15 menit":step/3600000+" jam";
  const scope=peak?"Semua kategori":$("#category").selectedOptions[0].textContent;
  const legend=`<div class="legend"><span><i class="teal"></i>${peak?"Rata-rata":trendNames[metricKey]}</span>${peak?'<span><i class="sky"></i>Puncak</span>':""}
    ${releases.length?`<a href="#layanan" class="amber">┃ ${releases.length} rilis</a>`:""}</div>`;
  return panel(title,legend+graph+`<div class="chartFoot"><small>${esc(scope)} · per ${span} · ${fmt(samples)}/${fmt(expected)} menit tercatat</small>${more("trend","Lihat data")}</div>
    <small>${trendNote[metricKey]} Interval kosong berarti data tidak tersedia.${data.service.historyMissed?` ${fmt(data.service.historyMissed)} pencatatan terlewat sejak proses mulai.`:""}</small>`,controls,"trend");
}
function trendTable() {
  const {points,step}=data.history.trend;
  show(trendNames[metricKey],`<p>${trendNote[metricKey]} Jam mulai dalam WIB. Tanda — berarti data tidak tersedia.</p>`+
    table(["Mulai","Menit",trendPeak()?"Rata-rata":trendNames[metricKey],trendPeak()?"Puncak":"Durasi / total","Rilis"],
      [...points].reverse().map(p=>tr([date(p.at),p.n+"/"+p.expected,trendFormat(p[metricKey],p.overflow),
        trendPeak()?trendFormat(p[metricKey+"Max"]):fmt(p.timed)+" / "+fmt(p.total),
        (data.service.releases??[]).filter(e=>e.result==="success" && e.at>=p.at && e.at<p.at+step).map(e=>esc(e.to)).join(", ")])).join("")));
}
const releaseSteps={check:"Pemeriksaan",backup:"Backup",merge:"Sinkronisasi Git",validate:"Validasi paket",install:"Instalasi",restart:"Restart layanan"};
const transitions={start:"Proses dimulai",online:"WhatsApp terhubung",offline:"Koneksi terputus",recovered:"Koneksi pulih"};
const version=v=>v==="unknown"?"Tidak diketahui":esc(v);
function deploymentRows(events) {
  return events.map(e=>`<div class="backupEvent"><span><b>${version(e.from)} → ${version(e.to)}</b><small>${date(e.at)} WIB</small></span>
    <span>${e.result==="success"?chip("Terpasang","teal"):chip("Gagal","red")+`<small>${releaseSteps[e.step]}</small>`+
      (e.rollback==="restored"?chip("Versi lama pulih","teal"):e.rollback==="failed"?chip("Periksa rollback","red"):"")}</span></div>`).join("");
}
function processRows(events) {
  return events.map(e=>row(`${transitions[e.state]}<small>${date(e.at)} WIB</small>`,version(e.build))).join("");
}
function deployments() {
  const {build,releases}=data.service, events=data.history?.events;
  const last=releases?.find(e=>e.result==="success");
  const mismatch=last && build && build!=="unknown" && build!==last.to;
  return panel("Riwayat rilis",row("Versi aktif · heartbeat",build?version(build):"Belum terkonfirmasi")+
    (mismatch?'<p class="amber">Versi aktif berbeda dari rilis terakhir.</p>':"")+
    (releases?.length?deploymentRows(releases.slice(0,4)):empty("Belum ada catatan update yang valid."))+
    '<small>Terpasang berarti layanan aktif menurut systemd. Versi proses mengikuti heartbeat terbaru.</small>',
    releases?.length?more("deploy","Lihat semua"):"")+
    panel("Aktivitas proses",events?.length?processRows(events.slice(0,5)):empty("Belum ada aktivitas tercatat."),
      events?.length?more("events","Lihat semua"):"");
}

function summary() {
  const points=data.series??[];
  const sum=k=>data.series?points.reduce((n,p)=>n+p[k],0):null;
  const total=sum("total"),ok=sum("ok"),bad=sum("failed");
  const cards=[
    card("Total perintah","command","sky",fmt(total),"",fmt(ok)+" berhasil",points.map(p=>p.total)),
    card("Tingkat sukses","ok","teal",total?fmt(ok/total*100,1)+"%":"—","","Dari semua perintah",points.map(p=>p.total?p.ok/p.total*100:0)),
    card("Latensi P95","clock","purple",fmt(data.p95),data.p95!=null?"ms":"","Rata-rata "+fmt(data.mean)+" ms",points.map(p=>p.p95)),
    card("Insiden","insiden","red",fmt(bad),"",fmt(data.issues?.open)+" kelompok terbuka",points.map(p=>p.failed)),
  ].join("");
  const plot=total?'<div class="chart"></div>':empty(data.series?"Belum ada perintah pada periode ini.":"Telemetri belum tersedia.");
  const legend='<div class="legend"><span><i class="teal"></i> Berhasil</span><span><i class="red"></i> Gagal</span></div>';
  const foot=`<div class="chartFoot"><small>Ditolak<strong>${fmt(sum("denied"))}</strong></small><small>Alert global<strong>${fmt(data.alerts)}</strong></small>
    ${total?more("series","Lihat data"):""}</div>`;
  return `<div class="cards">${cards}</div><div class="grid">${panel("Aktivitas perintah",plot+foot,legend)}${resources()}
    ${trendPanel()}
    ${panel("Insiden terbuka terbanyak",data.issues?issueRows(data.issues.rows,true):empty("Jurnal insiden belum tersedia."),link("insiden","Lihat semua"))}
    ${panel("Perintah teratas",ranking(),data.top.length?more("top","Lihat semua"):"")}</div>`;
}
const backupSources={manual:"Manual",weekly:"Mingguan",check:"Pemeriksaan",update:"Pra-update",unknown:"Sumber tidak tercatat"};
const backupSteps={snapshot:"Pembuatan arsip",verify:"Verifikasi lokal",publish:"Penerbitan arsip",
  no_rclone:"rclone tidak tersedia",config_read:"Akses baca konfigurasi",config_write:"Izin pembaruan konfigurasi",
  list:"Daftar tujuan Drive",no_remote:"Tujuan belum terdaftar",upload:"Transfer ke Drive"};
function backupResult(result,at) {
  if (result==="pending" && data.now-at>120000) return chip("Hasil belum diterima","amber");
  return chip(...({
    "local-failure":["Lokal gagal","red"],failed:["Drive gagal","red"],uploaded:["Terunggah","teal"],
    pending:["Menunggu Drive","amber"],skipped:["Drive dilewati","amber"],
  }[result]??["Belum tercatat","muted"]));
}
function since(at) {
  if (!at) return "Belum tercatat";
  const min=Math.max(0,Math.floor((data.now-at)/60000));
  const age=min<1?"Baru saja":min<60?min+" menit lalu":min<1440?Math.floor(min/60)+" jam lalu":Math.floor(min/1440)+" hari lalu";
  return `${age}<small>${date(at)}</small>`;
}
function backupHistory(events) {
  return events.map(e=>`<div class="backupEvent"><span><b>${backupSources[e.source]}</b><small>${date(e.at)}</small></span>
    <span>${backupResult(e.result,e.at)}${e.step?`<small>${backupSteps[e.step]}</small>`:""}</span></div>`).join("");
}
function backupPanel(b) {
  if (!b) return panel("Backup",empty("Belum ada laporan backup yang valid."));
  const proof=ok=>ok==null?"Belum ada bukti":chip(ok?"Lulus":"Gagal",ok?"teal":"red");
  const snap=b.snapshot, history=b.monitor?.history, weekly=b.monitor?.weekly, latest=history?.[0];
  const result=b.failed?"local-failure":snap?.drive;
  const stale=at=>at && data.now-at>7*86400000+3600000;
  const schedule=!weekly?"Belum ada catatan mingguan":b.weeklyOverdue?chip("Terlambat","red"):backupResult(weekly.result,weekly.at);
  const warning=b.weeklyOverdue?"Belum ada percobaan mingguan setelah 7 hari dan toleransi 1 jam.":
    stale(b.lastUploadAt)?"Unggahan Drive terakhir lebih dari seminggu lalu.":
    stale(snap?.verifiedAt)?"Verifikasi lokal terakhir lebih dari seminggu lalu.":"";
  return panel("Backup",`<div class="backupMonitor">
    ${warning?`<p class="note">${warning}</p>`:""}
    ${row("Percobaan terakhir",(latest?backupSources[latest.source]+" · ":"")+date(b.updatedAt))}
    ${latest?.step?row("Tahap bermasalah",backupSteps[latest.step]):""}
    ${row("Lokal terverifikasi",since(snap?.verifiedAt)+(snap?`<small>${size(snap.size)}</small>`:""))}
    ${row("Unggahan Drive terakhir yang berhasil",since(b.lastUploadAt))}
    ${row("Jadwal mingguan",schedule+(weekly?`<small>${date(weekly.at)}</small>`:""))}
    ${row("Salinan Drive cocok",proof(b.check?.matched))}
    ${row("Uji pemulihan sementara",b.check?.matched===false?"Dilewati":proof(b.check?.restored))}
    ${b.check?row("Pemeriksaan unggahan terakhir",date(b.check.checkedAt)):""}
    ${row("Cermin Telegram",snap?.telegram?backupResult(snap.telegram,b.updatedAt):"Belum terhubung")}
    <p class="muted">Laporan skrip lokal. Unggahan berhasil berarti rclone selesai. Pemeriksaan salinan dan pemulihan perlu bukti terpisah.</p>
    ${history?more("history","Riwayat backup ("+history.length+")"):""}
  </div>`,backupResult(result,b.updatedAt));
}
const jobTypes={general:"Umum",media:"Media",downloader:"Unduhan",ai:"AI",group:"Grup",owner:"Owner",tools:"Alat"};
const laneLabels={Text:"Kirim teks",Media:"Kirim media","Sticker (ringan)":"Stiker ringan"};
let queueObserver,queueRequest,queueTimer,queueExpiry,queueInfo,queueUntil=0,queueVisible=false;
const waitAge=r=>!r.queued?"—":r.oldestMs<1000?"< 1 dtk":r.oldestMs<60000?fmt(Math.floor(r.oldestMs/1000))+" dtk":
  r.oldestMs<3600000?fmt(Math.floor(r.oldestMs/60000))+" mnt":fmt(r.oldestMs/3600000,1)+" jam";
function queueRows(rows,heading,label) {
  if (!rows.length) return "";
  return `<div class="queueLabels"><small>${heading}</small><small>Berjalan</small><small>Menunggu</small><small>Terlama</small></div>`+rows.map(r=>`<div class="queueRow"><strong>${esc(label(r))}</strong>
    ${metric("Berjalan",fmt(r.running))}${metric("Menunggu",fmt(r.queued))}${metric("Terlama",esc(waitAge(r)))}</div>`).join("");
}
function queueBody() {
  const q=queueInfo;
  const stamp=q?.at?date(q.at,{day:"numeric",month:"short",hour:"2-digit",minute:"2-digit",second:"2-digit"})+" WIB":"";
  if (!q) return empty(paused?"Pembaruan dijeda.":"Memuat antrean…");
  if (q.status!=="fresh" || Date.now()>=queueUntil) {
    const message=q.status==="missing"?"Sampel belum tersedia untuk proses ini.":q.status==="error"?"Antrean tidak dapat dimuat.":
      "Sampel kedaluwarsa. Jumlah pekerjaan saat ini belum diketahui.";
    return `<div class="queueStamp">${chip("Data tidak tersedia","amber")}<small>${stamp}</small></div><p class="muted">${message}</p>`;
  }
  const active=q.lanes.filter(r=>r.running || r.queued);
  const sum=key=>q.jobs.reduce((n,r)=>n+r[key],0);
  const oldest=Math.max(0,...q.jobs.map(r=>r.oldestMs));
  const guard=q.guard;
  const activity=active.length || q.jobs.length || guard?.running;
  return `<div class="queueStamp">${chip(paused?"Dijeda":activity?"Ada aktivitas":"Lengang",paused?"amber":activity?"teal":"muted")}
      <small>Sampel ${stamp}</small></div>
    <div class="queueTotals">${metric("Berjalan",fmt(sum("running")))}${metric("Menunggu",fmt(sum("queued")))}
      ${metric("Tunggu terlama",esc(waitAge({queued:sum("queued"),oldestMs:oldest})))}</div>
    ${guard ? `<div class="queueStamp">${chip("Resource Guard · "+guard.level,guard.level==="Normal"?"teal":"amber")}
        <small>${esc(guard.reason)} · ${fmt(guard.running)} aktif · batas ${fmt(guard.slots)} pekerjaan berat</small></div>
      <small>${fmt(guard.changes)} perubahan tingkat · ${fmt(guard.limited)} ditolak atau kedaluwarsa sejak bot dimulai.</small>` : ""}
    ${queueRows(q.jobs,"Permintaan · tahap",r=>jobTypes[r.category]+" · "+r.stage)}
    <small>Setiap permintaan bertiket dihitung sekali. Giliran pengiriman teks dan media terlihat di jalur aktif.</small>
    <div class="queueStamp"><h3>Jalur aktif</h3><small>${active.length} dari ${q.lanes.length} jalur</small></div>
    ${queueRows(active,"Jalur",r=>laneLabels[r.name]??r.name)}
    <small>${activity?"Satu permintaan dapat memakai beberapa jalur. Pencarian bersama memakai satu slot.":"Tidak ada pekerjaan terpantau saat sampel diambil."}</small>`;
}
function stopQueues() {
  clearTimeout(queueTimer);
  queueRequest?.abort();
  queueRequest=undefined;
}
function mountQueues() {
  queueObserver?.disconnect();
  stopQueues();
  clearTimeout(queueExpiry);
  queueVisible=false;
  const box=$("#queueLive");
  if (!box) { queueInfo=undefined; return; }
  queueObserver=new IntersectionObserver(entries=>{
    if (!box.isConnected) return;
    queueVisible=entries.at(-1).isIntersecting;
    if (queueVisible) pollQueues();
    else stopQueues();
  });
  queueObserver.observe(box);
}
async function pollQueues() {
  const box=$("#queueLive");
  if (!box || paused || document.hidden || !queueVisible || modal.open || !data || queueRequest) return;
  const request=queueRequest=new AbortController();
  clearTimeout(queueTimer);
  const started=Date.now();
  try {
    const result=await readDetailApi("queues",{},request);
    if (request.signal.aborted || !box.isConnected) return;
    queueInfo=result;
    queueUntil=result.status==="fresh" ? started+(result.expires-result.now) : 0;
  } catch {
    if (request.signal.aborted || !box.isConnected) return;
    queueInfo={status:"error"};
  } finally {
    if (queueRequest===request) queueRequest=undefined;
  }
  clearTimeout(queueExpiry);
  box.innerHTML=queueBody();
  const remaining=queueUntil-Date.now();
  if (queueInfo.status==="fresh" && remaining>0) {
    queueExpiry=setTimeout(()=>{ if (box.isConnected && !paused) box.innerHTML=queueBody(); },remaining+1);
    if (remaining>5000) queueTimer=setTimeout(pollQueues,5000);
  }
  // Stale or unavailable data waits for the normal 30 s refresh.
}

function servicePage() {
  const s=data.service;
  return panel("Antrean saat ini",`<div id="queueLive">${queueBody()}</div>`,"","queuePanel")+
    `<div class="split">${panel("Koneksi WhatsApp",
    row("Status",chip(...state[s.status]))+
    row("Cloudflare Tunnel",location.hostname==="bot.muhayara.my.id" ? chip("Terhubung","teal") :
      s.tunnel==="active" ? chip("Proses aktif","teal") : s.tunnel==="inactive" ? chip("Tidak aktif","red") : "—")+row("Heartbeat terakhir",date(s.heartbeat))+row("Profil browser",esc(s.profile))+
    row("Restart otomatis (systemd)",fmt(s.restarts))+row("RAM proses bot",size(s.rss))+row("Catatan terlewat",fmt(s.missed)))}
    ${resources()}${deployments()}${backupPanel(s.backup)}
    ${panel("Penyimpanan sementara",row("File di folder utama",fmt(s.temp?.files)+(s.temp?.truncated?"+":""))+
      row("Ukuran terukur",size(s.temp?.bytes))+'<p class="muted">Pengukuran mencakup hingga 1.000 entri di tingkat teratas folder sementara bot.</p>')}</div>`;
}
const cooldown = r=>r.retryAt>data.now ? chip(Math.ceil((r.retryAt-data.now)/1000)+" dtk","amber") : chip("Tanpa jeda","teal");
const metric = (label,value)=>`<span class="metric"><small>${label}</small><strong>${value}</strong></span>`;
const latency = ms=>ms==null?"—":fmt(ms)+" ms";
function providerPanel() {
  if (!data.providers?.length) return panel("Provider downloader",empty(data.service.status==="stale"?
    "Heartbeat kedaluwarsa. Menunggu pengukuran baru.":"Belum ada pengukuran dari heartbeat aktif."));
  const groups=new Map();
  data.providers.forEach((r,i)=>{
    if (!groups.has(r.platform)) groups.set(r.platform,[]);
    groups.get(r.platform).push(i);
  });
  const sections=[...groups].map(([platform,ids])=>{
    const summary=data.providerRequests?.find(r=>r.platform===platform);
    const metadata=platform==="YouTube metadata";
    return `<section class="providerGroup"><div class="providerHeading"><h3>${esc(platform)}</h3>
      ${summary?metric("Permintaan",fmt(summary.requests))+metric("Percobaan",fmt(summary.calls))+
        metric("Pakai cadangan",fmt(summary.fallback))+(metadata?"":metric("Kiriman lengkap",fmt(summary.sent))+metric("File terkirim",fmt(summary.files))):""}</div>
      ${ids.map(i=>{
        const r=data.providers[i];
        return `<button class="providerRow" data-provider="${i}"><span><b>${esc(r.provider)}</b>
          <small>${fmt(r.calls)} percobaan · ${fmt(r.fallback)} sebagai cadangan</small></span>
          ${metric("Gagal",fmt(r.failed))}${metric("Hasil",metadata?fmt(r.responses):fmt(r.results))}
          ${metric("Kiriman lengkap",metadata?"—":fmt(r.sent))}${metric("P95",latency(r.p95))}
          ${cooldown(r)}${icon("right",16)}</button>`;
      }).join("")}</section>`;
  }).join("");
  return panel("Provider downloader",`<p class="muted">Pilih provider untuk melihat tahapan dan alasan gagal. Tiap platform mencakup hingga 100 permintaan terukur, tiap jalur hingga 100 percobaan sejak restart. Kedua rentang bisa berbeda.</p>${sections}`,
    '<small>Heartbeat '+time(data.service.heartbeat)+' WIB</small>');
}
function providerDetail(r) {
  const count=r.causes?.reduce((sum,c)=>sum+c.count,0)??0;
  const causes=r.causes?.map(c=>row(esc(reasons[c.code]??c.code),fmt(c.count)+"×")).join("")??"";
  show(r.provider+" · "+r.platform,
    row("Percobaan",fmt(r.calls))+row("Sebagai cadangan",fmt(r.fallback))+
    row("P50 / P95",latency(r.p50)+" / "+latency(r.p95))+row("Cooldown saat diperbarui",cooldown(r))+
    '<p class="muted">Latensi API sampai respons JSON. Waktu yt-dlp termasuk transfer.</p>'+
    '<h3>Hasil per tahap</h3>'+row("Respons OK",fmt(r.responses))+
    (r.platform==="YouTube metadata"?"":row("URL atau file tersedia",fmt(r.results))+row("Format sesuai",fmt(r.formatted))+
      row("Format tidak lengkap",fmt(r.formatIssues))+row("Kiriman lengkap",fmt(r.sent))+
      row("Kiriman tidak lengkap",fmt(r.incomplete))+row("File terkonfirmasi",fmt(r.files)))+
    '<p class="muted">Satu permintaan dapat menghasilkan beberapa file. Hanya konfirmasi yang terkait dengan jalur ini yang dihitung. Tanda — berarti data tidak tersedia.</p>'+
    '<h3>Percobaan gagal · '+fmt(r.failed)+'</h3>'+causes+
    (r.failed>count?row("Alasan lain atau tidak tercatat",fmt(r.failed-count)+"×"):"")+
    (r.failed?"":'<p class="muted">Tidak ada kegagalan provider dalam sampel ini.</p>'));
}
function quotaPage() {
  return panel("Penggunaan API hari ini",data.quota?table(["Layanan","Permintaan","Batas harian","HTTP 429","Cooldown"],
    data.quota.map(r=>tr([names[r.key],fmt(r.calls),r.limit===0?"Tanpa batas":fmt(r.limit),fmt(r.limited),cooldown(r)])).join("")):empty("Data kuota belum tersedia."),'<small>Reset pukul 00.00 WIB</small>')+
    providerPanel()+'<p class="muted sub">Penggunaan dihitung oleh bot. Saldo resmi tersedia di akun masing-masing penyedia.</p>';
}
let analysisDays=7;
const usageDate=d=>date(d*86400000,{day:"numeric",month:"short"});
const hourLabel=h=>String(h).padStart(2,"0")+".00";
function usageChart(values,labels,color) {
  const max=Math.max(1,...values);
  return `<div class="usagePlot" aria-hidden="true">${values.map((v,i)=>{
    const h=100*v/max;
    return `<div><svg width="100%" height="100%"><rect y="${100-h}%" width="100%" height="${h}%" rx="3"
      fill="var(--${color})" opacity="${v===max?1:0.62}"/></svg><span>${labels[i]??""}</span></div>`;
  }).join("")}</div>`;
}
function usageRanks(rows,color,commands=false) {
  rows=rows.filter(r=>r.n>0);
  if (!rows.length) return empty("Belum ada data untuk periode ini.");
  return rows.slice(0,6).map(r=>`<div class="top">${commands?"<code>."+esc(r.label)+"</code>":"<span>"+esc(r.label)+"</span>"}
    ${meter(100*r.n/rows[0].n,color)}<b>${fmt(r.n)}</b></div>`).join("");
}
function analyticsPage() {
  if (data.analysisDays!==analysisDays) return empty("Memuat analitik…");
  const a=data.usage;
  if (!a) return empty("Analitik belum tersedia. Periksa versi bot dan aktivasi .wrapped.");
  const s=a.series,c=a.current;
  const range=usageDate(s[0].day)+" – "+usageDate(s.at(-1).day);
  const intro=`<p class="usageScope muted">${range} WIB · Semua kategori · Pencatatan sejak ${date(a.since,{day:"numeric",month:"long",year:"numeric"})}. Hari ini masih berjalan.</p>`;
  if(!c.total) return intro+panel("Aktivitas pengguna",empty("Belum ada perintah tercatat. Rekap mulai terisi setelah pengguna menjalankan perintah selain .wrapped."));
  const compare=k=>a.previous ? fmt(a.previous[k])+" sebelumnya" : "Periode lalu belum lengkap";
  const cards=[
    card("Pengguna aktif","people","sky",fmt(c.users),"",compare("users"),s.map(r=>r.users)),
    card("Perintah","command","purple",fmt(c.total),"",compare("total"),s.map(r=>r.total)),
    card("Tingkat sukses","ok","teal",fmt(100*c.ok/c.total,1)+"%","",fmt(c.ok)+" berhasil",s.map(r=>r.total?r.ok/r.total*100:null)),
    card("Unduhan","download","amber",fmt(c.downloads),"","Terkonfirmasi",s.map(r=>r.downloads)),
  ].join("");
  const peak=s.reduce((p,d)=>d.total>p.total?d:p);
  const hour=a.hours.indexOf(Math.max(...a.hours));
  const dates=s.map((r,i)=>i===0||i===s.length-1||(s.length>5&&i===Math.floor(s.length/2))?usageDate(r.day):"");
  const active=row("Hari ini",fmt(s.at(-1).users))+row("7 hari",fmt(a.active7))+row("30 hari",fmt(a.active30));
  const monthly=row("Bulan ini",fmt(a.month.total))+row("Bulan lalu",a.lastMonth?fmt(a.lastMonth.total):"Belum tersedia");
  return intro+`<div class="cards">${cards}</div><div class="grid usageGrid">
    ${panel("Volume harian",'<div class="usagePeak">Puncak <b>'+fmt(peak.total)+' perintah</b> · '+usageDate(peak.day)+'</div>'+
      usageChart(s.map(r=>r.total),dates,"purple"),more("daily","Lihat data"))}
    ${panel("Pengguna unik",active+'<small>Setiap pengguna dihitung sekali dalam tiap rentang WIB.</small>')}
    ${panel("Jam tersibuk",'<div class="usagePeak"><b>'+hourLabel(hour)+'–'+hourLabel(hour+1)+' WIB</b> · '+fmt(a.hours[hour])+' perintah</div>'+
      usageChart(a.hours,a.hours.map((_,i)=>i%6===0?hourLabel(i):""),"sky"),more("hourly","Lihat data"))}
    ${panel("Perintah per bulan",monthly+'<small>Bulan kalender WIB, sesuai cakupan data yang tersedia.</small>')}
    </div><div class="split usageRanks">
    ${panel("Perintah terpopuler",usageRanks(a.commands,"teal",true),more("commands","Semua perintah"))}
    ${panel("Unduhan per platform",usageRanks(a.platforms,"amber"),a.platforms.length?more("downloads","Rincian"):"")}
    </div>`+panel("Keberhasilan per kategori",a.groups.map(g=>row(esc(jobTypes[g.label]),ratio(g.ok,g.n))).join(""))+
    '<p class="muted usageScope">Angka dapat berbeda dari Ringkasan. Perintah .wrapped, aktivitas saat pencatatan dijeda, input keliru, penolakan, pembatasan dan pembatalan tidak dihitung.</p>';
}
function show(title,body) {
  $("#detail-title").textContent=title;
  $("#details").innerHTML=body;
  modal.showModal();
  modal.scrollTop=0;
}
function comparison(r) {
  const value=v=>v.incomplete ? '<span class="amber">Data tidak lengkap</span>' : v.total ? ratio(v.n,v.total)+(v.total<20?' <small class="amber">Sampel kecil</small>':"") :
    v.n ? ratio(v.n,v.total) : "Belum ada data";
  const change=(a,b)=>{
    if (!a || !b || a.incomplete || b.incomplete || a.total<20 || b.total<20) return "";
    const delta=100*(a.n/a.total-b.n/b.total);
    const trend=Math.abs(delta)<0.05?"Stabil":(delta>0?"Naik ":"Turun ")+fmt(Math.abs(delta),1)+" poin persentase";
    return row("Perubahan rasio",trend);
  };
  const period=data.days===1?"24 jam":"7 hari";
  const partial=!r.historyStart || r.historyStart>r.since-(r.until-r.since);
  const [latest,before]=r.versions;
  const comparable=before && latest.last!==before.last && r.versions.every(v=>/^[a-f0-9]{7,10}$/.test(v.build));
  const label=v=>v.build==="unknown"?"Tidak diketahui":v.build==="dev"?"Pengembangan":v.build;
  return `<h3>Frekuensi masalah ini</h3>
    <p class="muted">Kejadian kelompok ini dibagi semua permintaan .${esc(r.cmd)}. Sampel di bawah 20 permintaan masih kecil.</p>
    ${row(period+" terakhir",value(r.current))}${row(period+" sebelumnya",value(r.previous))}
    ${partial?'<p class="amber">Riwayat belum mencakup seluruh rentang perbandingan.</p>':change(r.current,r.previous)}
    <p class="muted">Periode aktif mencakup ${fmt(r.current.denied)} penolakan dan ${fmt(r.current.cancelled)} pembatalan. Keduanya tidak dihitung sebagai insiden.</p>
    <h3>Versi terakhir di jurnal</h3>
    ${r.versions.map(v=>row(esc(label(v)),value(v))).join("")}
    ${r.versions.length<2?'<p class="muted">Belum ada versi pembanding.</p>':comparable?change(latest,before):'<p class="amber">Urutan versi tidak dapat dipastikan.</p>'}
    <p class="muted">Menggunakan seluruh riwayat tersimpan, tanpa filter waktu. Perbedaan angka saja belum membuktikan penyebabnya.</p>`;
}
async function inspectIssue(id) {
  inspecting?.abort();
  const request=inspecting=new AbortController();
  show(id,empty("Memuat detail…"));
  try {
    const r=await readDetailApi("issue",{id},request);
    if (!request.signal.aborted && modal.open) {
      if (r) incident(r);
      else $("#details").innerHTML=empty("Insiden tidak tersedia dalam periode ini. Perbarui daftar.");
    }
  } catch {
    if (!request.signal.aborted && modal.open) {
      $("#details").innerHTML=empty("Detail tidak dapat dimuat. Perbarui dashboard atau masuk kembali.");
    }
  }
}
modal.onclose=()=>{ inspecting?.abort(); if (route()==="layanan") pollQueues(); };
$("#details").onclick=async e=>{
  const btn=e.target.closest("[data-copy]");
  if (!btn) return;
  try { await navigator.clipboard.writeText(".errors "+btn.dataset.copy); btn.textContent="Tersalin"; }
  catch { btn.textContent="Salin manual dari teks di samping"; }
};
function incident(r) {
  show(`${r.id} · .${r.cmd}`,row("Status",r.resolved?"Selesai":"Terbuka")+row("Kode tercatat",esc(r.code))+
    row("Tahap",esc(r.stage))+row("Provider",esc(r.provider))+row("Kejadian",fmt(r.n)+"×")+row("Terakhir",date(r.last))+row("Pertama dalam periode",date(r.first))+
    `<h3>Saran pemeriksaan</h3><p>${esc(r.guidance??"Periksa tahap terakhir dan status layanan terkait.")}</p><div class="issueInfo">DM Owner <code>.errors ${r.id}</code><button class="primary" data-copy="${r.id}">Salin</button></div>${comparison(r)}<h3>Kejadian terakhir</h3>`+
    r.events.map(e=>{
      const d=e.detail;
      return `<div class="event">${date(e.at)} · ${esc(e.outcome)} · build ${esc(e.build)}${d?`
      <div class="line">${fmt(d.ms)} ms · RAM ${fmt(d.rss)} MiB · Konfirmasi ${fmt(d.confirmed)}/${fmt(d.expected)}</div>
      ${d.stages.map(s=>row(esc(s.label),fmt(s.ms)+" ms")).join("")}
      ${d.omitted?`<p class="muted">${fmt(d.omitted)} percobaan awal tidak ditampilkan.</p>`:""}
      ${d.attempts.map(a=>row(esc(a.provider)+(a.fallback?" · cadangan":""),esc(a.code)+" · "+fmt(a.ms)+" ms")).join("")}`:""}</div>`;
    }).join(""));
}
main.onpointermove=main.onpointerdown=e=>{
  const svg=e.target.closest(".trendChart svg");
  if (!svg) return;
  const rect=svg.getBoundingClientRect(), points=data.history.trend.points;
  const i=Math.max(0,Math.min(points.length-1,Math.floor((e.clientX-rect.left)*points.length/rect.width)));
  svg.querySelector(".cursor").setAttribute("x",i);
  $(".trendReading").innerHTML=trendReading(points[i]);
};
main.onclick=e=>{
  if (e.target.dataset.range) { historyDays=Number(e.target.dataset.range); update(); return; }
  const id=e.target.closest("[data-issue]")?.dataset.issue, action=e.target.closest("[data-action]")?.dataset.action;
  if (id && route()==="ringkasan") {
    filters={...initialFilters(),status:"open"};
    pendingIssue=id; location.hash="insiden"; return;
  }
  if (id) inspectIssue(id);
  if (action==="reset") { filters=initialFilters(); loadIssues(); }
  const step=e.target.closest("[data-step]")?.dataset.step;
  if (step) { filters.page+=Number(step); loadIssues(); $("#issues").scrollIntoView({block:"start"}); }
  if (data.usage) {
    const a=data.usage;
    if (action==="daily") show("Aktivitas harian",table(["Tanggal","Pengguna","Perintah","Berhasil","Unduhan"],
      a.series.map(r=>tr([usageDate(r.day),fmt(r.users),fmt(r.total),fmt(r.ok),fmt(r.downloads)])).join("")));
    if (action==="hourly") show("Aktivitas per jam",table(["Jam WIB","Perintah"],a.hours.map((n,h)=>tr([hourLabel(h),fmt(n)])).join("")));
    if (action==="commands") show("Semua perintah yang digunakan",table(["Perintah","Jumlah"],a.commands.map(r=>tr(["."+esc(r.label),fmt(r.n)])).join("")));
    if (action==="downloads") show("Unduhan terkonfirmasi",table(["Platform","Periode ini","Sebelumnya"],a.platforms.map(r=>tr([esc(r.label),fmt(r.n),r.previous===null?"—":fmt(r.previous)])).join("")));
  }
  if (action==="trend") trendTable();
  if (action==="deploy") show("Riwayat rilis",deploymentRows(data.service.releases));
  if (action==="events") show("Aktivitas proses",processRows(data.history.events));
  if (action==="history") show("Riwayat backup",'<p class="muted">Maksimal 12 percobaan terakhir · WIB. Drive gagal atau dilewati berarti arsip lokal sudah terverifikasi.</p>'+backupHistory(data.service.backup.monitor.history));
  const provider=e.target.closest("[data-provider]")?.dataset.provider;
  if (provider!==undefined) providerDetail(data.providers[Number(provider)]);
  if (action==="top") show("10 perintah teratas",table(["Perintah","Jumlah"],data.top.map(([cmd,n])=>tr(["."+esc(cmd),fmt(n)])).join("")));
  if (action==="series") show("Aktivitas perintah",`<p>Interval ${data.days===1?1:6} jam WIB. Gagal mencakup hasil parsial, antrean penuh dan kiriman tanpa konfirmasi. Total juga mencakup input keliru, pembatalan dan pembatasan.</p>`+
    table(["Mulai","Total","Berhasil","Gagal","Ditolak","P95"],data.series.map(p=>tr([date(p.at),fmt(p.total),fmt(p.ok),fmt(p.failed),fmt(p.denied),p.p95==null?"—":fmt(p.p95)+" ms"])).join("")));
};
$("#close").onclick=()=>modal.close();
main.onsubmit=e=>{e.preventDefault(); applyFilters(e.target,"id");};
main.onchange=e=>{
  if (e.target.id==="trendMetric") { metricKey=e.target.value; $(".trend").outerHTML=trendPanel(); $("#trendMetric").focus({preventScroll:true}); }
  if (e.target.matches("#issueForm select")) applyFilters(e.target.form,e.target.name);
};
function navigate() {
  const page=route();
  $("h1").textContent=pages[page];
  document.title=pages[page]+" · Muhayara.Kai";
  $("#analysisRange").hidden=page!=="analitik";
  $("#filters").hidden=!["ringkasan","insiden"].includes(page);
  for (const a of document.querySelectorAll("nav a")) {
    if (a.hash==="#"+page) a.setAttribute("aria-current","page");
    else a.removeAttribute("aria-current");
  }
}
function render() {
  chartObserver?.disconnect();
  const page=route(),s=data.service;
  $("#stamp").innerHTML=esc(s.name)+"<b>·</b>Diperbarui "+date(data.now,{hour:"2-digit",minute:"2-digit",second:"2-digit"})+" WIB";
  document.title=s.name+" · "+pages[page]+" · Muhayara.Kai";
  $("#status").innerHTML=chip(...state[s.status]);
  const notes=[];
  if (!$("#filters").hidden) {
    if (data.source==="audit") notes.push("Jurnal tidak tersedia. Hanya perintah dalam audit yang dihitung.");
    if (data.sampled) notes.push("Audit dibatasi ke 20.000 perintah terbaru sebelum filter kategori. Grafik historis memakai pengukuran terpisah.");
    if (s.missed) notes.push(fmt(s.missed)+" catatan terlewat sejak restart.");
  }

  const views={
    ringkasan:summary,layanan:servicePage,kuota:quotaPage,
    insiden:()=>`<div id="issues" aria-live="polite">${empty(data.issues?"Memuat insiden…":"Jurnal insiden belum tersedia.")}</div>`,
    analitik:analyticsPage,
  };
  main.innerHTML=notes.map(n=>`<p class="note">${n}</p>`).join("")+views[page]();
  mountQueues();
  listing?.abort();
  if ($("#issues") && data.issues) {
    loadIssues();
    if (pendingIssue) inspectIssue(pendingIssue);
  }
  pendingIssue=null;
  if ($(".chart")) {
    chartObserver=new ResizeObserver(entries=>drawChart(entries[0].target));
    chartObserver.observe($(".chart"));
  }
}
async function update() {
  loading?.abort();
  const request=loading=new AbortController();
  $("#refresh").disabled=true;
  main.setAttribute("aria-busy","true");
  const timeout=setTimeout(()=>request.abort(),12000);
  try {
    const r=await fetch(`/api/snapshot?days=${days}&history=${historyDays}&category=${$("#category").value}${route()==="analitik"?"&analytics="+analysisDays:""}`,{
      signal:request.signal,headers:token?{Authorization:"Bearer "+token}:{},cache:"no-store",redirect:"error",
    });
    if (request!==loading) return;
    if (r.status===403 || (r.status===401 && location.hostname==="bot.muhayara.my.id")) throw new Error();
    if (r.status===401) {
      stopQueues(); queueInfo=undefined;
      data=null; main.replaceChildren(); $("#auth").hidden=false;
      $("#stamp").textContent="Token diperlukan"; $("#status").replaceChildren();
      $("#error").hidden=!token; $("#error").textContent="Token tidak diterima.";
      token=""; $("#auth input").focus(); return;
    }
    if (!r.ok) throw new Error();
    const result=await r.json();
    if (request!==loading) return;
    if (data && (data.days!==result.days || data.category!==result.category)) filters=initialFilters();
    data=result;
    $("#auth").hidden=$("#error").hidden=true;
    render();
  } catch {
    if (request!==loading) return;
    const remote=location.hostname==="bot.muhayara.my.id";
    if (remote) {
      stopQueues(); queueInfo=undefined;
      data=null; main.replaceChildren(); modal.close(); $("#details").replaceChildren();
      $("#auth").hidden=true;
    }
    $("#error").textContent=remote ? "Koneksi atau sesi Access terputus. Muat ulang halaman untuk masuk kembali." :
      "Data tidak dapat diperbarui. Periksa layanan dashboard dan coba lagi.";
    $("#error").hidden=false;
    $("#status").innerHTML=chip("Koneksi terputus","red");
    if (!data) $("#stamp").textContent="Belum ada data";
    if (data && (days!==data.days || $("#category").value!==data.category)) {
      $("#category").value=data.category;
      setDays(data.days);
    }
    if (data) historyDays=data.historyDays;
  } finally {
    clearTimeout(timeout);
    if (request===loading) { $("#refresh").disabled=false; main.setAttribute("aria-busy","false"); }
  }
}
function setDays(n) {
  historyDays=days=n;
  for (const b of document.querySelectorAll("[data-days]")) b.setAttribute("aria-pressed",String(Number(b.dataset.days)===days));
}
function live() {
  const label=paused?"Lanjutkan pembaruan otomatis":"Jeda pembaruan otomatis dashboard dan antrean";
  $("#live").title=label;
  $("#live").setAttribute("aria-label",label);
  $("#live").innerHTML=`<span class="dot ${paused?"amber":"teal"}"></span>${paused?"Dijeda":"Otomatis"}<span>${icon(paused?"play":"pause",14)}</span>`;
}
function theme(light) {
  document.documentElement.classList.toggle("light",light);
  $("#theme").innerHTML=icon(light?"moon":"sun",21);
  $("#theme").title="Gunakan tema "+(light?"gelap":"terang");
  $("#theme").setAttribute("aria-label",$("#theme").title);
}
$("nav").innerHTML=Object.entries(pages).map(([key,title])=>`<a href="#${key}">${icon(key)}${title}</a>`).join("");
$(".select").insertAdjacentHTML("afterbegin",icon("filter",17));
$(".select").insertAdjacentHTML("beforeend",icon("down",15));
$("#close").innerHTML=icon("close");
$("#refresh").innerHTML=icon("refresh",17);
$("#readonly").innerHTML=icon("lock",14)+" Hanya baca";
$("#auth").onsubmit=e=>{e.preventDefault();token=$("#auth input").value;$("#auth").reset();update()};
$("#theme").onclick=()=>{
  const light=!document.documentElement.classList.contains("light");
  theme(light);
  try { localStorage.setItem("theme",light?"light":"dark"); } catch {}
};
try { theme(localStorage.getItem("theme")==="light"); } catch { theme(false); }
$("#live").onclick=()=>{
  paused=!paused;
  live();
  if (paused) {
    stopQueues();
    if ($("#queueLive")) $("#queueLive").innerHTML=queueBody();
  } else update();
};
$("#category").onchange=update;
$("#refresh").onclick=update;
$(".segment").onclick=e=>{if(e.target.dataset.days){setDays(Number(e.target.dataset.days));update()}};
$("#analysisRange").onclick=e=>{
  if (!e.target.dataset.period) return;
  analysisDays=Number(e.target.dataset.period);
  for (const b of document.querySelectorAll("[data-period]")) b.setAttribute("aria-pressed",String(Number(b.dataset.period)===analysisDays));
  if(data) render();
  update();
};
window.onhashchange=()=>{modal.close();navigate();if(data){render();if(route()==="analitik")update();}window.scrollTo(0,0)};
function auto() {
  if (!paused && !document.hidden && !modal.open && $("#auth").hidden && !main.contains(document.activeElement)) update();
}
document.addEventListener("visibilitychange",()=>{
  if (document.hidden) stopQueues();
  else if (main.contains(document.activeElement)) pollQueues();
  else auto();
});
setInterval(auto,30000);
navigate(); live(); update();
