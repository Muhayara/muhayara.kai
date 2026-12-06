import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Logger } from "pino";
import { isLidJid, isPnJid, normalizeUserJid, toPnJid } from "../../utils/jid.js";

export interface WhitelistedUserRow {
  readonly id: number;
  readonly pn: string;
  readonly lid: string | null;
  readonly note: string;
  readonly addedBy: string;
  readonly createdAt: number;
}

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

const UNSAFE_ANDROID_FUSE_PREFIXES = ["/sdcard", "/storage/emulated", "/mnt/sdcard"];

export class BotDatabase {
  private readonly sqlite: DatabaseSync;

  constructor(dbPath: string, logger?: Logger) {
    if (dbPath !== ":memory:") {
      const resolved = path.resolve(dbPath);
      if (UNSAFE_ANDROID_FUSE_PREFIXES.some((prefix) => resolved.startsWith(prefix))) {
        logger?.warn(
          { dbPath: resolved },
          "DB_PATH berada di partisi FUSE/sdcard Android yang dapat merusak SQLite WAL. Pindahkan ke partisi ext4/f2fs Linux!",
        );
      }
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      this.sqlite = new DatabaseSync(resolved);
    } else {
      this.sqlite = new DatabaseSync(":memory:");
    }

    this.sqlite.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
    `);

    this.migrate();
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

      CREATE TABLE IF NOT EXISTS command_stats (
        command TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS download_stats (
        user_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, platform)
      );
    `);
  }

  public upsertJidMapping(rawLid: string, rawPn: string): void {
    const lid = normalizeUserJid(rawLid);
    const pn = toPnJid(rawPn);
    if (!isLidJid(lid) || !isPnJid(pn)) return;

    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO jid_mappings (lid, pn, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(lid) DO UPDATE SET pn = excluded.pn, updated_at = excluded.updated_at`,
      )
      .run(lid, pn, now);

    // Sinkronkan juga kolom lid pada whitelisted_users bila nomor PN sudah terdaftar
    this.sqlite
      .prepare(`UPDATE whitelisted_users SET lid = ? WHERE pn = ? AND (lid IS NULL OR lid != ?)`)
      .run(lid, pn, lid);
  }

  public getPnForLid(rawLid: string): string | null {
    const lid = normalizeUserJid(rawLid);
    if (!isLidJid(lid)) return null;
    const row = this.sqlite
      .prepare(`SELECT pn FROM jid_mappings WHERE lid = ? LIMIT 1`)
      .get(lid) as { pn?: string } | undefined;
    return typeof row?.pn === "string" ? row.pn : null;
  }

  public getLidForPn(rawPn: string): string | null {
    const pn = toPnJid(rawPn);
    if (!isPnJid(pn)) return null;
    const row = this.sqlite
      .prepare(`SELECT lid FROM jid_mappings WHERE pn = ? ORDER BY updated_at DESC LIMIT 1`)
      .get(pn) as { lid?: string } | undefined;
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
    const note = (params.note ?? "").trim();
    const now = Date.now();

    this.sqlite
      .prepare(
        `INSERT INTO whitelisted_users (pn, lid, note, added_by, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pn) DO UPDATE SET
           lid = COALESCE(excluded.lid, whitelisted_users.lid),
           note = CASE WHEN excluded.note != '' THEN excluded.note ELSE whitelisted_users.note END`,
      )
      .run(pn, lid, note, params.addedBy, now);

    if (lid) {
      this.upsertJidMapping(lid, pn);
    }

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

    this.sqlite.prepare(`UPDATE whitelisted_users SET lid = ? WHERE pn = ?`).run(lid, pn);
    this.upsertJidMapping(lid, pn);
  }

  public removeWhitelistedUser(pnOrDigits: string): boolean {
    const pn = toPnJid(pnOrDigits);
    if (!pn) return false;
    const res = this.sqlite.prepare(`DELETE FROM whitelisted_users WHERE pn = ?`).run(pn);
    return Number(res.changes) > 0;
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

    if (pn) {
      const byPn = this.sqlite
        .prepare(`SELECT 1 AS ok FROM whitelisted_users WHERE pn = ? LIMIT 1`)
        .get(pn) as { ok?: number } | undefined;
      if (byPn?.ok === 1) return true;
    }

    if (lid) {
      const byLid = this.sqlite
        .prepare(`SELECT 1 AS ok FROM whitelisted_users WHERE lid = ? LIMIT 1`)
        .get(lid) as { ok?: number } | undefined;
      if (byLid?.ok === 1) return true;

      const mappedPn = this.getPnForLid(lid);
      if (mappedPn) {
        const byMapped = this.sqlite
          .prepare(`SELECT 1 AS ok FROM whitelisted_users WHERE pn = ? LIMIT 1`)
          .get(mappedPn) as { ok?: number } | undefined;
        if (byMapped?.ok === 1) return true;
      }
    }

    return false;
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
      .run(userId, platform, now);
  }

  public getUserDownloadStats(userId: string): DownloadStatRow[] {
    return this.sqlite
      .prepare(
        `SELECT platform, count, last_used_at AS lastUsedAt
         FROM download_stats
         WHERE user_id = ?
         ORDER BY count DESC, platform ASC`,
      )
      .all(userId) as unknown as DownloadStatRow[];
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
