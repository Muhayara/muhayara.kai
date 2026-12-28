import { analytics } from "./analytics.js";
import { trends, lifecycle } from "./trends.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { command, num, openIssues, issueDetail, issuePage, type IssueFilter, type IssueScope } from "./issues.js";
import { attempt, categories, readStatus, regular, services, type Category } from "./status.js";

function query<T>(path: string, read: (db: DatabaseSync) => T) {
  return attempt(() => {
    regular(path);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA cache_size=-768; PRAGMA busy_timeout=40; PRAGMA temp_store=MEMORY; BEGIN");
      return read(db);
    } finally { db.close(); }
  });
}

export function readIssues(root: string, scope: IssueScope, input: IssueFilter | string) {
  if (!attempt(() => lstatSync(join(root, "diagnostics")).isDirectory())) return null;
  return query(join(root, "diagnostics", "incidents.db"), db =>
    typeof input === "string" ? issueDetail(db, scope, input) : issuePage(db, scope, input));
}

export function windowFor(days: number, now: number) {
  const span = days * 86400000, until = (Math.floor(now / 60000) + 1) * 60000;
  const since = until - span, step = days === 1 ? 3600000 : 21600000;
  const series = Array.from({ length: span / step }, (_, i) => ({
    at: since + i * step, total: 0, ok: 0, failed: 0, denied: 0, p95: null as number | null,
  }));
  return { since, until, step, series };
}

type Point = ReturnType<typeof windowFor>["series"][number];
function tally(p: Point, outcome: string, n: number) {
  p.total += n;
  if (["ok","fallback"].includes(outcome)) p.ok += n;
  if (["failed","partial","unconfirmed","full"].includes(outcome)) p.failed += n;
  if (outcome === "denied") p.denied += n;
}
function p95(values: number[]) {
  return values.sort((a,b) => a-b)[Math.ceil(values.length * .95) - 1] ?? null;
}

export function dashboardSnapshot(root: string, production: boolean, days: number, category: Category, now = Date.now(), historyDays = days, analysisDays?: 7 | 30) {
  const status = readStatus(root, production, now);
  const history = status.hasDiagnostics ? query(join(root,"diagnostics","performance.db"), db => ({
    events:attempt(()=>lifecycle(db,now)), trend:attempt(()=>trends(db,historyDays,category,now)),
  })) : null;
  const { since, until, series, step } = windowFor(days, now);
  const known = new Map(Object.entries(status.categories));
  const main = join(root, "bot.db");
  const day = new Date(now + 7 * 3600000).toISOString().slice(0,10);
  const usage = analysisDays ? query(main, db => analytics(db, now, analysisDays)) : undefined;
  const quota = query(main, db => services.map(key => {
    const row = db.prepare("SELECT attempts,limited,retry_at,day FROM api_usage WHERE service=?").get(key);
    return { key, limit: status.limits?.[key], calls: row?.day === day ? num(row.attempts) : 0,
      limited: row?.day === day ? num(row.limited) : 0, retryAt: num(row?.retry_at) };
  }));
  // Only extract numeric measurements and registered names. Never select actors, arguments or raw audit details.
  const audit = query(main, db => {
    const durations: number[][] = series.map(() => []);
    const fallback = series.map(p => ({ ...p }));
    const names = new Map<string, number>();
    let sampled = 0;
    const sql = `SELECT ts_ms,substr(target,2,34) cmd,status,
      json_extract(detail_json,'$.category') category,json_extract(detail_json,'$.durationMs') ms,
      json_extract(detail_json,'$.outcome') outcome FROM audit_logs
      WHERE ts_ms>=? AND ts_ms<? AND action='COMMAND' AND json_valid(detail_json)
      ORDER BY ts_ms DESC LIMIT 20001`;
    for (const r of db.prepare(sql).iterate(since, until)) {
      if (++sampled > 20000) break;
      const cmd = command(r.cmd);
      if (categories.includes(r.category as Category)) known.set(cmd, r.category as Category);
      if (category !== "all" && category !== r.category) continue;
      const i = Math.floor((Number(r.ts_ms) - since) / step);
      if (typeof r.ms === "number") durations[i]!.push(num(r.ms));
      tally(fallback[i]!, String(r.outcome ?? r.status), 1);
      names.set(cmd, (names.get(cmd) ?? 0) + 1);
    }
    const values = durations.flat();
    return { fallback, names, durations, bounded: sampled > 20000,
      mean: values.length ? Math.round(values.reduce((a,b) => a+b,0) / values.length) : null, p95: p95(values) };
  });
  const alerts = query(main, db => num(db.prepare("SELECT count(*) n FROM audit_logs WHERE ts_ms>=? AND ts_ms<? AND severity='alert'").get(since,until)?.n));
  const filter = category === "all" ? null : JSON.stringify([...known].filter(([,c]) => c === category).map(([cmd]) => cmd));
  const scope = { since, until, filter };
  const journal = status.hasDiagnostics && query(join(root,"diagnostics","incidents.db"), db => {
    const names = new Map<string, number>();
    for (const r of db.prepare("SELECT at,cmd,outcome,n FROM counts WHERE at>=? AND at<?").iterate(since, until)) {
      const cmd = command(r.cmd);
      if (category !== "all" && known.get(cmd) !== category) continue;
      tally(series[Math.floor((Number(r.at)-since)/step)]!, String(r.outcome), num(r.n));
      names.set(cmd, (names.get(cmd) ?? 0) + num(r.n));
    }
    return { names, issues: attempt(() => openIssues(db, scope, names)) };
  });
  const points = journal ? series : audit?.fallback;
  if (audit) points?.forEach((p,i) => { p.p95 = p95(audit.durations[i]!); });
  const top = [...(journal ? journal.names : audit?.names ?? [])].sort((a,b) => b[1]-a[1]).slice(0,10);
  return { scope, data: { now, days, usage, analysisDays, category, historyDays, history, service: status.service, providers: status.providers, providerRequests: status.providerRequests,
    quota, alerts, top, series: points, issues: journal ? journal.issues : null, source: journal ? "journal" : audit ? "audit" : null,
    mean: audit?.mean, p95: audit?.p95, sampled: audit?.bounded } };
}

export function snapshot(...args: Parameters<typeof dashboardSnapshot>) {
  return dashboardSnapshot(...args).data;
}
