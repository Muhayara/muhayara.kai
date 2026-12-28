import { Wrapped } from "../wrapped.js";
import { groupAccess, GroupGrants } from "../group-access.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Logger } from "pino";
import { isGroupJid, isLidJid, isPnJid, normalizeUserJid, toPnJid } from "../../utils/jid.js";

export interface WhitelistedUserRow {
  readonly id: number;
  readonly pn: string;
  readonly lid: string | null;
  readonly note: string;
  readonly addedBy: string;
  readonly createdAt: number;
}

export interface WhitelistedGroupRow {
  readonly jid: string;
  readonly name: string;
  readonly note: string;
  readonly addedBy: string;
  readonly createdAt: number;
}

export interface BlacklistedGroupRow {
  readonly jid: string;
  readonly name: string;
  readonly addedBy: string;
  readonly createdAt: number;
}

export interface GroupModerationSettings {
  readonly antilink: boolean;
  readonly welcome: boolean;
  readonly goodbye: boolean;
  readonly muted: boolean;
  readonly welcomeText: string;
  readonly goodbyeText: string;
}

export const DEFAULT_GROUP_WELCOME_TEXT =
  "👋 Selamat datang @user di grup *@grup*!\nKetik `.help` untuk melihat menu bot.";

export const DEFAULT_GROUP_GOODBYE_TEXT =
  "👋 Selamat tinggal @user, terima kasih sudah pernah bergabung di *@grup*.";

export interface CommandStatRow {
  readonly command: string;
  readonly count: number;
  readonly lastUsedAt: number;
}

export interface DownloadStatRow {
  readonly platform: string;
  readonly count: number;
  readonly lastUsedAt: number;
}

export type AuditSeverity = "info" | "warning" | "error" | "alert";
export type AuditStatus = "ok" | "denied" | "failed" | "limited" | "blocked";

export interface AuditLogInsert {
  readonly tsMs?: number;
  readonly actorId: string;
  readonly actorName?: string;
  readonly action: string;
  readonly target?: string;
  readonly status: AuditStatus;
  readonly severity?: AuditSeverity;
  readonly detailJson?: string;
}

export interface AuditLogRow {
  readonly id: number;
  readonly tsMs: number;
  readonly actorId: string;
  readonly actorName: string;
  readonly action: string;
  readonly target: string;
  readonly status: AuditStatus;
  readonly severity: AuditSeverity;
  readonly detailJson: string;
}

const auditFields = `id, ts_ms AS tsMs, actor_id AS actorId, actor_name AS actorName,
  action, target, status, severity, detail_json AS detailJson`;

export interface AuditLogQueryFilter {
  readonly actions?: readonly string[];
  readonly statuses?: readonly AuditStatus[];
  readonly severities?: readonly AuditSeverity[];
  readonly actorQuery?: string;
  readonly sinceMs?: number;
  readonly limit?: number;
  readonly offset?: number;
}

export interface AuditSummary24h {
  readonly total: number;
  readonly byStatus: Readonly<Record<string, number>>;
  readonly bySeverity: Readonly<Record<string, number>>;
  readonly byAction: Readonly<Record<string, number>>;
}

export interface AiSessionRow {
  readonly chatId: string;
  readonly lastInteractionId: string;
  readonly model: string;
  readonly turnsCount: number;
  readonly updatedAt: number;
}

export type ReminderStatus = "pending" | "unconfirmed" | "done" | "missed" | "cancelled";

export interface ReminderRow {
  readonly id: number;
  readonly chatId: string;
  readonly userId: string;
  readonly message: string;
  readonly triggerAt: number;
  readonly status: ReminderStatus;
  readonly createdAt: number;
}

export interface DatabaseIntegrityStatus {
  readonly ok: boolean;
  readonly message: string;
  readonly journalMode: string;
  readonly dbSizeBytes: number;
  readonly walSizeBytes: number;
  readonly tableCounts: {
    readonly whitelistedUsers: number;
    readonly whitelistedGroups: number;
    readonly jidMappings: number;
    readonly commandStats: number;
    readonly downloadStats: number;
    readonly auditLogs: number;
    readonly aiSessions: number;
  };
}

export const PROFILE_NAME_PRIORITY = 30;
export const USERNAME_PRIORITY = 20;
export const CONTACT_NAME_PRIORITY = 10;

export interface ProfileNameEntry {
  readonly name: string;
  readonly priority: number;
}

const UNSAFE_ANDROID_FUSE_PREFIXES = ["/sdcard", "/storage/emulated", "/mnt/sdcard"];

export class BotDatabase {
  readonly grants = new GroupGrants();
  private readonly sqlite: DatabaseSync;
  private readonly resolvedDbPath: string | null;

  constructor(dbPath: string, logger?: Logger, private readonly dmPolicy: {
    whitelist: boolean;
    isOwner: (jid: string) => boolean;
  } = { whitelist: true, isOwner: () => false }) {
    if (dbPath !== ":memory:") {
      const resolved = path.resolve(dbPath);
      this.resolvedDbPath = resolved;
      if (UNSAFE_ANDROID_FUSE_PREFIXES.some((prefix) => resolved.startsWith(prefix))) {
        logger?.warn(
          { dbPath: resolved },
          "DB_PATH berada di partisi FUSE/sdcard Android yang dapat merusak SQLite WAL. Pindahkan ke partisi ext4/f2fs Linux!",
        );
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      this.sqlite = new DatabaseSync(resolved);
    } else {
      this.resolvedDbPath = null;
      this.sqlite = new DatabaseSync(":memory:");
    }

    this.sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);

    try {
      this.migrate();
      // Older builds could leave a whitelist alias pointing at another number.
      const conflicts = this.sqlite.prepare(`SELECT w.lid FROM whitelisted_users w
        JOIN jid_mappings m ON m.lid=w.lid WHERE w.pn<>m.pn`).all();
      if (conflicts.length) this.identityTransaction(() => {
        for (const row of conflicts) this.detachOldLid(String(row.lid));
      });
      // Older builds left already-mapped LIDs in both tables. Only visit affected owners.
      const legacy = this.sqlite.prepare(`
        SELECT lid, pn FROM jid_mappings WHERE lid IN (
          SELECT user_id FROM download_stats WHERE user_id LIKE '%@lid'
          UNION SELECT user_id FROM reminders WHERE status IN ('pending','unconfirmed') AND user_id LIKE '%@lid'
        )`).all();
      if (legacy.length) this.identityTransaction(() => {
        for (const { lid, pn } of legacy) {
          if (typeof lid === "string" && typeof pn === "string" && isLidJid(lid) && isPnJid(pn))
            this.mergeOwner(lid, pn);
        }
      });
    } catch (error) {
      this.sqlite.close();
      throw error;
    }
  }

  private wrapped?: Wrapped;
  private mappingState?: StatementSync;
  private findPn?: StatementSync;
  private findLid?: StatementSync;
  private readProfile?: StatementSync;
  private writeProfile?: StatementSync;
  public enableWrapped() {
    return this.wrapped ??= new Wrapped(this.sqlite, lid => this.getPnForLid(lid));
  }

  private migrate(): void {
    this.sqlite.exec(`
      CREATE TABLE IF NOT EXISTS jid_mappings (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_jid_mappings_pn ON jid_mappings(pn);

      CREATE TABLE IF NOT EXISTS whitelisted_users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        pn TEXT NOT NULL UNIQUE,
        lid TEXT UNIQUE,
        note TEXT NOT NULL DEFAULT '',
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS whitelisted_groups (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        settings_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS blacklisted_groups (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        added_by TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS command_stats (
        command TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_usage (
        service TEXT PRIMARY KEY,
        day TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        limited INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS api_reservations (
        request_hash TEXT PRIMARY KEY,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_api_expiry ON api_reservations(expires);

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS profile_names (
        jid TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        priority INTEGER NOT NULL DEFAULT 30,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS download_stats (
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, platform)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'info',
        detail_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(ts_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_action_status ON audit_logs(action, status, ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_action_ts ON audit_logs(action, ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_ts ON audit_logs(actor_id, ts_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_severity_ts ON audit_logs(severity, ts_ms DESC);

      CREATE TABLE IF NOT EXISTS ai_sessions (
        chat_id TEXT PRIMARY KEY,
        last_interaction_id TEXT NOT NULL,
        model TEXT NOT NULL,
        turns_count INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        message TEXT NOT NULL,
        trigger_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_reminders_status_trigger ON reminders(status, trigger_at ASC);
      CREATE INDEX IF NOT EXISTS idx_reminders_user_status ON reminders(user_id, status);
    `);

    // Additive migration. Old builds continue using the original trigger_at.
    const reminderCols = this.sqlite.prepare("PRAGMA table_info(reminders)").all();
    for (const col of ["retry_at", "retry_count"]) {
      if (!reminderCols.some(c => c.name === col))
        this.sqlite.exec(`ALTER TABLE reminders ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
    }
    if (!reminderCols.some(c => c.name === "finished_at"))
      this.sqlite.exec("ALTER TABLE reminders ADD COLUMN finished_at INTEGER");
    this.sqlite.exec(`
      CREATE INDEX IF NOT EXISTS idx_reminders_finished ON reminders(
        coalesce(finished_at, max(trigger_at, created_at)), id
      ) WHERE status IN ('done','missed','cancelled');
      CREATE INDEX IF NOT EXISTS idx_reminders_active_chat ON reminders(chat_id)
        WHERE status IN ('pending','unconfirmed');
      CREATE INDEX IF NOT EXISTS idx_profile_age ON profile_names(updated_at, jid);
      CREATE INDEX IF NOT EXISTS idx_reminders_due
      ON reminders(max(trigger_at, retry_at), id) WHERE status='pending'`);

    const groupCols = this.sqlite
      .prepare(`PRAGMA table_info(whitelisted_groups)`)
      .all() as Array<{ name?: string }>;
    if (!groupCols.some((c) => c.name === "settings_json")) {
      this.sqlite.exec(
        `ALTER TABLE whitelisted_groups ADD COLUMN settings_json TEXT NOT NULL DEFAULT '{}'`,
      );
    }

    const profileCols = this.sqlite
      .prepare(`PRAGMA table_info(profile_names)`)
      .all() as Array<{ name?: string }>;
    if (!profileCols.some((c) => c.name === "priority")) {
      this.sqlite.exec(
        `ALTER TABLE profile_names ADD COLUMN priority INTEGER NOT NULL DEFAULT 30`,
      );
    }
  }

  public quotaUsage(service: string, day: string) {
    const row = this.sqlite.prepare("SELECT * FROM api_usage WHERE service=?").get(service);
    return {
      attempts: row?.day === day ? Number(row.attempts) : 0,
      limited: row?.day === day ? Number(row.limited) : 0,
      retryAt: Number(row?.retry_at ?? 0),
    };
  }

  public hasApiReservation(hash: string, now: number) {
    return !!this.sqlite.prepare("SELECT 1 FROM api_reservations WHERE request_hash=? AND expires>?").get(hash, now);
  }

  // Commit before any network I/O. Even an unknown response may have incurred a charge.
  public reserveApi(service: string, day: string, hash: string, limit: number, now: number) {
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      this.sqlite.prepare("DELETE FROM api_reservations WHERE expires <= ?").run(now);
      const usage = this.quotaUsage(service, day);
      const blocked = usage.retryAt > now || (limit > 0 && usage.attempts >= limit);
      const reserved = !blocked && this.sqlite.prepare(
        "INSERT OR IGNORE INTO api_reservations(request_hash, expires) VALUES (?, ?)",
      ).run(hash, now + 86_400_000).changes === 1;
      if (reserved) {
        this.sqlite.prepare(`INSERT INTO api_usage(service, day, attempts, limited) VALUES (?, ?, ?, ?)
          ON CONFLICT(service) DO UPDATE SET day=excluded.day, attempts=excluded.attempts, limited=excluded.limited`)
          .run(service, day, usage.attempts + 1, usage.limited);
      }
      this.sqlite.exec("COMMIT");
      return reserved ? "reserved" : blocked ? "blocked" : "duplicate";
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
  }

  public noteApiLimit(service: string, day: string, retryAt: number) {
    this.sqlite.prepare(`INSERT INTO api_usage(service, day, limited, retry_at) VALUES (?, ?, 1, ?)
      ON CONFLICT(service) DO UPDATE SET
        attempts=CASE WHEN day=excluded.day THEN attempts ELSE 0 END,
        limited=CASE WHEN day=excluded.day THEN limited+1 ELSE 1 END,
        day=excluded.day, retry_at=max(retry_at, excluded.retry_at)`).run(service, day, retryAt);
  }

  public getSetting(key: string): string | null {
    const row = this.sqlite
      .prepare(`SELECT value FROM settings WHERE key = ? LIMIT 1`)
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  public setSetting(key: string, value: string): void {
    this.sqlite
      .prepare(
        `INSERT INTO settings (key, value)
         VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  private identityTransaction(write: () => void): void {
    this.sqlite.exec("SAVEPOINT identity_link");
    try {
      write();
      this.sqlite.exec("RELEASE identity_link");
    } catch (error) {
      this.sqlite.exec("ROLLBACK TO identity_link; RELEASE identity_link");
      throw error;
    }
  }

  private mergeOwner(lid: string, pn: string): void {
    this.sqlite.prepare(`INSERT INTO download_stats(user_id, platform, count, last_used_at)
      SELECT ?, platform, count, last_used_at FROM download_stats WHERE user_id = ?
      ON CONFLICT(user_id, platform) DO UPDATE SET
        count = download_stats.count + excluded.count,
        last_used_at = max(download_stats.last_used_at, excluded.last_used_at)`).run(pn, lid);
    this.sqlite.prepare("DELETE FROM download_stats WHERE user_id = ?").run(lid);
    // Do not move the delivery destination or reopen reminders awaiting an ACK.
    this.sqlite.prepare(`UPDATE reminders SET user_id = ?
      WHERE user_id = ? AND status IN ('pending','unconfirmed')`).run(pn, lid);
  }

  // In-flight commands can still submit a LID after the mapping was established.
  private personalOwner(userId: string): string {
    const id = normalizeUserJid(userId) ?? userId;
    return isLidJid(id) ? this.getPnForLid(id) ?? id : id;
  }

  private detachOldLid(lid: string) {
    // Retain the original phone's whitelist entry. A DM to the old alias may
    // now reach a different recipient, even if both numbers are authorized.
    this.sqlite.prepare("UPDATE whitelisted_users SET lid=NULL WHERE lid=?").run(lid);
    this.sqlite.prepare("UPDATE reminders SET status='cancelled', finished_at=? WHERE chat_id=? AND status IN ('pending','unconfirmed')").run(Date.now(), lid);
    this.clearAiSession(lid);
    this.sqlite.prepare("DELETE FROM profile_names WHERE jid=?").run(lid);
  }

  public upsertJidMapping(rawLid: string, rawPn: string): void {
    const lid = normalizeUserJid(rawLid);
    const pn = rawPn.includes("@") ? normalizeUserJid(rawPn) : toPnJid(rawPn);
    if (!isLidJid(lid) || !isPnJid(pn)) return;

    // Normalization can see the same pair for every message. Keep recency for
    // competing LIDs, but avoid a WAL write for an already synchronized pair.
    this.mappingState ??= this.sqlite.prepare(`
      SELECT m.pn,
        NOT EXISTS (SELECT 1 FROM jid_mappings j WHERE j.pn=m.pn AND j.lid!=m.lid)
        AND NOT EXISTS (SELECT 1 FROM whitelisted_users w WHERE w.pn=m.pn AND w.lid IS NOT m.lid)
        AS synced
      FROM jid_mappings m WHERE m.lid=?`);
    const existing = this.mappingState.get(lid);
    if (existing?.pn === pn && existing.synced === 1) {
      this.wrapped?.link(lid, pn);
      return;
    }
    const priorPn = existing?.pn ?? this.sqlite.prepare("SELECT pn FROM whitelisted_users WHERE lid=?").get(lid)?.pn;
    const previous = typeof priorPn === "string" && priorPn !== pn ? priorPn : null;
    this.identityTransaction(() => {
      if (previous) this.detachOldLid(lid);
      this.sqlite.prepare(`INSERT INTO jid_mappings (lid, pn, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn, updated_at = excluded.updated_at`)
        .run(lid, pn, Date.now());
      if (existing?.pn !== pn) this.mergeOwner(lid, pn);
      this.sqlite.prepare("UPDATE whitelisted_users SET lid = ? WHERE pn = ? AND (lid IS NULL OR lid != ?)")
        .run(lid, pn, lid);
      this.wrapped?.link(lid, pn);
    });
    if (previous) {
      this.grants.revoke(lid);
      this.grants.revoke(previous);
    }
  }

  public getPnForLid(rawLid: string): string | null {
    const lid = normalizeUserJid(rawLid);
    if (!isLidJid(lid)) return null;
    this.findPn ??= this.sqlite.prepare("SELECT pn FROM jid_mappings WHERE lid = ?");
    const row = this.findPn.get(lid) as { pn?: string } | undefined;
    return typeof row?.pn === "string" ? row.pn : null;
  }

  public getLidForPn(rawPn: string): string | null {
    const pn = toPnJid(rawPn);
    if (!isPnJid(pn)) return null;
    this.findLid ??= this.sqlite.prepare("SELECT lid FROM jid_mappings WHERE pn = ? ORDER BY updated_at DESC LIMIT 1");
    const row = this.findLid.get(pn) as { lid?: string } | undefined;
    return typeof row?.lid === "string" ? row.lid : null;
  }

  public addWhitelistedUser(params: {
    pn: string;
    lid?: string | null;
    note?: string;
    addedBy: string;
  }): WhitelistedUserRow {
    const pn = toPnJid(params.pn);
    if (!pn) {
      throw new Error("Nomor telepon whitelist tidak valid.");
    }
    const normalizedLid = params.lid ? normalizeUserJid(params.lid) : this.getLidForPn(pn);
    const lid = isLidJid(normalizedLid) ? normalizedLid : null;
    const current = lid && this.getPnForLid(lid);
    if (current && current !== pn) throw new Error("Pemetaan identitas berubah. Periksa nomor sebelum menambahkan akses.");
    const note = (params.note ?? "").trim();
    const now = Date.now();

    this.identityTransaction(() => {
      this.sqlite.prepare(
        `INSERT INTO whitelisted_users (pn, lid, note, added_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pn) DO UPDATE SET
           lid = COALESCE(excluded.lid, whitelisted_users.lid),
           note = CASE WHEN excluded.note != '' THEN excluded.note ELSE whitelisted_users.note END`,
      ).run(pn, lid, note, params.addedBy, now);
      if (lid) this.upsertJidMapping(lid, pn);
    });

    const saved = this.sqlite
      .prepare(
        `SELECT id, pn, lid, note, added_by AS addedBy, created_at AS createdAt
         FROM whitelisted_users WHERE pn = ? LIMIT 1`,
      )
      .get(pn) as unknown as WhitelistedUserRow;
    return saved;
  }

  public updateWhitelistedUserLid(rawPn: string, rawLid: string): void {
    const pn = toPnJid(rawPn);
    const lid = normalizeUserJid(rawLid);
    if (!pn || !isLidJid(lid)) return;

    this.upsertJidMapping(lid, pn);
  }

  public removeWhitelistedUser(pnOrDigits: string): boolean {
    const pn = toPnJid(pnOrDigits);
    if (!pn) return false;
    const revoked: string[] = [];
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const row = this.sqlite.prepare("DELETE FROM whitelisted_users WHERE pn = ? RETURNING lid").get(pn);
      if (row && this.dmPolicy.whitelist) {
        const peers = new Set([pn]);
        if (typeof row.lid === "string" && isLidJid(row.lid) && (this.getPnForLid(row.lid) ?? pn) === pn)
          peers.add(row.lid);
        for (const mapping of this.sqlite.prepare("SELECT lid FROM jid_mappings WHERE pn = ?").all(pn))
          peers.add(String(mapping.lid));
        if (![...peers].some(this.dmPolicy.isOwner)) {
          for (const peer of peers) {
            if (this.canSendDm(peer)) continue;
            this.clearAiSession(peer);
            this.sqlite.prepare("UPDATE reminders SET status='cancelled', finished_at=? WHERE chat_id=? AND status='pending'").run(Date.now(), peer);
            revoked.push(peer);
          }
        }
      }
      this.sqlite.exec("COMMIT");
      if (!row) return false;
    } catch (error) {
      this.sqlite.exec("ROLLBACK");
      throw error;
    }
    for (const peer of revoked) this.grants.revoke(peer);
    return true;
  }

  public canSendDm(peer: string): boolean {
    if (!this.dmPolicy.whitelist || this.dmPolicy.isOwner(peer)) return true;
    const lid = isLidJid(peer) ? peer : this.getLidForPn(peer);
    const pn = isLidJid(peer) ? this.getPnForLid(peer) : peer;
    return !!(pn && this.dmPolicy.isOwner(pn)) || this.isUserWhitelisted({ pn, lid });
  }

  public listWhitelistedUsers(): WhitelistedUserRow[] {
    return this.sqlite
      .prepare(
        `SELECT id, pn, lid, note, added_by AS addedBy, created_at AS createdAt
         FROM whitelisted_users ORDER BY id ASC`,
      )
      .all() as unknown as WhitelistedUserRow[];
  }

  public isUserWhitelisted(identifiers: { pn?: string | null; lid?: string | null }): boolean {
    const pn = identifiers.pn ? toPnJid(identifiers.pn) : null;
    const lid = identifiers.lid ? normalizeUserJid(identifiers.lid) : null;

    const mapped = lid && this.getPnForLid(lid);
    if (pn && mapped && mapped !== pn) return false;
    const owner = pn ?? mapped;
    return !!owner && !!this.sqlite.prepare("SELECT 1 FROM whitelisted_users WHERE pn=?").get(owner);
  }

  // --- Group Whitelist (Slice 2) ---

  public addWhitelistedGroup(params: {
    readonly jid: string;
    readonly name: string;
    readonly note?: string;
    readonly addedBy: string;
  }): WhitelistedGroupRow {
    const cleanJid = params.jid.trim();
    if (!isGroupJid(cleanJid)) {
      throw new Error("JID grup tidak valid (harus berakhiran @g.us).");
    }
    const cleanName = params.name.trim() || cleanJid;
    const cleanNote = (params.note ?? "").trim();
    const now = Date.now();

    this.sqlite
      .prepare(
        `INSERT INTO whitelisted_groups (jid, name, note, added_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET
           name = excluded.name,
           note = CASE WHEN excluded.note != '' THEN excluded.note ELSE whitelisted_groups.note END`,
      )
      .run(cleanJid, cleanName, cleanNote, params.addedBy, now);

    return this.sqlite
      .prepare(
        `SELECT jid, name, note, added_by AS addedBy, created_at AS createdAt
         FROM whitelisted_groups WHERE jid = ? LIMIT 1`,
      )
      .get(cleanJid) as unknown as WhitelistedGroupRow;
  }

  public updateWhitelistedGroupName(jid: string, name: string): void {
    const cleanJid = jid.trim();
    const cleanName = name.trim();
    if (!isGroupJid(cleanJid) || !cleanName) return;
    this.sqlite
      .prepare(`UPDATE whitelisted_groups SET name = ? WHERE jid = ? AND name != ?`)
      .run(cleanName, cleanJid, cleanName);
  }

  public listWhitelistedGroups(): WhitelistedGroupRow[] {
    return this.sqlite
      .prepare(
        `SELECT jid, name, note, added_by AS addedBy, created_at AS createdAt
         FROM whitelisted_groups ORDER BY created_at ASC, name ASC`,
      )
      .all() as unknown as WhitelistedGroupRow[];
  }

  // Scope ephemeral media to the peer and, in groups, to the current grant.
  public mediaChatKey(chatId: string): string {
    const peer = normalizeUserJid(chatId) ?? chatId;
    if (isGroupJid(peer)) {
      const current = groupAccess.getStore();
      const grant = current?.chatId === peer ? current : this.grants.capture(peer);
      return JSON.stringify([peer, grant.version]);
    }
    return isLidJid(peer) ? this.getPnForLid(peer) ?? peer : peer;
  }

  public isGroupWhitelisted(jid: string | null | undefined): boolean {
    if (!jid || !isGroupJid(jid)) return false;
    const row = this.sqlite
      .prepare(`SELECT 1 AS ok FROM whitelisted_groups WHERE jid = ? LIMIT 1`)
      .get(jid.trim()) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  private revokeGroup(jid: string): void {
    // A later re-add must not revive reminders from before revocation.
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      this.sqlite.prepare("DELETE FROM whitelisted_groups WHERE jid = ?").run(jid);
      // A temporary ENABLED_COMMANDS filter must not revive a revoked group's history.
      if (this.wrapped || this.sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='wrapped_meta'").get()) {
        this.enableWrapped().detachGroup(jid);
      }
      this.clearAiSession(jid);
      // A negative ACK arriving after re-add must not requeue an old reminder.
      this.sqlite.prepare("UPDATE reminders SET status = 'cancelled', finished_at=? WHERE chat_id = ? AND status IN ('pending', 'unconfirmed')").run(Date.now(), jid);
      this.sqlite.exec("COMMIT");
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
    this.grants.revoke(jid);
  }

  public removeWhitelistedGroup(jidOrNameQuery: string): {
    readonly removed: WhitelistedGroupRow | null;
    readonly ambiguous: readonly WhitelistedGroupRow[];
  } {
    const query = jidOrNameQuery.trim();
    if (!query) return { removed: null, ambiguous: [] };

    if (isGroupJid(query)) {
      const existing = this.sqlite
        .prepare(
          `SELECT jid, name, note, added_by AS addedBy, created_at AS createdAt
           FROM whitelisted_groups WHERE jid = ? LIMIT 1`,
        )
        .get(query) as unknown as WhitelistedGroupRow | undefined;
      if (!existing) return { removed: null, ambiguous: [] };
      this.revokeGroup(query);
      return { removed: existing, ambiguous: [] };
    }

    const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const targetNorm = norm(query);
    const all = this.listWhitelistedGroups();

    const exact = all.filter((g) => norm(g.name) === targetNorm);
    if (exact.length === 1) {
      this.revokeGroup(exact[0]!.jid);
      return { removed: exact[0]!, ambiguous: [] };
    }
    if (exact.length > 1) {
      return { removed: null, ambiguous: exact };
    }

    const partial = all.filter((g) => norm(g.name).includes(targetNorm));
    if (partial.length === 1) {
      this.revokeGroup(partial[0]!.jid);
      return { removed: partial[0]!, ambiguous: [] };
    }
    if (partial.length > 1) {
      return { removed: null, ambiguous: partial };
    }

    return { removed: null, ambiguous: [] };
  }

  public addBlacklistedGroup(params: {
    readonly jid: string;
    readonly name: string;
    readonly addedBy: string;
  }): BlacklistedGroupRow {
    const cleanJid = params.jid.trim();
    if (!isGroupJid(cleanJid)) {
      throw new Error("JID grup tidak valid (harus berakhiran @g.us).");
    }
    const cleanName = params.name.trim() || cleanJid;
    const now = Date.now();

    this.sqlite
      .prepare(
        `INSERT INTO blacklisted_groups (jid, name, added_by, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(jid) DO UPDATE SET name = excluded.name`,
      )
      .run(cleanJid, cleanName, params.addedBy, now);
    this.grants.revoke(cleanJid);

    return this.sqlite
      .prepare(
        `SELECT jid, name, added_by AS addedBy, created_at AS createdAt
         FROM blacklisted_groups WHERE jid = ? LIMIT 1`,
      )
      .get(cleanJid) as unknown as BlacklistedGroupRow;
  }

  public listBlacklistedGroups(): BlacklistedGroupRow[] {
    return this.sqlite
      .prepare(
        `SELECT jid, name, added_by AS addedBy, created_at AS createdAt
         FROM blacklisted_groups ORDER BY created_at ASC, name ASC`,
      )
      .all() as unknown as BlacklistedGroupRow[];
  }

  public isGroupBlacklisted(jid: string | null | undefined): boolean {
    if (!jid || !isGroupJid(jid)) return false;
    const row = this.sqlite
      .prepare(`SELECT 1 AS ok FROM blacklisted_groups WHERE jid = ? LIMIT 1`)
      .get(jid.trim()) as { ok?: number } | undefined;
    return row?.ok === 1;
  }

  public removeBlacklistedGroup(jidOrNameQuery: string): {
    readonly removed: BlacklistedGroupRow | null;
    readonly ambiguous: readonly BlacklistedGroupRow[];
  } {
    const query = jidOrNameQuery.trim();
    if (!query) return { removed: null, ambiguous: [] };

    if (isGroupJid(query)) {
      const existing = this.sqlite
        .prepare(
          `SELECT jid, name, added_by AS addedBy, created_at AS createdAt
           FROM blacklisted_groups WHERE jid = ? LIMIT 1`,
        )
        .get(query) as unknown as BlacklistedGroupRow | undefined;
      if (!existing) return { removed: null, ambiguous: [] };
      this.sqlite.prepare(`DELETE FROM blacklisted_groups WHERE jid = ?`).run(query);
      return { removed: existing, ambiguous: [] };
    }

    const norm = (s: string) => s.trim().replace(/\s+/g, " ").toLowerCase();
    const targetNorm = norm(query);
    const all = this.listBlacklistedGroups();

    const exact = all.filter((g) => norm(g.name) === targetNorm);
    if (exact.length === 1) {
      this.sqlite.prepare(`DELETE FROM blacklisted_groups WHERE jid = ?`).run(exact[0]!.jid);
      return { removed: exact[0]!, ambiguous: [] };
    }
    if (exact.length > 1) {
      return { removed: null, ambiguous: exact };
    }

    const partial = all.filter((g) => norm(g.name).includes(targetNorm));
    if (partial.length === 1) {
      this.sqlite.prepare(`DELETE FROM blacklisted_groups WHERE jid = ?`).run(partial[0]!.jid);
      return { removed: partial[0]!, ambiguous: [] };
    }
    if (partial.length > 1) {
      return { removed: null, ambiguous: partial };
    }

    return { removed: null, ambiguous: [] };
  }

  public getGroupSettings(groupJid: string | null | undefined): GroupModerationSettings {
    const defaults: GroupModerationSettings = {
      antilink: false,
      welcome: false,
      goodbye: false,
      muted: false,
      welcomeText: DEFAULT_GROUP_WELCOME_TEXT,
      goodbyeText: DEFAULT_GROUP_GOODBYE_TEXT,
    };
    if (!groupJid || !isGroupJid(groupJid)) {
      return defaults;
    }

    const row = this.sqlite
      .prepare(`SELECT settings_json FROM whitelisted_groups WHERE jid = ? LIMIT 1`)
      .get(groupJid.trim()) as { settings_json?: string } | undefined;

    if (!row || typeof row.settings_json !== "string" || !row.settings_json.trim()) {
      return defaults;
    }

    try {
      const parsed = JSON.parse(row.settings_json) as Record<string, unknown>;
      return {
        antilink: typeof parsed.antilink === "boolean" ? parsed.antilink : defaults.antilink,
        welcome: typeof parsed.welcome === "boolean" ? parsed.welcome : defaults.welcome,
        goodbye: typeof parsed.goodbye === "boolean" ? parsed.goodbye : defaults.goodbye,
        muted: typeof parsed.muted === "boolean" ? parsed.muted : defaults.muted,
        welcomeText:
          typeof parsed.welcomeText === "string" && parsed.welcomeText.trim().length > 0
            ? parsed.welcomeText.trim()
            : defaults.welcomeText,
        goodbyeText:
          typeof parsed.goodbyeText === "string" && parsed.goodbyeText.trim().length > 0
            ? parsed.goodbyeText.trim()
            : defaults.goodbyeText,
      };
    } catch {
      return defaults;
    }
  }

  public updateGroupSettings(
    groupJid: string,
    patch: Partial<GroupModerationSettings>,
  ): GroupModerationSettings {
    const cleanJid = groupJid.trim();
    if (!isGroupJid(cleanJid)) {
      throw new Error("JID grup tidak valid (harus berakhiran @g.us).");
    }

    const current = this.getGroupSettings(cleanJid);
    const next: GroupModerationSettings = {
      antilink: typeof patch.antilink === "boolean" ? patch.antilink : current.antilink,
      welcome: typeof patch.welcome === "boolean" ? patch.welcome : current.welcome,
      goodbye: typeof patch.goodbye === "boolean" ? patch.goodbye : current.goodbye,
      muted: typeof patch.muted === "boolean" ? patch.muted : current.muted,
      welcomeText:
        typeof patch.welcomeText === "string"
          ? patch.welcomeText.trim() || DEFAULT_GROUP_WELCOME_TEXT
          : current.welcomeText,
      goodbyeText:
        typeof patch.goodbyeText === "string"
          ? patch.goodbyeText.trim() || DEFAULT_GROUP_GOODBYE_TEXT
          : current.goodbyeText,
    };

    this.sqlite
      .prepare(`UPDATE whitelisted_groups SET settings_json = ? WHERE jid = ?`)
      .run(JSON.stringify(next), cleanJid);

    return next;
  }

  public incrementCommandStat(command: string): void {
    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO command_stats (command, count, last_used_at)
         VALUES (?, 1, ?)
         ON CONFLICT(command) DO UPDATE SET
           count = command_stats.count + 1,
           last_used_at = excluded.last_used_at`,
      )
      .run(command, now);
  }

  public getCommandStats(): CommandStatRow[] {
    return this.sqlite
      .prepare(
        `SELECT command, count, last_used_at AS lastUsedAt
         FROM command_stats ORDER BY count DESC, command ASC`,
      )
      .all() as unknown as CommandStatRow[];
  }

  public countJidMappings(): number {
    const row = this.sqlite
      .prepare(`SELECT COUNT(*) AS total FROM jid_mappings`)
      .get() as { total?: number | bigint } | undefined;
    return Number(row?.total ?? 0);
  }

  public incrementDownloadStat(userId: string, platform: string): void {
    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO download_stats (user_id, platform, count, last_used_at)
         VALUES (?, ?, 1, ?)
         ON CONFLICT(user_id, platform) DO UPDATE SET
           count = download_stats.count + 1,
           last_used_at = excluded.last_used_at`,
      )
      .run(this.personalOwner(userId), platform, now);
  }

  public getUserDownloadStats(userId: string): DownloadStatRow[] {
    return this.sqlite
      .prepare(
        `SELECT platform, count, last_used_at AS lastUsedAt
         FROM download_stats
         WHERE user_id = ?
         ORDER BY count DESC, platform ASC`,
      )
      .all(this.personalOwner(userId)) as unknown as DownloadStatRow[];
  }

  // --- AAA / RFC 5424 Audit Log Persistence ---

  public insertAuditLog(entry: AuditLogInsert): number {
    const tsMs = entry.tsMs ?? Date.now();
    const res = this.sqlite
      .prepare(
        `INSERT INTO audit_logs (ts_ms, actor_id, actor_name, action, target, status, severity, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tsMs,
        entry.actorId,
        entry.actorName ?? "",
        entry.action,
        entry.target ?? "",
        entry.status,
        entry.severity ?? "info",
        entry.detailJson ?? "{}",
      );
    return Number(res.lastInsertRowid);
  }

  private auditSelection(filter: AuditLogQueryFilter) {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter.actions && filter.actions.length > 0) {
      const placeholders = filter.actions.map(() => "?").join(", ");
      clauses.push(`action IN (${placeholders})`);
      params.push(...filter.actions);
    }

    if (filter.statuses && filter.statuses.length > 0) {
      const placeholders = filter.statuses.map(() => "?").join(", ");
      clauses.push(`status IN (${placeholders})`);
      params.push(...filter.statuses);
    }

    if (filter.severities && filter.severities.length > 0) {
      const placeholders = filter.severities.map(() => "?").join(", ");
      clauses.push(`severity IN (${placeholders})`);
      params.push(...filter.severities);
    }

    if (filter.actorQuery && filter.actorQuery.trim().length > 0) {
      const q = `%${filter.actorQuery.trim()}%`;
      clauses.push(`(actor_id LIKE ? OR actor_name LIKE ?)`);
      params.push(q, q);
    }

    if (typeof filter.sinceMs === "number" && Number.isFinite(filter.sinceMs)) {
      clauses.push(`ts_ms >= ?`);
      params.push(Math.floor(filter.sinceMs));
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const countRow = this.sqlite
      .prepare(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`)
      .get(...params) as { total?: number | bigint } | undefined;
    const total = Number(countRow?.total ?? 0);

    const limit = Math.min(Math.max(filter.limit ?? 15, 1), 5_000);
    const offset = Math.max(filter.offset ?? 0, 0);

    return { whereSql, params, total, limit, offset };
  }

  // Freeze only the selected IDs. No open cursor, long read transaction or
  // shifting OFFSET while a concurrent command adds new audit entries.
  public auditExport(filter: AuditLogQueryFilter) {
    const { whereSql, params, total, limit } = this.auditSelection(filter);
    const ids = this.sqlite.prepare(`SELECT id FROM audit_logs ${whereSql}
      ORDER BY ts_ms DESC, id DESC LIMIT ?`).all(...params, limit).map(row => Number(row.id));
    const select = this.sqlite.prepare(`SELECT ${auditFields} FROM audit_logs
      WHERE id IN (SELECT value FROM json_each(?)) ORDER BY ts_ms DESC, id DESC`);
    function* batches() {
      for (let i = 0; i < ids.length; i += 64) {
        yield select.all(JSON.stringify(ids.slice(i, i + 64))) as unknown as AuditLogRow[];
      }
    }
    return { total, batches: batches() };
  }

  public queryAuditLogs(filter: AuditLogQueryFilter = {}): {
    readonly rows: AuditLogRow[];
    readonly total: number;
  } {
    const { whereSql, params, total, limit, offset } = this.auditSelection(filter);
    const rows = this.sqlite
      .prepare(
        `SELECT ${auditFields}
         FROM audit_logs
         ${whereSql}
         ORDER BY ts_ms DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as AuditLogRow[];

    return { rows, total };
  }

  public getAuditSummary24h(sinceMs: number = Date.now() - 24 * 60 * 60 * 1000): AuditSummary24h {
    const totalRow = this.sqlite
      .prepare(`SELECT COUNT(*) AS total FROM audit_logs WHERE ts_ms >= ?`)
      .get(sinceMs) as { total?: number | bigint } | undefined;

    const statusRows = this.sqlite
      .prepare(`SELECT status, COUNT(*) AS cnt FROM audit_logs WHERE ts_ms >= ? GROUP BY status`)
      .all(sinceMs) as Array<{ status: string; cnt: number | bigint }>;

    const severityRows = this.sqlite
      .prepare(`SELECT severity, COUNT(*) AS cnt FROM audit_logs WHERE ts_ms >= ? GROUP BY severity`)
      .all(sinceMs) as Array<{ severity: string; cnt: number | bigint }>;

    const actionRows = this.sqlite
      .prepare(`SELECT CASE WHEN action='COMMAND' AND target='scheduler.reminder.deliver'
        THEN 'REMINDER' ELSE action END AS action, COUNT(*) AS cnt
        FROM audit_logs WHERE ts_ms >= ? GROUP BY 1`)
      .all(sinceMs) as Array<{ action: string; cnt: number | bigint }>;

    const byStatus: Record<string, number> = {};
    for (const r of statusRows) byStatus[r.status] = Number(r.cnt);

    const bySeverity: Record<string, number> = {};
    for (const r of severityRows) bySeverity[r.severity] = Number(r.cnt);

    const byAction: Record<string, number> = {};
    for (const r of actionRows) byAction[r.action] = Number(r.cnt);

    return {
      total: Number(totalRow?.total ?? 0),
      byStatus,
      bySeverity,
      byAction,
    };
  }

  public countRecentDeniedAttempts(actorId: string, sinceMs: number): number {
    const row = this.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM audit_logs
         WHERE actor_id = ?
           AND ts_ms >= ?
           AND (action = 'ACCESS_DENIED' OR status = 'denied')`,
      )
      .get(actorId, sinceMs) as { cnt?: number | bigint } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public purgeAuditBatch(cutoffMs: number, limit: number): number {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("Invalid audit batch size");
    // The subquery uses idx_audit_logs_ts, including when timestamps tie.
    const res = this.sqlite.prepare(`DELETE FROM audit_logs WHERE id IN (
      SELECT id FROM audit_logs WHERE ts_ms < ? ORDER BY ts_ms, id LIMIT ?
    )`).run(cutoffMs, limit);
    return Number(res.changes);
  }

  // --- AI Sessions (Gemini Interactions API) ---

  public getAiSession(chatId: string): AiSessionRow | null {
    const row = this.sqlite
      .prepare(
        `SELECT
           chat_id AS chatId,
           last_interaction_id AS lastInteractionId,
           model,
           turns_count AS turnsCount,
           updated_at AS updatedAt
         FROM ai_sessions
         WHERE chat_id = ?
         LIMIT 1`,
      )
      .get(chatId) as unknown as AiSessionRow | undefined;
    return row ?? null;
  }

  public upsertAiSession(params: {
    readonly chatId: string;
    readonly lastInteractionId: string;
    readonly model: string;
  }): AiSessionRow {
    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO ai_sessions (chat_id, last_interaction_id, model, turns_count, updated_at)
         VALUES (?, ?, ?, 1, ?)
         ON CONFLICT(chat_id) DO UPDATE SET
           last_interaction_id = excluded.last_interaction_id,
           model = excluded.model,
           turns_count = ai_sessions.turns_count + 1,
           updated_at = excluded.updated_at`,
      )
      .run(params.chatId, params.lastInteractionId, params.model, now);

    return this.getAiSession(params.chatId)!;
  }

  public clearAiSession(chatId: string): boolean {
    const res = this.sqlite.prepare(`DELETE FROM ai_sessions WHERE chat_id = ?`).run(chatId);
    return Number(res.changes) > 0;
  }

  public purgeStaleAiSessions(maxAgeMs: number = 7 * 24 * 60 * 60 * 1000): number {
    const cutoff = Date.now() - maxAgeMs;
    const res = this.sqlite.prepare(`DELETE FROM ai_sessions WHERE updated_at < ?`).run(cutoff);
    return Number(res.changes);
  }

  // --- Reminders (Slice 4 Scheduler) ---

  public createReminder(params: {
    readonly chatId: string;
    readonly userId: string;
    readonly message: string;
    readonly triggerAt: number;
    readonly createdAt?: number;
  }): ReminderRow {
    const createdAt = params.createdAt ?? Date.now();
    const res = this.sqlite
      .prepare(
        `INSERT INTO reminders (chat_id, user_id, message, trigger_at, status, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        params.chatId,
        this.personalOwner(params.userId),
        params.message.trim(),
        Math.floor(params.triggerAt),
        createdAt,
      );

    const id = Number(res.lastInsertRowid);
    return this.sqlite
      .prepare(
        `SELECT
           id,
           chat_id AS chatId,
           user_id AS userId,
           message,
           trigger_at AS triggerAt,
           status,
           created_at AS createdAt
         FROM reminders
         WHERE id = ?
         LIMIT 1`,
      )
      .get(id) as unknown as ReminderRow;
  }

  public countPendingRemindersForUser(userId: string): number {
    const row = this.sqlite
      .prepare(`SELECT COUNT(*) AS cnt FROM reminders WHERE user_id = ? AND status = 'pending'`)
      .get(this.personalOwner(userId)) as { cnt?: number | bigint } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listPendingRemindersForUser(userId: string, chatId?: string): ReminderRow[] {
    if (chatId) {
      return this.sqlite
        .prepare(
          `SELECT
             id,
             chat_id AS chatId,
             user_id AS userId,
             message,
             trigger_at AS triggerAt,
             status,
             created_at AS createdAt
           FROM reminders
           WHERE user_id = ? AND chat_id = ? AND status = 'pending'
           ORDER BY trigger_at ASC`,
        )
        .all(this.personalOwner(userId), chatId) as unknown as ReminderRow[];
    }
    return this.sqlite
      .prepare(
        `SELECT
           id,
           chat_id AS chatId,
           user_id AS userId,
           message,
           trigger_at AS triggerAt,
           status,
           created_at AS createdAt
         FROM reminders
         WHERE user_id = ? AND status = 'pending'
         ORDER BY trigger_at ASC`,
      )
      .all(this.personalOwner(userId)) as unknown as ReminderRow[];
  }

  public nextReminderAfter(nowMs: number): number | undefined {
    const row = this.sqlite.prepare(`SELECT max(trigger_at,retry_at) trigger_at FROM reminders WHERE status='pending'
      AND max(trigger_at,retry_at) > ? ORDER BY max(trigger_at,retry_at), id LIMIT 1`).get(nowMs);
    return row ? Number(row.trigger_at) : undefined;
  }

  public listDuePendingReminders(nowMs: number = Date.now(), limit: number = 25): ReminderRow[] {
    return this.sqlite
      .prepare(
        `SELECT
           id,
           chat_id AS chatId,
           user_id AS userId,
           message,
           trigger_at AS triggerAt,
           status,
           created_at AS createdAt
         FROM reminders
         WHERE status = 'pending' AND max(trigger_at,retry_at) <= ?
         ORDER BY max(trigger_at,retry_at), id
         LIMIT ?`,
      )
      .all(Math.floor(nowMs), limit) as unknown as ReminderRow[];
  }

  public isReminderPending(id: number): boolean {
    return !!this.sqlite.prepare("SELECT 1 FROM reminders WHERE id = ? AND status = 'pending'").get(id);
  }

  public updateReminderStatus(id: number, status: "cancelled" | "missed" | "unconfirmed"): boolean {
    const res = this.sqlite
      .prepare(`UPDATE reminders SET status = ?, finished_at = ? WHERE id = ? AND status = 'pending'`)
      .run(status, status === "unconfirmed" ? null : Date.now(), id);
    return Number(res.changes) > 0;
  }

  // Only an explicit negative ACK may schedule another attempt. Never move
  // trigger_at, which controls the original deadline and the late notice.
  public retryRejectedReminder(id: number, now: number, expiresAt: number): boolean {
    return this.sqlite.prepare(`UPDATE reminders SET status='pending',
      retry_at=min(?, ? + CASE retry_count WHEN 0 THEN 15000 WHEN 1 THEN 30000 ELSE 60000 END),
      retry_count=retry_count+1 WHERE id=? AND status='unconfirmed'`)
      .run(expiresAt, now, id).changes === 1;
  }

  public settleReminder(id: number, status: "done" | "pending" | "cancelled"): boolean {
    return this.sqlite.prepare("UPDATE reminders SET status = ?, finished_at = ? WHERE id = ? AND status = 'unconfirmed'")
      .run(status, status === "pending" ? null : Date.now(), id).changes === 1;
  }

  public cancelReminderById(id: number, userId: string, scope: { group?: string; owner?: boolean } = {}): boolean {
    // Combine permission and pending state in one update, including the race with claim().
    const result = this.sqlite.prepare(`
      UPDATE reminders SET status = 'cancelled', finished_at = ?
      WHERE id = ? AND status = 'pending'
        AND (? IS NULL OR chat_id = ?)
        AND (user_id = ? OR ? = 1)
    `).run(Date.now(), id, scope.group ?? null, scope.group ?? null, this.personalOwner(userId), scope.owner && !scope.group ? 1 : 0);
    return result.changes === 1;
  }

  // Each next() does bounded work. Never hold a transaction or live cursor
  // over the yield. Older releases did not record the time of completion.
  public *purgeInactiveData(now: number): Generator<void> {
    const day = 86_400_000;
    // The generic status index would sort every remaining row on each batch.
    const purge = this.sqlite.prepare(`DELETE FROM reminders WHERE id IN (
      SELECT id FROM reminders INDEXED BY idx_reminders_finished
      WHERE status IN ('done','missed','cancelled')
        AND coalesce(finished_at, max(trigger_at, created_at)) < ?
      ORDER BY coalesce(finished_at, max(trigger_at, created_at)), id LIMIT 250
    )`);
    while (purge.run(now - 30 * day).changes === 250) yield;

    // Seek past protected profiles as well, even if the oldest page is all Owners.
    const cutoff = now - 180 * day;
    const page = this.sqlite.prepare(`SELECT jid, updated_at FROM profile_names
      WHERE updated_at < ? AND (updated_at, jid) > (?, ?) ORDER BY updated_at, jid LIMIT 100`);
    const protectedPeer = this.sqlite.prepare(`WITH peers(jid) AS (
        VALUES (?), (?) UNION ALL SELECT lid FROM jid_mappings WHERE pn=?
      )
      SELECT 1 FROM peers p WHERE
        EXISTS (SELECT 1 FROM whitelisted_users WHERE pn=p.jid OR lid=p.jid)
        OR EXISTS (SELECT 1 FROM whitelisted_groups WHERE jid=p.jid)
        OR EXISTS (SELECT 1 FROM ai_sessions WHERE chat_id=p.jid)
        OR EXISTS (SELECT 1 FROM reminders WHERE user_id=p.jid AND status IN ('pending','unconfirmed'))
        OR EXISTS (SELECT 1 FROM reminders WHERE chat_id=p.jid AND status IN ('pending','unconfirmed'))
      LIMIT 1`);
    const remove = this.sqlite.prepare(`DELETE FROM profile_names
      WHERE updated_at < ? AND jid IN (SELECT value FROM json_each(?))`);
    let at = 0, last = "";
    for (;;) {
      const rows = page.all(cutoff, at, last);
      const expired: string[] = [];
      for (const row of rows) {
        at = Number(row.updated_at);
        last = String(row.jid);
        const pn = this.personalOwner(last);
        if (this.dmPolicy.isOwner(last) || (last !== pn && this.dmPolicy.isOwner(pn))) continue;
        if (!protectedPeer.get(last, pn, pn)) expired.push(last);
      }
      if (expired.length) remove.run(cutoff, JSON.stringify(expired));
      if (rows.length < 100) return;
      yield;
    }
  }

  // --- Operational Integrity & Telemetry ---

  private countRowsInTable(
    tableName:
      | "whitelisted_users"
      | "whitelisted_groups"
      | "jid_mappings"
      | "command_stats"
      | "download_stats"
      | "audit_logs"
      | "ai_sessions",
  ): number {
    const row = this.sqlite
      .prepare(`SELECT COUNT(*) AS total FROM ${tableName}`)
      .get() as { total?: number | bigint } | undefined;
    return Number(row?.total ?? 0);
  }

  public checkIntegrity(): DatabaseIntegrityStatus {
    let ok = false;
    let message = "unknown";
    let journalMode = "unknown";

    try {
      const qc = this.sqlite.prepare(`PRAGMA quick_check(1)`).get() as Record<string, unknown> | undefined;
      const val = qc ? String(Object.values(qc)[0] ?? "") : "";
      ok = val.toLowerCase() === "ok";
      message = val || "empty";
    } catch (err) {
      ok = false;
      message = err instanceof Error ? err.message : String(err);
    }

    try {
      const jm = this.sqlite.prepare(`PRAGMA journal_mode`).get() as Record<string, unknown> | undefined;
      journalMode = jm ? String(Object.values(jm)[0] ?? "unknown") : "unknown";
    } catch {
      journalMode = "error";
    }

    return {
      ok,
      message,
      journalMode,
      ...this.fileSizes(),
      tableCounts: {
        whitelistedUsers: this.countRowsInTable("whitelisted_users"),
        whitelistedGroups: this.countRowsInTable("whitelisted_groups"),
        jidMappings: this.countRowsInTable("jid_mappings"),
        commandStats: this.countRowsInTable("command_stats"),
        downloadStats: this.countRowsInTable("download_stats"),
        auditLogs: this.countRowsInTable("audit_logs"),
        aiSessions: this.countRowsInTable("ai_sessions"),
      },
    };
  }

  public fileSizes() {
    const size = (suffix: string) => {
      if (!this.resolvedDbPath) return 0;
      try { return fs.statSync(this.resolvedDbPath + suffix).size; }
      catch { return 0; }
    };
    return { dbSizeBytes: size(""), walSizeBytes: size("-wal") };
  }

  public upsertProfileName(
    rawJid: string | null | undefined,
    rawName: string | null | undefined,
    options?: { readonly priority?: number; readonly overwrite?: boolean },
  ): void {
    const priority = options?.priority ?? (options?.overwrite === false ? CONTACT_NAME_PRIORITY : PROFILE_NAME_PRIORITY);
    this.upsertProfileNames([rawJid], rawName, priority);
  }

  public upsertProfileNames(
    rawJids: readonly (string | null | undefined)[],
    rawName: string | null | undefined,
    priority: number,
  ): void {
    const name = (rawName ?? "").trim().slice(0, 64);
    if (!name) return;
    // Jangan simpan deretan angka/nomor mentah atau JID mentah sebagai nama
    if (/^\+?\d{7,}$/.test(name.replace(/[\s-]/g, ""))) return;
    if (name.includes("@s.whatsapp.net") || name.includes("@lid") || name.includes("@g.us")) return;

    const jids = new Set<string>();
    for (const raw of rawJids) {
      const jid = normalizeUserJid(raw);
      if (!jid || jids.has(jid)) continue;
      jids.add(jid);
      const alt = isLidJid(jid) ? this.getPnForLid(jid) : this.getLidForPn(jid);
      if (alt) jids.add(alt);
    }
    const now = Date.now();
    const read = this.profileReader();
    for (const jid of jids) {
      // Avoid even beginning a write transaction for repeated messages.
      // Touch an unchanged name at most daily so active profiles don't expire.
      const old = read.get(jid);
      if (old && (Number(old.priority) > priority ||
          (old.priority === priority && old.name === name && Number(old.updatedAt) > now - 86_400_000))) continue;
      this.writeProfile ??= this.sqlite.prepare(`INSERT INTO profile_names (jid, name, priority, updated_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(jid) DO UPDATE SET
          name=excluded.name, priority=excluded.priority, updated_at=excluded.updated_at
        WHERE excluded.priority >= profile_names.priority`);
      this.writeProfile.run(jid, name, priority, now);
    }
  }

  private profileReader() {
    return this.readProfile ??= this.sqlite.prepare(
      "SELECT name, priority, updated_at AS updatedAt FROM profile_names WHERE jid = ?",
    );
  }

  public getProfileNameEntry(rawJid: string | null | undefined): ProfileNameEntry | null {
    const jid = normalizeUserJid(rawJid);
    if (!jid) return null;

    const selectStmt = this.profileReader();
    const direct = selectStmt.get(jid) as
      | { name: string; priority: number; updatedAt: number }
      | undefined;

    // Cross-lookup antara LID <-> PN agar selalu memilih sumber dengan prioritas tertinggi
    // (Nama Profil WA 30 > Username WA 20 > Nama Kontak HP 10)
    const altJid = jid.endsWith("@lid") ? this.getPnForLid(jid) : this.getLidForPn(jid);
    const alt = altJid
      ? (selectStmt.get(altJid) as
          | { name: string; priority: number; updatedAt: number }
          | undefined)
      : undefined;

    if (!direct && !alt) return null;
    if (direct && !alt) return { name: direct.name, priority: direct.priority };
    if (!direct && alt) return { name: alt.name, priority: alt.priority };

    if (alt!.priority > direct!.priority) {
      return { name: alt!.name, priority: alt!.priority };
    }
    if (direct!.priority > alt!.priority) {
      return { name: direct!.name, priority: direct!.priority };
    }
    return alt!.updatedAt > direct!.updatedAt
      ? { name: alt!.name, priority: alt!.priority }
      : { name: direct!.name, priority: direct!.priority };
  }

  public getProfileName(rawJid: string | null | undefined): string | null {
    return this.getProfileNameEntry(rawJid)?.name ?? null;
  }

  public checkpointAndClose(): void {
    try {
      this.sqlite.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // Ignore on :memory:
    }
    this.close();
  }

  public close(): void {
    try {
      this.sqlite.close();
    } catch {
      // Already closed
    }
  }
}
