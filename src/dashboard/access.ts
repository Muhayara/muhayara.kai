import { createPublicKey, verify } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import * as z from "zod/mini";

const team = z.string().check(z.regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/));
const config = z.strictObject({
  team, aud: z.string().check(z.regex(/^[a-f0-9]{64}$/)), email: z.email(),
});
const kid = z.string().check(z.minLength(1), z.maxLength(256));
const header = z.object({ alg: z.literal("RS256"), kid });
const claims = z.object({
  iss: z.string(), aud: z.union([z.string(), z.array(z.string())]), email: z.email(),
  exp: z.int(), iat: z.int(), nbf: z.optional(z.int()), type: z.literal("app"),
});
export const keySet = z.object({ keys: z.array(z.object({
  kid, kty: z.literal("RSA"), alg: z.optional(z.literal("RS256")),
  n: z.string(), e: z.string(),
})).check(z.minLength(1), z.maxLength(12)) });
const cache = z.object({ issuer: z.string(), at: z.int(), jwks: keySet });
export const accessConfig = "/etc/wa-bot-access.json";
export const accessKeys = "/var/cache/wa-bot-access/keys.json";
export const readConfig = (file: string) => config.parse(JSON.parse(readFileSync(file, "utf8")));
export const issuer = (name: string) => "https://" + team.parse(name) + ".cloudflareaccess.com";
export type AccessVerifier = {
  ready(): boolean;
  verify(jwt: string): boolean;
};

// Refresh atomically replaced key sets without re-importing RSA keys per request.
// Never keep accepting a cached key after deletion, a failed read or expiry.
export function accessVerifier(file: string, keysFile = accessKeys): AccessVerifier {
  const versionOf = (path: string) => {
    const stat = statSync(path, { bigint:true });
    return [stat.dev,stat.ino,stat.ctimeNs,stat.mtimeNs,stat.size].join("/");
  };
  const configVersion = versionOf(file);
  const cfg = readConfig(file);
  const expected = issuer(cfg.team);
  const load = () => {
    const store = cache.parse(JSON.parse(readFileSync(keysFile,"utf8")));
    if (store.issuer !== expected) throw Error("Issuer berbeda.");
    const keys = new Map<string, ReturnType<typeof createPublicKey>>();
    for (const jwk of store.jwks.keys) {
      const key = createPublicKey({key:jwk,format:"jwk"});
      if (keys.has(jwk.kid) || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048)
        throw Error("Kunci Access tidak valid.");
      keys.set(jwk.kid, key);
    }
    return { keys, at:store.at };
  };
  let saved: (ReturnType<typeof load> & { version: string }) | undefined;
  const current = () => {
    if (versionOf(file) !== configVersion) throw Error("Konfigurasi Access berubah. Restart dashboard.");
    const version = versionOf(keysFile);
    if (!saved || saved.version !== version) saved = { ...load(), version };
    const age = Date.now() - saved.at;
    if (age < 0 || age > 6*3600000) throw Error("Cache Access kedaluwarsa.");
    return saved.keys;
  };
  const ready = () => {
    try { return current().size > 0; } catch { return false; }
  };
  const verifyToken = (jwt: string) => {
    try {
      if (jwt.length > 12288 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) return false;
      const [h,p,s] = jwt.split(".") as [string,string,string];
      const meta = header.parse(JSON.parse(Buffer.from(h,"base64url").toString()));
      const key = current().get(meta.kid);
      if (!key || !verify("RSA-SHA256", Buffer.from(h+"."+p), key, Buffer.from(s,"base64url"))) return false;
      const body = claims.parse(JSON.parse(Buffer.from(p,"base64url").toString()));
      const seconds = Math.floor(Date.now()/1000);
      return body.iss === expected && [body.aud].flat().includes(cfg.aud)
        && body.email.toLowerCase() === cfg.email.toLowerCase()
        && body.exp > seconds && body.iat <= seconds + 30 && (body.nbf ?? 0) <= seconds;
    } catch { return false; }
  };
  return { ready, verify:verifyToken };
}
