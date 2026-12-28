import type { DatabaseSync } from "node:sqlite";
import { dayMs, platformName, wibDay } from "../services/wrapped.js";
import { categories } from "./status.js";
import { command, num } from "./issues.js";

// Read aggregates in one SQLite snapshot. Never return an actor, room or individual timeline.
export function analytics(db: DatabaseSync, now: number, days: 7 | 30) {
  const since = num(db.prepare("SELECT since FROM wrapped_meta WHERE id=1").get()?.since);
  if (!since || since > now) throw Error("Waktu mulai tidak tersedia.");
  const today = wibDay(now), first = wibDay(since);
  const start = today - days + 1;
  const summary = (from: number, to: number) => {
    const r = db.prepare(`SELECT count(DISTINCT actor) users, sum(n) FILTER (WHERE cmd!='') total, sum(ok) ok,
      sum(CASE WHEN platform!='' THEN n ELSE 0 END) downloads
      FROM wrapped_counts WHERE day BETWEEN ? AND ?`).get(from,to)!;
    return { users:num(r.users), total:num(r.total), ok:num(r.ok), downloads:num(r.downloads) };
  };
  const current = summary(start,today);
  const previous = since <= (start-days)*dayMs-7*3600000 ? summary(start-days,start-1) : null;
  const series = Array.from({length:today-Math.max(first,start)+1},(_,i) => ({
    day:Math.max(first,start)+i, users:0, total:0, ok:0, downloads:0,
  }));
  for (const r of db.prepare(`SELECT day,count(DISTINCT actor) users,sum(n) FILTER (WHERE cmd!='') total,sum(ok) ok,
      sum(CASE WHEN platform!='' THEN n ELSE 0 END) downloads FROM wrapped_counts
      WHERE day BETWEEN ? AND ? GROUP BY day`).iterate(start,today)) {
    const point = series[num(r.day)-series[0]!.day];
    if (point) Object.assign(point,{users:num(r.users),total:num(r.total),ok:num(r.ok),downloads:num(r.downloads)});
  }
  const hours = Array<number>(24).fill(0);
  for (const r of db.prepare("SELECT hour,sum(n) n FROM wrapped_counts WHERE day BETWEEN ? AND ? AND cmd!='' GROUP BY hour").iterate(start,today)) {
    if (Number.isInteger(r.hour) && Number(r.hour)>=0 && Number(r.hour)<24) hours[Number(r.hour)] = num(r.n);
  }
  const commands = db.prepare(`SELECT cmd,sum(n) n FROM wrapped_counts WHERE day BETWEEN ? AND ? AND cmd!=''
    GROUP BY cmd ORDER BY n DESC,cmd LIMIT 128`).all(start,today)
    .map(r => ({label:command(r.cmd),n:num(r.n)}));
  const groups = db.prepare(`SELECT category,sum(n) n,sum(ok) ok FROM wrapped_counts WHERE day BETWEEN ? AND ? AND cmd!=''
    GROUP BY category ORDER BY n DESC,category LIMIT 8`).all(start,today)
    .filter(r=>categories.some(c=>c!=="all" && c===r.category))
    .map(r=>({label:String(r.category),n:num(r.n),ok:num(r.ok)}));
  const platforms = db.prepare(`SELECT platform, sum(CASE WHEN day>=? THEN n ELSE 0 END) AS uses,
      sum(CASE WHEN day<? THEN n ELSE 0 END) AS prior FROM wrapped_counts
    WHERE day BETWEEN ? AND ? AND platform!='' GROUP BY platform ORDER BY uses DESC,platform LIMIT 20`)
    .all(start,start,previous ? start-days : start,today)
    .map(r=>({label:platformName(String(r.platform)),n:num(r.uses),previous:previous ? num(r.prior) : null}))
    .filter(r=>r.label);
  const date = new Date(today*dayMs);
  const month = Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),1)/dayMs;
  const lastMonth = Date.UTC(date.getUTCFullYear(),date.getUTCMonth()-1,1)/dayMs;
  return {
    days, since, current, previous, series, hours, commands, groups, platforms,
    active7:days===7 ? current.users : summary(today-6,today).users,
    active30:days===30 ? current.users : summary(today-29,today).users,
    month:summary(month,today), lastMonth:first<month ? summary(lastMonth,month-1) : null,
  };
}
