"use strict";
const $ = selector => document.querySelector(selector);
const icons = {
  ringkasan:"M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  insiden:"M10.3 4a2 2 0 0 1 3.4 0L22 18a2 2 0 0 1-1.7 3H3.7A2 2 0 0 1 2 18zM12 9v4m0 4h.01",
  layanan:"M5 3h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2V5q0-2 2-2zm0 11h14q2 0 2 2v3q0 2-2 2H5q-2 0-2-2v-3q0-2 2-2zM7 6.5h.01M7 17.5h.01",
  kuota:"M3 18a10 10 0 1 1 18 0M12 14l5-5M12 14h.1",
  indeks:"M2.5 7a2 2 0 0 1 2-2H9l2 2h8.5a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2z",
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
const pages = { ringkasan:"Ringkasan", insiden:"Insiden", layanan:"Layanan", kuota:"Kuota & API", indeks:"Indeks" };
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
let data, token="", days=1, paused=false, loading, query="", issueFilter="all", chartObserver;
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
function issueRows(short) {
  if (!data.issues) return empty("Jurnal insiden belum tersedia.");
  const items=data.issues.rows.filter(r=>short || issueFilter==="all" || (issueFilter==="done")===r.resolved);
  if (!items.length) return empty("Tidak ada insiden untuk filter ini.");
  return `<div class="table"><table><thead><tr><th>Perintah</th><th>Penyebab</th><th class="hideSmall">Provider</th>
    <th class="hideSmall">Jumlah</th>${short?"":"<th>Status</th>"}<th>Terakhir</th><th></th></tr></thead><tbody>`+
    items.slice(0,short?5:100).map(r=>`<tr class="click" data-issue="${r.id}"><td><button class="command" aria-label="Detail ${r.id}, .${esc(r.cmd)}">.${esc(r.cmd)}</button></td>
    <td><span class="chip ${r.code==="http_429"?"amber":r.resolved?"muted":"red"}">${esc(reasons[r.code]??r.code)}</span></td>
    <td class="hideSmall muted">${esc(r.provider)}</td><td class="hideSmall">${fmt(r.n)}×</td>
    ${short?"":`<td>${r.resolved?chip("Selesai","teal"):chip("Terbuka","amber")}</td>`}
    <td class="muted">${data.now-r.last<86400000?time(r.last):date(r.last)}</td><td>${icon("right",15)}</td></tr>`).join("")+"</tbody></table></div>";
}
function summary() {
  const points=data.series??[];
  const sum=k=>data.series?points.reduce((n,p)=>n+p[k],0):null;
  const total=sum("total"),ok=sum("ok"),bad=sum("failed");
  const cards=[
    card("Total perintah","command","sky",fmt(total),"",fmt(ok)+" berhasil",points.map(p=>p.total)),
    card("Tingkat sukses","ok","teal",total?fmt(ok/total*100,1)+"%":"—","","Dari semua perintah",points.map(p=>p.total?p.ok/p.total*100:0)),
    card("Latensi P95","clock","purple",fmt(data.p95),data.p95!=null?"ms":"","Rata-rata "+fmt(data.mean)+" ms",points.map(p=>p.p95)),
    card("Insiden","insiden","red",fmt(bad),"",fmt(data.issues?.rows.filter(r=>!r.resolved).length)+" kelompok terbuka",points.map(p=>p.failed)),
  ].join("");
  const plot=total?'<div class="chart"></div>':empty(data.series?"Belum ada perintah pada periode ini.":"Telemetri belum tersedia.");
  const legend='<div class="legend"><span><i class="teal"></i> Berhasil</span><span><i class="red"></i> Gagal</span></div>';
  const foot=`<div class="chartFoot"><small>Ditolak<strong>${fmt(sum("denied"))}</strong></small><small>Alert global<strong>${fmt(data.alerts)}</strong></small>
    ${total?more("series","Lihat data"):""}</div>`;
  return `<div class="cards">${cards}</div><div class="grid">${panel("Aktivitas perintah",plot+foot,legend)}${resources()}
    ${panel("Insiden terbaru",issueRows(true),link("insiden","Lihat semua"))}
    ${panel("Perintah teratas",ranking(),data.top.length?more("top","Lihat semua"):"")}</div>`;
}
function servicePage() {
  const s=data.service,b=s.backup,snap=b?.snapshot;
  const delivery={pending:"Menunggu",uploaded:"Berhasil",skipped:"Dilewati",failed:"Gagal"};
  const copy=value=>value?chip(delivery[value],value==="uploaded"?"teal":value==="failed"?"red":"amber"):"Belum terhubung";
  return `<div class="split">${panel("Koneksi WhatsApp",
    row("Status",chip(...state[s.status]))+
    row("Cloudflare Tunnel",location.hostname==="bot.muhayara.my.id" ? chip("Terhubung","teal") :
      s.tunnel==="active" ? chip("Proses aktif","teal") : s.tunnel==="inactive" ? chip("Tidak aktif","red") : "—")+row("Heartbeat terakhir",date(s.heartbeat))+row("Profil browser",esc(s.profile))+
    row("Restart otomatis (systemd)",fmt(s.restarts))+row("RAM proses bot",size(s.rss))+row("Catatan terlewat",fmt(s.missed)))}
    ${resources()}${panel("Backup",row("Snapshot lokal",!b?"Belum ada laporan":b.failed?chip("Gagal","red"):snap?chip("Terverifikasi","teal"):"—")+
      row("Verifikasi terakhir",date(snap?.verifiedAt))+row("Ukuran arsip",size(snap?.size))+row("Google Drive",copy(snap?.drive))+row("Cermin Telegram",copy(snap?.telegram))+
      '<p class="muted">Menurut laporan backup terakhir. Arsip dan tujuan unggahan tidak diperiksa ulang.</p>')}
    ${panel("Penyimpanan sementara",row("File di folder utama",fmt(s.temp?.files)+(s.temp?.truncated?"+":""))+
      row("Ukuran terukur",size(s.temp?.bytes))+'<p class="muted">Pengukuran mencakup hingga 1.000 entri di tingkat teratas folder sementara bot.</p>')}</div>`;
}
function quotaPage() {
  const wait = r=>r.retryAt>data.now ? chip(Math.ceil((r.retryAt-data.now)/1000)+" dtk","amber") : chip("Tanpa jeda","teal");
  return panel("Penggunaan API hari ini",data.quota?table(["Layanan","Permintaan","Batas harian","HTTP 429","Cooldown"],
    data.quota.map(r=>tr([names[r.key],fmt(r.calls),r.limit===0?"Tanpa batas":fmt(r.limit),fmt(r.limited),wait(r)])).join("")):empty("Data kuota belum tersedia."),'<small>Reset pukul 00.00 WIB</small>')+
    panel("Provider downloader",data.providers?.length?table(["Platform","Provider","Percobaan","Gagal","Cadangan","P95","Cooldown"],
      data.providers.map(r=>tr([esc(r.platform),esc(r.provider),fmt(r.calls),fmt(r.failed),fmt(r.fallback),fmt(r.p95)+" ms",wait(r)])).join("")):
      empty("Belum ada pengukuran dari heartbeat aktif."),'<small>Maksimal 100 percobaan per jalur sejak restart</small>')+
    '<p class="muted sub">Penggunaan dihitung oleh bot. Saldo resmi tersedia di akun masing-masing penyedia.</p>';
}
function indexRows() {
  const matches=data.index.filter(r=>[r.source,r.name,...r.tags].join(" ").toLowerCase().includes(query.toLowerCase().trim()));
  return matches.length?table(["Nama file","Sumber","Ukuran","Tag","Waktu"],matches.map(r=>tr([esc(r.name),esc(r.source),size(r.size),esc(r.tags.join(", ")),date(r.at)])).join("")):empty("Tidak ada file yang cocok.");
}
function show(title,body) {
  $("#detail-title").textContent=title;
  $("#details").innerHTML=body;
  modal.showModal();
  modal.scrollTop=0;
}
function incident(r) {
  show(`${r.id} · .${r.cmd}`,row("Status",r.resolved?"Selesai":"Terbuka")+row("Penyebab",esc(r.code))+
    row("Tahap",esc(r.stage))+row("Provider",esc(r.provider))+row("Kejadian",fmt(r.n)+"×")+row("Pertama dalam periode",date(r.first))+
    `<p>${esc(r.guidance??"Periksa tahap terakhir dan status layanan terkait.")}</p><h3>Kejadian terakhir</h3>`+
    r.events.map(e=>{
      const d=e.detail;
      return `<div class="event">${date(e.at)} · ${esc(e.outcome)} · build ${esc(e.build)}${d?`
      <div class="line">${fmt(d.ms)} ms · RAM ${fmt(d.rss)} MiB · Konfirmasi ${fmt(d.confirmed)}/${fmt(d.expected)}</div>
      ${d.stages.map(s=>row(esc(s.label),fmt(s.ms)+" ms")).join("")}
      ${d.attempts.map(a=>row(esc(a.provider)+(a.fallback?" · cadangan":""),esc(a.code)+" · "+fmt(a.ms)+" ms")).join("")}`:""}</div>`;
    }).join("")+`<p class="muted">Detail di DM Owner <code>.errors ${r.id}</code></p>`);
}
main.onclick=e=>{
  const id=e.target.closest("[data-issue]")?.dataset.issue, action=e.target.closest("[data-action]")?.dataset.action;
  if (id) incident(data.issues.rows.find(r=>r.id===id));
  if (action==="top") show("10 perintah teratas",table(["Perintah","Jumlah"],data.top.map(([cmd,n])=>tr(["."+esc(cmd),fmt(n)])).join("")));
  if (action==="series") show("Aktivitas perintah",`<p>Interval ${data.days===1?1:6} jam WIB. Gagal mencakup hasil parsial, antrean penuh dan kiriman tanpa konfirmasi. Total juga mencakup input keliru, pembatalan dan pembatasan.</p>`+
    table(["Mulai","Total","Berhasil","Gagal","Ditolak","P95"],data.series.map(p=>tr([date(p.at),fmt(p.total),fmt(p.ok),fmt(p.failed),fmt(p.denied),p.p95==null?"—":fmt(p.p95)+" ms"])).join("")));
};
$("#close").onclick=()=>modal.close();
main.oninput=e=>{
  if (e.target.id==="search") { query=e.target.value; $("#items").innerHTML=indexRows(); }
};
main.onchange=e=>{
  if (e.target.id==="issueFilter") { issueFilter=e.target.value; $("#issues").innerHTML=issueRows(false); }
};
function navigate() {
  const page=route();
  $("h1").textContent=pages[page];
  document.title=pages[page]+" · Muhayara.Kai";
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
    if (data.sampled) notes.push("Audit dibatasi ke 20.000 perintah terbaru.");
    if (s.missed) notes.push(fmt(s.missed)+" catatan terlewat sejak restart.");
  }
  if (page==="insiden" && data.issues?.truncated) notes.push("Menampilkan 100 kelompok insiden terbaru.");
  const views={
    ringkasan:summary,layanan:servicePage,kuota:quotaPage,
    insiden:()=>panel("Kelompok insiden",`<div id="issues">${issueRows(false)}</div>`,
      '<label class="select"><select id="issueFilter" aria-label="Status insiden"><option value="all">Semua status</option><option value="open">Terbuka</option><option value="done">Selesai</option></select>'+icon("down",16)+"</label>"),
    indeks:()=>panel("Indeks Drive & Vault",data.index?`<div id="items">${indexRows()}</div>`:empty("Indeks belum terhubung. Metadata akan muncul setelah sumber Drive atau Vault tersedia."),
      data.index?'<input type="search" placeholder="Cari nama, sumber, atau tag" aria-label="Cari metadata" id="search">':""),
  };
  main.innerHTML=notes.map(n=>`<p class="note">${n}</p>`).join("")+views[page]();
  if ($("#issueFilter")) $("#issueFilter").value=issueFilter;
  if ($("#search")) $("#search").value=query;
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
    const r=await fetch(`/api/snapshot?days=${days}&category=${$("#category").value}`,{
      signal:request.signal,headers:token?{Authorization:"Bearer "+token}:{},cache:"no-store",redirect:"error",
    });
    if (request!==loading) return;
    if (r.status===403 || (r.status===401 && location.hostname==="bot.muhayara.my.id")) throw new Error();
    if (r.status===401) {
      data=null; main.replaceChildren(); $("#auth").hidden=false;
      $("#stamp").textContent="Token diperlukan"; $("#status").replaceChildren();
      $("#error").hidden=!token; $("#error").textContent="Token tidak diterima.";
      token=""; $("#auth input").focus(); return;
    }
    if (!r.ok) throw new Error();
    const result=await r.json();
    if (request!==loading) return;
    data=result;
    $("#auth").hidden=$("#error").hidden=true;
    render();
  } catch {
    if (request!==loading) return;
    const remote=location.hostname==="bot.muhayara.my.id";
    if (remote) {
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
  } finally {
    clearTimeout(timeout);
    if (request===loading) { $("#refresh").disabled=false; main.setAttribute("aria-busy","false"); }
  }
}
function setDays(n) {
  days=n;
  for (const b of document.querySelectorAll("[data-days]")) b.setAttribute("aria-pressed",String(Number(b.dataset.days)===days));
}
function live() {
  const label=paused?"Lanjutkan pembaruan otomatis":"Jeda pembaruan otomatis setiap 30 detik";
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
$("#live").onclick=()=>{ paused=!paused; live(); if (!paused) update(); };
$("#category").onchange=update;
$("#refresh").onclick=update;
$(".segment").onclick=e=>{if(e.target.dataset.days){setDays(Number(e.target.dataset.days));update()}};
window.onhashchange=()=>{modal.close();navigate();if(data)render();window.scrollTo(0,0)};
function auto() {
  if (!paused && !document.hidden && !modal.open && $("#auth").hidden && !main.contains(document.activeElement)) update();
}
document.addEventListener("visibilitychange",auto);
setInterval(auto,30000);
navigate(); live(); update();
