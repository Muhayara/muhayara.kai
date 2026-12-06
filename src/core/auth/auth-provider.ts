import type { AuthenticationState } from "@whiskeysockets/baileys";

export interface LoadedAuthState {
  readonly state: AuthenticationState;
  saveCreds(): Promise<void>;
  close(): Promise<void>;
}

export interface AuthProvider {
  load(): Promise<LoadedAuthState>;
}
