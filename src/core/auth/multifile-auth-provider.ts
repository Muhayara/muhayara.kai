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
