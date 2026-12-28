import { retentionStart } from "../services/health/incidents.js";
import { analytics } from "./analytics.js";
import { trends, lifecycle } from "./trends.js";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { command, num, openIssues, issueDetail, issuePage, type IssueFilter, type IssueScope } from "./issues.js";
import { attempt, categories, readCategories, readStatus, regular, services, type Category } from "./status.js";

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

function rangeFor(days: number, now: number) {
  const span = days * 86400000, until = (Math.floor(now / 60000) + 1) * 60000;
  const since = until - span, step = days === 1 ? 3600000 : 21600000;
  return { since, until, step };
}

export function windowFor(days: number, now: number) {
  const { since, until, step } = rangeFor(days, now);
  const series = Array.from({ length: (until - since) / step }, (_, i) => ({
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

const auditRange = `FROM audit_logs
  WHERE ts_ms>=? AND ts_ms<? AND action='COMMAND' AND json_valid(detail_json)
    AND target IS NOT 'scheduler.reminder.deliver'
  ORDER BY ts_ms DESC`;
const commandCategory = "substr(target,2,34) cmd,json_extract(detail_json,'$.category') category";
// Never project actors, arguments or raw details into dashboard data.
export const auditSql = `SELECT ts_ms,${commandCategory},status,
  json_extract(detail_json,'$.durationMs') ms,json_extract(detail_json,'$.outcome') outcome
  ${auditRange} LIMIT 20001`;

function readAudit(db: DatabaseSync, { series, since, until, step }: ReturnType<typeof windowFor>,
  category: Category, known: Map<string, Category>) {
  const durations: number[][] = series.map(() => []);
  const fallback = series.map(p => ({ ...p }));
  const names = new Map<string, number>();
  let sampled = 0;
  for (const r of db.prepare(auditSql).iterate(since, until)) {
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
}

function scopeFor(since: number, until: number, now: number, category: Category, known: Map<string, Category>): IssueScope {
  const filter = category === "all" ? null : JSON.stringify([...known].filter(([,c]) => c === category).map(([cmd]) => cmd));
  return { since, until, filter, cutoff: retentionStart(now) };
}

// A direct link to the Error Center should not collect systemd, temp files,
// performance history, quota or analytics on a cold cache.
export function issueScope(root: string, days: number, category: Category, now: number) {
  const { since, until } = rangeFor(days, now);
  const known = new Map<string, Category>();
  if (category !== "all") {
    for (const [name, value] of Object.entries(readCategories(root))) known.set(name, value);
    query(join(root, "bot.db"), db => {
      for (const row of db.prepare(`SELECT ${commandCategory} ${auditRange} LIMIT 20000`).iterate(since,until)) {
        if (categories.includes(row.category as Category)) known.set(command(row.cmd), row.category as Category);
      }
    });
  }
  return scopeFor(since, until, now, category, known);
}

export function dashboardSnapshot(root: string, production: boolean, days: number, category: Category, now = Date.now(), historyDays = days, analysisDays?: 7 | 30) {
  const status = readStatus(root, production, now);
  const history = status.hasDiagnostics ? query(join(root,"diagnostics","performance.db"), db => ({
    events:attempt(()=>lifecycle(db,now)), trend:attempt(()=>trends(db,historyDays,category,now)),
  })) : null;
  const window = windowFor(days, now);
  const { since, until, series, step } = window;
  const known = new Map(Object.entries(status.categories));
  const main = join(root, "bot.db");
  const day = new Date(now + 7 * 3600000).toISOString().slice(0,10);
  // One consistent read transaction. A missing optional table only affects its panel.
  const panels = query(main, db => ({
    usage: analysisDays ? attempt(() => analytics(db, now, analysisDays)) : undefined,
    quota: attempt(() => {
      const statement = db.prepare("SELECT attempts,limited,retry_at,day FROM api_usage WHERE service=?");
      return services.map(key => {
        const row = statement.get(key);
        return { key, limit: status.limits?.[key], calls: row?.day === day ? num(row.attempts) : 0,
          limited: row?.day === day ? num(row.limited) : 0, retryAt: num(row?.retry_at) };
      });
    }),
    audit: attempt(() => readAudit(db, window, category, known)),
    alerts: attempt(() => num(db.prepare("SELECT count(*) n FROM audit_logs WHERE ts_ms>=? AND ts_ms<? AND severity='alert'").get(since,until)?.n)),
  }));
  const { usage, quota, audit, alerts } = panels ?? {usage:analysisDays ? null : undefined,quota:null,audit:null,alerts:null};
  const scope = scopeFor(since, until, now, category, known);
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
