import { writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { safeFetchFollowingRedirects, readProviderJson } from "../services/downloader/url-guard.js";
import { accessConfig, accessKeys, issuer, keySet, readConfig } from "./access.js";

const temp = accessKeys + "." + randomUUID();
try {
  const origin = issuer(readConfig(accessConfig).team);
  const { response } = await safeFetchFollowingRedirects(origin + "/cdn-cgi/access/certs",
    { maxRedirects: 0, timeoutMs: 10000, headers: { Accept: "application/json" } });
  if (!response.ok) throw Error();
  const jwks = keySet.parse(await readProviderJson(response, 65536));
  writeFileSync(temp, JSON.stringify({ issuer:origin, at:Date.now(), jwks }), { flag:"wx", mode:0o600 });
  renameSync(temp,accessKeys);
} catch {
  console.error("Gagal menyegarkan kunci publik Access. Periksa team name, jaringan dan izin cache.");
  process.exitCode = 1;
} finally { rmSync(temp,{force:true}); }
