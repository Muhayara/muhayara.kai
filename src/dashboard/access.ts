import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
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
export type AccessVerifier = (jwt: string) => boolean;

// No outbound network in the dashboard unit. Only trust the configured team's keys.
export function accessVerifier(file: string, keysFile = accessKeys): AccessVerifier {
  const cfg = readConfig(file);
  const expected = issuer(cfg.team);
  return jwt => {
    try {
      if (jwt.length > 12288 || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt)) return false;
      const [h,p,s] = jwt.split(".") as [string,string,string];
      const meta = header.parse(JSON.parse(Buffer.from(h,"base64url").toString()));
      const store = cache.parse(JSON.parse(readFileSync(keysFile,"utf8")));
      const now = Date.now();
      if (store.issuer !== expected || store.at > now || now - store.at > 6*3600000) return false;
      const jwk = store.jwks.keys.find(k => k.kid === meta.kid);
      if (!jwk || !verify("RSA-SHA256", Buffer.from(h+"."+p), createPublicKey({key:jwk,format:"jwk"}), Buffer.from(s,"base64url"))) return false;
      const body = claims.parse(JSON.parse(Buffer.from(p,"base64url").toString()));
      const seconds = Math.floor(now/1000);
      return body.iss === expected && [body.aud].flat().includes(cfg.aud)
        && body.email.toLowerCase() === cfg.email.toLowerCase()
        && body.exp > seconds && body.iat <= seconds + 30 && (body.nbf ?? 0) <= seconds;
    } catch { return false; }
  };
}
