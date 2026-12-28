import { execFileSync } from "node:child_process";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { inputs, pack } from "./release.mjs";

function head() {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000,
    }).trim();
  } catch { return null; }
}

const commit = head();
const before = inputs().digest;
const file = "dist/build-info.json";
// A failed or interrupted compilation must not leave a stale success marker.
rmSync(file, { force: true });
execFileSync("tsc", ["-p", "tsconfig.build.json"], { stdio: "inherit" });
if (head() !== commit) throw new Error("HEAD berubah saat kompilasi. Jalankan ulang pnpm build.");
pack("release.json", before);
const id = randomUUID();
const temp = file + "." + id;
writeFileSync(temp, JSON.stringify({ commit, id, builtAt: new Date().toISOString() }));
renameSync(temp, file);
