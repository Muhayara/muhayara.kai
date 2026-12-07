import fs from "node:fs";
import path from "node:path";
import { makeCacheableSignalKeyStore, useMultiFileAuthState } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { AuthProvider, LoadedAuthState } from "./auth-provider.js";

/**
 * Baileys v7 QR companion login mengisi `creds.me` & `creds.account`, sedangkan `creds.registered`
 * tetap `false` (flag `registered: true` hanya dipakai alur registrasi/pairing tertentu).
 * Oleh karena itu sesi WA dianggap SUDAH TERTAUT bila `me.id`, `account`, atau `registered` ada,
 * sehingga folder `data/auth` TIDAK PERNAH dihapus saat restart `pnpm dev` / `pnpm start`!
 */
export function hasEstablishedWaSession(creds: unknown): boolean {
  if (typeof creds !== "object" || creds === null) return false;
  const rec = creds as {
    registered?: boolean;
    me?: { id?: string } | null;
    account?: unknown;
  };
  const hasMe = Boolean(
    rec.me && typeof rec.me === "object" && typeof rec.me.id === "string" && rec.me.id.length > 0,
  );
  const hasAccount = Boolean(rec.account && typeof rec.account === "object");
  return Boolean(rec.registered) || hasMe || hasAccount;
}

export class MultiFileAuthProvider implements AuthProvider {
  constructor(
    private readonly authDir: string,
    private readonly logger: Logger,
  ) {}

  public async load(): Promise<LoadedAuthState> {
    const resolved = path.resolve(this.authDir);
    fs.mkdirSync(resolved, { recursive: true });

    // HANYA bersihkan sisa percobaan Pairing Code yang gagal/gantung (ada pairingCode tetapi belum punya `me` / `account`).
    // JANGAN PERNAH menghapus sesi QR yang sudah tertaut (`hasEstablishedWaSession === true`).
    const credsPath = path.join(resolved, "creds.json");
    if (fs.existsSync(credsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8")) as {
          registered?: boolean;
          pairingCode?: string;
          me?: { id?: string } | null;
          account?: unknown;
        };
        if (!hasEstablishedWaSession(parsed) && Boolean(parsed.pairingCode)) {
          this.logger.warn(
            { authDir: resolved },
            "Mendeteksi sisa sesi Pairing Code yang belum selesai tertaut, mereset folder auth otomatis...",
          );
          fs.rmSync(resolved, { recursive: true, force: true });
          fs.mkdirSync(resolved, { recursive: true });
        }
      } catch {
        // Abaikan jika file sedang ditulis atau format berbeda
      }
    }

    const { state, saveCreds } = await useMultiFileAuthState(resolved);
    const silentSignalLogger = this.logger.child({ module: "signal-keys" }, { level: "silent" });

    return {
      state: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, silentSignalLogger),
      },
      saveCreds,
      async close() {
        await saveCreds();
      },
    };
  }
}
