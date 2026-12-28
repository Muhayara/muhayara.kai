import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { guidance, safeCode } from "../services/health/incidents.js";
import { outcomes, phases, safeProvider } from "../services/health/command-trace.js";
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

const command = (name: unknown) => typeof name === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(name) && !/\d{6}/.test(name) ? name : "unknown";
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const stageName = (key: string) => Object.hasOwn(phases, key) ? phases[key as keyof typeof phases] : "command";

function details(raw: string) {
  return attempt(() => {
    const d = JSON.parse(raw);
    return {
      ms: num(d.ms), rss: num(d.rss), confirmed: num(d.confirmed), expected: num(d.expected),
      stages: Object.entries(phases).flatMap(([key, label]) => typeof d.stages?.[key] === "number"
        ? [{ label, ms: num(d.stages[key]) }] : []),
      attempts: Array.isArray(d.attempts) ? d.attempts.slice(0, 8).map((a: Record<string, unknown>) => ({
        provider: safeProvider(String(a.provider)), code: safeCode(String(a.code)), ms: num(a.ms), fallback: a.fallback === true,
      })) : [],
    };
  });
}

function issues(db: DatabaseSync, since: number, until: number, filter: string | null) {
  const rows = db.prepare(`SELECT g.id,g.cmd,g.stage,g.provider,g.code,g.resolved,count(*) n,min(e.at) first,max(e.at) last
    FROM events e JOIN groups_ g ON g.id=e.gid WHERE e.at>=? AND e.at<?
    AND (? IS NULL OR g.cmd IN (SELECT value FROM json_each(?)))
    GROUP BY g.id ORDER BY last DESC LIMIT 101`).all(since, until, filter, filter);
  const recent = db.prepare(`SELECT at,build,outcome,substr(detail,1,8192) detail FROM events
    WHERE gid=? AND at>=? AND at<? ORDER BY at DESC,rowid DESC LIMIT 3`);
  return {
    truncated: rows.length > 100,
    rows: rows.slice(0, 100).map(row => {
      const code = safeCode(String(row.code));
      return {
        id: "E" + num(row.id).toString(36).toUpperCase().padStart(3,"0"),
        cmd: command(row.cmd), provider: safeProvider(String(row.provider)), code,
        stage: stageName(String(row.stage)), guidance: guidance[code],
        n: num(row.n), first: num(row.first), last: num(row.last), resolved: row.resolved === 1,
        events: recent.all(num(row.id), since, until).map(e => ({
          at: num(e.at), build: /^(dev|[a-f0-9]{7,10})$/.test(String(e.build)) ? String(e.build) : "—",
          outcome: Object.hasOwn(outcomes, String(e.outcome)) ? outcomes[e.outcome as keyof typeof outcomes] : "—",
          detail: details(String(e.detail)),
        })),
      };
    }),
  };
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

export function snapshot(root: string, production: boolean, days: number, category: Category, now = Date.now()) {
  const status = readStatus(root, production, now);
  const { since, until, series, step } = windowFor(days, now);
  const known = new Map(Object.entries(status.categories));
  const main = join(root, "bot.db");
  const day = new Date(now + 7 * 3600000).toISOString().slice(0,10);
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
  const journal = status.hasDiagnostics && query(join(root,"diagnostics","incidents.db"), db => {
    const names = new Map<string, number>();
    for (const r of db.prepare("SELECT at,cmd,outcome,n FROM counts WHERE at>=? AND at<?").iterate(since, until)) {
      const cmd = command(r.cmd);
      if (category !== "all" && known.get(cmd) !== category) continue;
      tally(series[Math.floor((Number(r.at)-since)/step)]!, String(r.outcome), num(r.n));
      names.set(cmd, (names.get(cmd) ?? 0) + num(r.n));
    }
    return { names, issues: attempt(() => issues(db, since, until, filter)) };
  });
  const points = journal ? series : audit?.fallback;
  if (audit) points?.forEach((p,i) => { p.p95 = p95(audit.durations[i]!); });
  const top = [...(journal ? journal.names : audit?.names ?? [])].sort((a,b) => b[1]-a[1]).slice(0,10);
  return { now, days, category, service: status.service, providers: status.providers, index: status.index,
    quota, alerts, top, series: points, issues: journal ? journal.issues : null, source: journal ? "journal" : audit ? "audit" : null,
    mean: audit?.mean, p95: audit?.p95, sampled: audit?.bounded };
}
