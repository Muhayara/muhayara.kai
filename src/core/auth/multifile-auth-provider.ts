import fs from "node:fs";
import path from "node:path";
import { makeCacheableSignalKeyStore, useMultiFileAuthState } from "@whiskeysockets/baileys";
import type { Logger } from "pino";
import type { AuthProvider, LoadedAuthState } from "./auth-provider.js";

export class MultiFileAuthProvider implements AuthProvider {
  constructor(
    private readonly authDir: string,
    private readonly logger: Logger,
  ) {}

  public async load(): Promise<LoadedAuthState> {
    const resolved = path.resolve(this.authDir);
    fs.mkdirSync(resolved, { recursive: true });

    // Bersihkan otomatis sisa creds.json setengah jadi (registered === false dari pairing gagal)
    // agar percobaan scan QR berikutnya selalu bersih tanpa harus rm -rf data/auth manual.
    const credsPath = path.join(resolved, "creds.json");
    if (fs.existsSync(credsPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(credsPath, "utf8")) as {
          registered?: boolean;
          pairingCode?: string;
          me?: unknown;
        };
        if (parsed.registered === false) {
          this.logger.warn(
            { authDir: resolved },
            "Mendeteksi sisa sesi pairing belum selesai (registered=false), mereset folder auth otomatis...",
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
