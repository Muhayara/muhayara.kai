import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const hash = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const schema = z.object({ commit: hash.nullable(), id: z.string().uuid(), builtAt: z.string().datetime() });
type Build = z.infer<typeof schema>;
const dev = import.meta.url.endsWith(".ts");

function readBuild(): Build | undefined {
  try {
    return schema.parse(JSON.parse(readFileSync(new URL("../../build-info.json", import.meta.url), "utf8")));
  } catch { return undefined; }
}

function readHead(): Promise<string | undefined> {
  return new Promise(resolve => execFile("git", ["rev-parse", "--verify", "HEAD"],
    { cwd: root, timeout: 2500, maxBuffer: 1024, env: { PATH: process.env.PATH, LANG: "C" } },
    (err, stdout) => resolve(err ? undefined : hash.safeParse(stdout.trim()).data)));
}

// Capture once at module load. A rebuild can replace the file under a running process.
const loaded = dev ? undefined : readBuild();
const startupHead = readHead();
export const runningBuild = dev ? "dev" : loaded?.commit ?? "unknown";
const short = (id?: string | null) => id?.slice(0, 10) ?? "n/a";

export function describeVersion(head?: string, disk?: Build, running?: Build, start?: string, development = false) {
  const lines = ["HEAD " + short(head) + " • HEAD saat mulai " + short(start)];
  if (development) return [...lines, "Mode dev • menjalankan sumber TypeScript"].join("\n");
  lines.push("Build di disk " + short(disk?.commit) + " • proses aktif " + short(running?.commit));
  if (disk) lines.push("Waktu build " + disk.builtAt);
  if (!disk) lines.push("⚠ Identitas build tidak tersedia. Periksa hasil pnpm build.");
  else {
    if (head && disk.commit && head !== disk.commit) lines.push("⚠ HEAD berbeda dari build. Jalankan pnpm build.");
    if (running?.id !== disk.id) lines.push("⚠ Proses belum memuat build di disk. Restart setelah build berhasil.");
    if (!head || !disk.commit) lines.push("Commit belum dapat dibandingkan.");
  }
  return lines.join("\n");
}

export async function versionReport() {
  return describeVersion(await readHead(), dev ? undefined : readBuild(), loaded, await startupHead, dev);
}
