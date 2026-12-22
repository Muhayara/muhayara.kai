import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BufferJSON,
  initAuthCreds,
  makeCacheableSignalKeyStore,
  migrateAuthState,
  proto,
  useMultiFileAuthState,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
  type SignalKeyStore,
} from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { AuthProvider, LoadedAuthState } from "./auth-provider.js";
import { hasEstablishedWaSession } from "./multifile-auth-provider.js";

const CREDS_ROW_KEY = "__creds__";

// Health only checks for a stored row. Never load keys or initialize a session here.
export function hasStoredSqliteCreds(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return !!db.prepare("SELECT 1 FROM creds WHERE key = ? AND length(value) > 0").get(CREDS_ROW_KEY);
  } finally { db.close(); }
}

const CREATE_AUTH_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS creds (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS signal_keys (
  type TEXT NOT NULL,
  id TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (type, id)
);

CREATE INDEX IF NOT EXISTS idx_signal_keys_type ON signal_keys(type);
`;

export interface RawSqliteAuthHandle {
  readonly state: AuthenticationState;
  saveCreds(): Promise<void>;
  close(): void;
  countKeys(): number;
}

export function openRawSqliteAuthState(authDbPath: string, logger?: Logger): RawSqliteAuthHandle {
  const resolved = path.resolve(authDbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  if (resolved.startsWith("/sdcard") || resolved.startsWith("/storage/emulated")) {
    logger?.warn(
      { authDbPath: resolved },
      "PERINGATAN: AUTH_DB_PATH berada di /sdcard atau /storage/emulated. File-locking SQLite di Android FUSE berisiko korup! Pindahkan ke ext4/f2fs.",
    );
  }

  const db = new DatabaseSync(resolved);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA synchronous = NORMAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(CREATE_AUTH_SCHEMA_SQL);

    const credsSelectStmt = db.prepare("SELECT value FROM creds WHERE key = ?");
    const credsUpsertStmt = db.prepare(
      `INSERT INTO creds (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    const credsDeleteStmt = db.prepare("DELETE FROM creds WHERE key = ?");
    const keySelectStmt = db.prepare("SELECT value FROM signal_keys WHERE type = ? AND id = ?");
    const keyUpsertStmt = db.prepare(
      `INSERT INTO signal_keys (type, id, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(type, id) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    );
    const keyDeleteStmt = db.prepare("DELETE FROM signal_keys WHERE type = ? AND id = ?");
    const keyListStmt = db.prepare("SELECT id, value FROM signal_keys WHERE type = ? ORDER BY id ASC");
    const keyListIdsStmt = db.prepare("SELECT id FROM signal_keys WHERE type = ? ORDER BY id ASC");
    const clearKeysStmt = db.prepare("DELETE FROM signal_keys");
    const countKeysStmt = db.prepare("SELECT COUNT(*) AS cnt FROM signal_keys");

    const loadCreds = (): AuthenticationCreds => {
      const row = credsSelectStmt.get(CREDS_ROW_KEY) as { value: string } | undefined;
      if (!row) {
        return initAuthCreds();
      }
      const parsed = JSON.parse(row.value, BufferJSON.reviver) as AuthenticationCreds;
      if (!hasEstablishedWaSession(parsed) && Boolean(parsed.pairingCode)) {
        logger?.warn(
          { authDbPath: resolved },
          "Mendeteksi sisa sesi Pairing Code yang belum selesai tertaut di SQLite auth, mereset kredensial sementara...",
        );
        db.exec("BEGIN IMMEDIATE");
        try {
          credsDeleteStmt.run(CREDS_ROW_KEY);
          clearKeysStmt.run();
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
        return initAuthCreds();
      }
      return parsed;
    };

    const creds = loadCreds();

    const persistCreds = (): void => {
      const serialized = JSON.stringify(creds, BufferJSON.replacer);
      const now = Date.now();
      db.exec("BEGIN IMMEDIATE");
      try {
        credsUpsertStmt.run(CREDS_ROW_KEY, serialized, now);
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    };

    const hydrateKeyValue = <T extends keyof SignalDataTypeMap>(
      type: T,
      rawJson: string,
    ): SignalDataTypeMap[T] => {
      let parsed = JSON.parse(rawJson, BufferJSON.reviver) as unknown;
      if (type === "app-state-sync-key" && parsed && typeof parsed === "object") {
        parsed = proto.Message.AppStateSyncKeyData.fromObject(
          parsed as proto.Message.IAppStateSyncKeyData,
        );
      }
      return parsed as SignalDataTypeMap[T];
    };

    const keys: SignalKeyStore = {
      get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const out: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          const row = keySelectStmt.get(type, id) as { value: string } | undefined;
          if (!row) continue;
          const hydrated = hydrateKeyValue(type, row.value);
          if (hydrated !== null && hydrated !== undefined) {
            out[id] = hydrated;
          }
        }
        return out;
      },

      set: async (data: SignalDataSet) => {
        const now = Date.now();
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
            const bucket = data[category];
            if (!bucket) continue;
            for (const [id, value] of Object.entries(bucket)) {
              if (value === null || value === undefined) {
                keyDeleteStmt.run(category, id);
              } else {
                keyUpsertStmt.run(
                  category,
                  id,
                  JSON.stringify(value, BufferJSON.replacer),
                  now,
                );
              }
            }
          }
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },

      clear: async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          clearKeysStmt.run();
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },

      list: async function* <T extends keyof SignalDataTypeMap>(type: T) {
        const rows = keyListStmt.all(type) as Array<{ id: string; value: string }>;
        for (const row of rows) {
          const hydrated = hydrateKeyValue(type, row.value);
          if (hydrated !== null && hydrated !== undefined) {
            yield [row.id, hydrated] as const;
          }
        }
      },

      listIds: async function* <T extends keyof SignalDataTypeMap>(type: T) {
        const rows = keyListIdsStmt.all(type) as Array<{ id: string }>;
        for (const row of rows) {
          yield row.id;
        }
      },
    };

    let closed = false;
    return {
      state: {
        creds,
        keys,
      },
      async saveCreds() {
        if (!closed) {
          persistCreds();
        }
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
        } catch {
          // Best-effort WAL checkpoint sebelum close
        }
        db.close();
      },
      countKeys(): number {
        const row = countKeysStmt.get() as { cnt: number } | undefined;
        return Number(row?.cnt ?? 0);
      },
    };
  } catch (err) {
    try {
      db.close();
    } catch {
      // Best-effort cleanup bila gagal inisialisasi
    }
    throw err;
  }
}

export class SqliteAuthProvider implements AuthProvider {
  private activeHandle: RawSqliteAuthHandle | null = null;

  constructor(
    private readonly authDbPath: string,
    private readonly logger: Logger,
  ) {}

  public async load(): Promise<LoadedAuthState> {
    if (this.activeHandle) {
      this.activeHandle.close();
      this.activeHandle = null;
    }

    const handle = openRawSqliteAuthState(this.authDbPath, this.logger);
    this.activeHandle = handle;

    const silentSignalLogger = this.logger.child({ module: "signal-keys" }, { level: "silent" });

    return {
      state: {
        creds: handle.state.creds,
        keys: makeCacheableSignalKeyStore(handle.state.keys, silentSignalLogger),
      },
      saveCreds: async () => {
        await handle.saveCreds();
      },
      close: async () => {
        await handle.saveCreds();
        handle.close();
        if (this.activeHandle === handle) {
          this.activeHandle = null;
        }
      },
    };
  }
}

export interface MigrateAuthToSqliteOptions {
  readonly authDir: string;
  readonly authDbPath: string;
  readonly deleteOldDir?: boolean;
  readonly logger?: Logger;
}

export interface MigrateAuthToSqliteResult {
  readonly authDir: string;
  readonly authDbPath: string;
  readonly hasEstablishedSession: boolean;
  readonly totalKeysCopied: number;
  readonly countsByType: Readonly<Record<string, number>>;
  readonly verified: boolean;
  readonly warnings: readonly string[];
  readonly deletedOldDir: boolean;
}

export async function migrateMultiFileAuthToSqlite(
  options: MigrateAuthToSqliteOptions,
): Promise<MigrateAuthToSqliteResult> {
  const resolvedDir = path.resolve(options.authDir);
  const resolvedDb = path.resolve(options.authDbPath);

  const credsFile = path.join(resolvedDir, "creds.json");
  if (!fs.existsSync(credsFile)) {
    throw new Error(
      `File kredensial tidak ditemukan di ${credsFile}. Pastikan sesi MultiFile sudah ada sebelum migrasi.`,
    );
  }

  const source = await useMultiFileAuthState(resolvedDir);
  const target = openRawSqliteAuthState(resolvedDb, options.logger);

  try {
    // Kosongkan tabel signal_keys target terlebih dahulu agar sinkron 1:1 dan verifikasi simetris lulus 100%
    await target.state.keys.clear?.();

    const migration = await migrateAuthState({
      from: source.state,
      to: target.state,
      batchSize: 200,
      skipExisting: false,
      verify: true,
      ...(options.logger ? { logger: options.logger } : {}),
    });

    await target.saveCreds();

    // Pastikan integritas SQLite bersih sebelum menutup koneksi
    const totalKeysCopied = target.countKeys();
    const established = hasEstablishedWaSession(target.state.creds);

    if (!migration.verified) {
      throw new Error(
        `Verifikasi migrasi auth gagal: ${migration.warnings.join("; ") || "jumlah key tidak cocok"}`,
      );
    }

    target.close();

    let deletedOldDir = false;
    if (options.deleteOldDir) {
      fs.rmSync(resolvedDir, { recursive: true, force: true });
      deletedOldDir = true;
    }

    return {
      authDir: resolvedDir,
      authDbPath: resolvedDb,
      hasEstablishedSession: established,
      totalKeysCopied,
      countsByType: migration.counts,
      verified: migration.verified,
      warnings: migration.warnings,
      deletedOldDir,
    };
  } catch (err) {
    target.close();
    throw err;
  }
}
