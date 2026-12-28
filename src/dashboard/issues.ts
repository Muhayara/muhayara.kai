import type { DatabaseSync } from "node:sqlite";
import { guidance, safeCode } from "../services/health/incidents.js";
import { outcomes, phases, safeProvider } from "../services/health/command-trace.js";
import { attempt } from "./status.js";

export const command = (name: unknown) => typeof name === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(name) && !/\d{6}/.test(name) ? name : "unknown";
export const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const build = (value: unknown) => typeof value === "string" && /^(dev|[a-f0-9]{7,10})$/.test(value) ? value : "unknown";
const pageSize = 20;
export type IssueScope = { cutoff: number; since: number; until: number; filter: string | null };
export type IssueFilter = {
  status: "all" | "open" | "done"; sort: "impact" | "latest"; page: number;
  id?: string; cmd?: string; provider?: string; code?: string;
};

function details(raw: string) {
  return attempt(() => {
    const d = JSON.parse(raw);
    return {
      ms: num(d.ms), rss: num(d.rss), confirmed: num(d.confirmed), expected: num(d.expected),
      stages: Object.entries(phases).flatMap(([key, label]) => typeof d.stages?.[key] === "number"
        ? [{ label, ms: num(d.stages[key]) }] : []),
      omitted: num(d.omitted) + (Array.isArray(d.attempts) ? Math.max(0, d.attempts.length - 8) : 0),
      attempts: Array.isArray(d.attempts) ? d.attempts.slice(-8).map((a: Record<string, unknown>) => ({
        provider: safeProvider(String(a.provider)), code: safeCode(String(a.code)), ms: num(a.ms), fallback: a.fallback === true,
      })) : [],
    };
  });
}

// The group/time index lets us count events without reading trace JSON.
const grouped = `SELECT g.id,g.cmd,g.stage,g.provider,g.code,g.resolved,count(*) n,min(e.at) first,max(e.at) last
  FROM groups_ g CROSS JOIN events e ON e.gid=g.id
  WHERE e.at>=? AND e.at<? AND (? IS NULL OR g.cmd IN (SELECT value FROM json_each(?)))`;
const impact = "n DESC,last DESC,g.id DESC";
function group(r: Record<string, unknown>) {
  const key = String(r.stage);
  return {
    id: "E" + num(r.id).toString(36).toUpperCase().padStart(3, "0"),
    cmd: command(r.cmd), provider: safeProvider(String(r.provider)), code: safeCode(String(r.code)),
    stage: Object.hasOwn(phases, key) ? phases[key as keyof typeof phases] : "command",
    n: num(r.n), first: num(r.first), last: num(r.last), resolved: r.resolved === 1,
  };
}

export function openIssues(db: DatabaseSync, { since, until, filter }: IssueScope, totals: Map<string, number>) {
  const rows = db.prepare(`SELECT *,count(*) OVER () AS opened FROM (
    ${grouped} AND g.resolved=0 GROUP BY g.id
  ) ORDER BY n DESC,last DESC,id DESC LIMIT 3`).all(since, until, filter, filter);
  return { open: num(rows[0]?.opened), rows: rows.map(r => ({ ...group(r), total: totals.get(command(r.cmd)) ?? 0 })) };
}

export function issuePage(db: DatabaseSync, { since, until, filter }: IssueScope, f: IssueFilter) {
  const commands = new Set<string>(), providers = new Set<string>(), codes = new Set<string>();
  const rows: ReturnType<typeof group>[] = [];
  const order = f.sort === "impact" ? impact : "last DESC,g.id DESC";
  const groups = db.prepare(`${grouped} GROUP BY g.id ORDER BY ${order}`);
  // One pass keeps filter options independent of the page and bounds the rows retained.
  let matched = 0, open = 0;
  const offset = (f.page - 1) * pageSize;
  for (const r of groups.iterate(since, until, filter, filter)) {
    const item = group(r);
    commands.add(item.cmd);
    providers.add(item.provider);
    codes.add(item.code);
    if (!item.resolved) open++;
    if ((f.status !== "all" && item.resolved !== (f.status === "done")) ||
        (f.id && item.id !== f.id) || (f.cmd && item.cmd !== f.cmd) ||
        (f.provider && item.provider !== f.provider) || (f.code && item.code !== f.code)) continue;
    if (matched >= offset && rows.length < pageSize) rows.push(item);
    matched++;
  }
  const totals = new Map<string, number>();
  if (rows.length) {
    const sql = "SELECT cmd,sum(n) total FROM counts WHERE at>=? AND at<? AND cmd IN (SELECT value FROM json_each(?)) GROUP BY cmd";
    for (const r of db.prepare(sql).iterate(since, until, JSON.stringify(rows.map(r => r.cmd)))) totals.set(command(r.cmd), num(r.total));
  }
  return {
    open, matched, page: f.page, pageSize,
    commands: [...commands].sort(), providers: [...providers].sort(), codes: [...codes].sort(),
    rows: rows.map(r => ({ ...r, total: totals.get(r.cmd) ?? 0 })),
  };
}

export function issueDetail(db: DatabaseSync, { since, until, filter, cutoff }: IssueScope, id: string) {
  const gid = parseInt(id.slice(1), 36);
  const raw = db.prepare(`${grouped} AND g.id=? GROUP BY g.id`).get(since, until, filter, filter, gid);
  if (!raw) return null;
  const item = group(raw);
  if (item.id !== id) return null;
  const events = db.prepare(`SELECT at,build,outcome,substr(detail,1,8192) detail FROM events
    WHERE gid=? AND at>=? AND at<? ORDER BY at DESC,rowid DESC LIMIT 3`).all(gid, since, until).map(e => ({
      at: num(e.at), build: build(e.build),
      outcome: Object.hasOwn(outcomes, String(e.outcome)) ? outcomes[e.outcome as keyof typeof outcomes] : "—",
      detail: details(String(e.detail)),
    }));
  // Match .errors: one final outcome per command, regardless of provider retries.
  // Pruning can remove trace rows earlier than the matching minute buckets.
  const bad = "sum(CASE WHEN outcome IN ('failed','full','partial','unconfirmed') THEN n ELSE 0 END)";
  const traced = "SELECT count(*) FROM groups_ g JOIN events e ON e.gid=g.id WHERE g.cmd=c.cmd";
  const period = db.prepare(`SELECT sum(n) total,
      sum(CASE WHEN outcome='cancelled' THEN n ELSE 0 END) cancelled,
      sum(CASE WHEN outcome='denied' THEN n ELSE 0 END) denied,
      (SELECT count(*) FROM events WHERE gid=? AND at>=? AND at<?) n,
      ${bad} AS expected, (${traced} AND e.at>=? AND e.at<?) AS actual
    FROM counts c WHERE cmd=? AND at>=? AND at<?`);
  const compare = (from: number, to: number) => {
    const r = period.get(gid, from, to, from, to, item.cmd, from, to)!;
    return { incomplete: num(r.actual) !== num(r.expected), n: num(r.n), total: num(r.total), cancelled: num(r.cancelled), denied: num(r.denied) };
  };
  const previous = since - (until - since);
  const minuteCutoff = Math.floor(cutoff / 60000) * 60000;
  const oldest = db.prepare("SELECT min(at) at FROM counts WHERE at>=?").get(minuteCutoff);
  // Build comparison covers retained history, including a new version with zero incidents.
  const versions = db.prepare(`SELECT build,sum(n) total,max(at) last,
      ${bad} AS expected, (${traced} AND e.build=c.build AND e.at>=?) AS actual,
      (SELECT count(*) FROM events WHERE gid=? AND build=c.build AND at>=?) n
    FROM counts c WHERE cmd=? AND at>=? GROUP BY build ORDER BY last DESC,build DESC LIMIT 2`)
    .all(cutoff, gid, cutoff, item.cmd, minuteCutoff).map(r => ({ build: build(r.build), incomplete: num(r.actual) !== num(r.expected), n: num(r.n), total: num(r.total), last: num(r.last) }));
  return { ...item, guidance: guidance[item.code], events, current: compare(since, until),
    previous: compare(previous, since), historyStart: num(oldest?.at), since, until, versions };
}
