// Compare the working tree or Git index with local secrets. Never print a match.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { parse } from "dotenv";

const staged = process.argv.includes("--staged");
const git = (...args) => execFileSync("git", args, { maxBuffer: 32 * 1024 * 1024 });
process.chdir(git("rev-parse", "--show-toplevel").toString().trim());
const settings = [".env", ".env.vps.copy"].filter(file => fs.existsSync(file))
  .flatMap(file => Object.entries(parse(fs.readFileSync(file))));
const secrets = new Set();
for (const [key, value] of settings) {
  if (!/HEALTHCHECK_PING_URL|ILOVEPDF_PUBLIC_KEY|OWNER_NUMBERS|PAIRING_NUMBER|_JID$|API_KEYS?$|SECRET|TOKEN|PASSWORD|^jere_xd\d+$/i.test(key)) continue;
  for (const part of value.split(/[,;\s]+/)) {
    if (part.length >= 8 && !/^your_.*_here$/i.test(part)) secrets.add(part);
  }
}

const forbidden = /(^|\/)(?:\.env(?:\..*)?|data(?:-self)?\/.*|.*_browser_data\/.*|creds\.json|.*cookies?\.(?:txt|json)|grabbed_links\.txt|.+\.(?:pem|key|session|log|db(?:-wal|-shm|\.gz)?|sqlite))$/i;
const credentials = /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|\b(?:gh[pousr]_[\w-]{30,}|github_pat_[\w-]{40,}|AIza[\w-]{35}|sk-[\w-]{32,})|"(?:advSecretKey|signedIdentityKey|noiseKey)"\s*:/;
const files = git("ls-files", "-z", "--cached", ...(staged ? [] : ["--others", "--exclude-standard"]))
  .toString().split("\0").filter(Boolean);
let findings = 0;
let checked = 0;
for (const path of files) {
  if (!staged && !fs.existsSync(path)) continue;
  checked++;
  let issue;
  if (forbidden.test(path) && !/^\.env(?:\.self)?\.example$/.test(path)) {
    issue = "file privat";
  } else {
    const data = staged ? git("show", `:${path}`) :
      fs.lstatSync(path).isSymbolicLink() ? Buffer.from(fs.readlinkSync(path)) : fs.readFileSync(path);
    if ([...secrets].some(secret => data.includes(secret))) issue = "nilai dari .env";
    else if (credentials.test(data.toString())) issue = "pola kredensial";
  }
  if (issue) {
    findings++;
    console.error(`Periksa ${path.replace(/\d{7,}/g, "***")} (${issue})`);
  }
}
if (!secrets.size) console.warn("Tidak ada nilai .env lokal untuk dibandingkan.");
console.log(`${staged ? "Indeks Git" : "Folder kerja"} • ${checked} file • ${findings} temuan`);
if (findings) process.exitCode = 1;
