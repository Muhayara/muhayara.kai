// Updater interaktif Bot 1. Jalankan lewat update-bot.sh agar checkout terkunci.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { unpack } from "./release.mjs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";

const bot = "wa-bot.service";
const dashboard = "wa-bot-dashboard.service";
const root = process.cwd();
const maintenance = "/usr/local/sbin/wa-bot-maintain";
const setup = process.argv[2] === "--setup";

function check(ok, message) {
  if (!ok) throw new Error(message);
}
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: "inherit", ...options });
  check(result.status === 0, `Perintah ${command} ${args[0]} gagal.`);
  return result.stdout;
}
const output = (command, ...args) => run(command, args, {
  stdio: ["inherit", "pipe", "inherit"], encoding: "utf8",
});
const git = (...args) => output("git", ...args).trim();
const active = unit => spawnSync("systemctl", ["is-active", "--quiet", unit]).status === 0;
const property = name => output("systemctl", "show", "-p", name, "--value", bot).trim();

async function setupShortcut() {
  const link = join(homedir(), "update-wa");
  const script = join(root, "scripts/update-bot.sh");
  const previous = lstatSync(link, { throwIfNoEntry: false });
  if (!previous) symlinkSync(script, link);
  else check(previous.isSymbolicLink() && readlinkSync(link) === script,
    "Nama ~/update-wa sudah dipakai. File lama tetap utuh.");
  console.log("Pintasan ~/update-wa siap. Di VPS Muhayara gunakan update wa-bot.");

  // Never display the root crontab. Accept only the known Sunday job on this host.
  const oldPath = join(root, "scripts/maintain-server.sh");
  console.log("Membaca jadwal root untuk memeriksa lokasi skrip backup mingguan.");
  const cron = () => {
    const bytes = run("sudo", ["crontab", "-l"], { stdio: ["inherit", "pipe", "inherit"] });
    const text = bytes.toString("utf8");
    check(Buffer.from(text).equals(bytes), "Format cron tidak dikenali. Cron tetap utuh.");
    return text;
  };
  const before = cron();
  const lines = before.split("\n");
  const jobs = lines.filter(line => !/^\s*#/.test(line) && (line.includes(oldPath) || line.includes(maintenance)));
  if (jobs.length === 1 && jobs[0].includes(maintenance) && !jobs[0].includes(oldPath)) {
    console.log("Cron sudah memakai salinan maintenance milik root.");
    return;
  }
  const prefix = "30 3 * * 0 " + oldPath;
  check(jobs.length === 1 && jobs[0].startsWith(prefix) && /^(?:\s|$)/.test(jobs[0].slice(prefix.length))
    && !jobs[0].includes(maintenance), "Jadwal berbeda dari yang dikenali. Cron tetap utuh. Periksa DEPLOY.md.");
  const installed = lstatSync(maintenance, { throwIfNoEntry: false });
  check(installed?.isFile() && installed.uid === 0 && (installed.mode & 0o022) === 0
    && (installed.mode & 0o100) && readFileSync(maintenance).equals(readFileSync(oldPath)),
    "Salinan maintenance milik root belum sesuai. Cron tetap utuh. Periksa DEPLOY.md.");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    answer = await prompt.question(`Arahkan backup mingguan ke ${maintenance}? Jadwal dan log tetap sama. [y/N] `);
  } finally { prompt.close(); }
  if (!/^(y|ya)$/i.test(answer.trim())) {
    console.log("Cron tetap memakai jalur lama. Jalankan ~/update-wa --setup untuk melanjutkan nanti.");
    return;
  }
  lines[lines.indexOf(jobs[0])] = jobs[0].replace(oldPath, () => maintenance);
  const after = lines.join("\n");
  check(cron() === before, "Cron berubah selama konfirmasi. Coba lagi.");
  run("sudo", ["crontab", "-"], { stdio: ["pipe", "inherit", "inherit"], input: after });
  check(cron() === after, "Isi cron perlu diperiksa setelah pemasangan.");
  console.log("Jalur maintenance mingguan sudah diperbarui.");
}

async function backup() {
  // Only pass backup settings to the snapshot process. Never source .env as shell code.
  const { parse } = await import("dotenv");
  const config = parse(readFileSync(".env"));
  const env = { ...process.env, BACKUP_SOURCE: "update" };
  for (const key of ["DB_PATH", "BACKUP_DIR", "BACKUP_KEEP_COUNT", "BACKUP_RCLONE_REMOTE", "RCLONE_CONFIG"]) {
    if (config[key]) env[key] = config[key];
  }
  const { status } = spawnSync("bash", ["scripts/backup-db.sh"], { env, stdio: "inherit" });
  if (status === 2) console.warn("Drive gagal. Update lanjut karena arsip lokal sudah terverifikasi.");
  else check(status === 0, status === 75 ? "Backup lain sedang berjalan. Coba lagi nanti." : "Backup lokal gagal.");
}

// Record only attempts with a known target. A checkout may already have advanced
// after a failed validation, so never infer the previous installed build from HEAD.
let attempt;
function previousBuild() {
  try {
    const {commit} = JSON.parse(readFileSync("dist/build-info.json","utf8"));
    if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) return commit.slice(0,10);
  } catch { /* First install or unknown build. */ }
  return "unknown";
}
async function recordUpdate(result) {
  if (!attempt) return;
  let temp;
  try {
    const { parse } = await import("dotenv");
    const folder = join(dirname(parse(readFileSync(".env")).DB_PATH || "data/bot.db"), "diagnostics");
    mkdirSync(folder, { recursive:true, mode:0o700 });
    check(lstatSync(folder).isDirectory());
    const file = join(folder, "deployments.json");
    const stat = lstatSync(file,{throwIfNoEntry:false});
    let earlier = [];
    if (stat) {
      check(stat.isFile() && stat.size <= 65536);
      earlier = JSON.parse(readFileSync(file,"utf8"));
      check(Array.isArray(earlier));
    }
    temp = mkdtempSync(join(folder,".deploy-"));
    const out = join(temp,"log");
    writeFileSync(out,JSON.stringify([{at:Date.now(),...attempt,result},...earlier.slice(0,63)]),{mode:0o600});
    renameSync(out,file);
  } catch { console.warn("Riwayat rilis gagal disimpan. Hasil update tidak berubah."); }
  finally { try { if (temp) rmSync(temp,{recursive:true,force:true}); } catch { /* best effort */ } }
}

async function update() {
  check(process.argv.length === (setup ? 3 : 2), "Gunakan ~/update-wa atau ~/update-wa --setup.");
  console.log("[1/5] Memastikan akun, folder dan layanan Bot 1 sesuai.");
  check(process.getuid() !== 0 && property("User") === userInfo().username && property("WorkingDirectory") === root,
    "Jalankan dari akun dan folder layanan Bot 1 tanpa sudo.");
  check(active(bot), "Bot 1 sedang tidak aktif. Cek layanan sebelum update.");
  check(git("branch", "--show-current") === "main" && !git("status", "--porcelain"),
    "Gunakan branch main yang bersih. Perubahan lokal tidak ditimpa.");
  if (setup) await setupShortcut();

  console.log("[2/5] Mengecek versi terbaru di GitHub tanpa menimpa perubahan lokal.");
  run("git", ["fetch", "--quiet", "origin", "refs/heads/main:refs/remotes/origin/main"]);
  const head = git("rev-parse", "HEAD");
  const target = git("rev-parse", "origin/main");
  attempt = {from:previousBuild(),to:target.slice(0,10),step:"check"};
  check(spawnSync("git", ["merge-base", "--is-ancestor", head, target]).status === 0,
    "Riwayat Git berbeda. Update otomatis dihentikan.");
  const changes = git("diff", "--name-only", head, target, "--", ".env.example", "requirements-pdf.txt", "deploy/systemd");
  check(!changes, `Periksa perubahan konfigurasi atau dependensi melalui DEPLOY.md sebelum rilis.\n${changes}`);
  const marker = "dist/.wa-bot-deployed";
  const built = "dist/build-info.json";
  const label = target.slice(0, 7);
  const withDashboard = active(dashboard);
  const entriesReady = () => existsSync("dist/index.js") && (!withDashboard || existsSync("dist/dashboard/server.js"));
  if (head === target && existsSync(marker) && existsSync(built) && entriesReady()
    && readFileSync(marker, "utf8") === target + "\n" + readFileSync(built, "utf8")) {
    attempt = undefined;
    console.log(`Bot 1 sudah memakai rilis ${label}. Tidak perlu build atau restart lagi.`);
    return;
  }
  check(git("ls-tree", "--name-only", target, "--", "release.json") === "release.json",
    "Rilis belum tersedia di GitHub. Sertakan release.json dari pnpm build di laptop.");
  const gitDir = git("rev-parse", "--absolute-git-dir");
  const deps = git("diff", "--name-only", head, target, "--", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml");
  check(!deps, "Dependensi berubah. Minta AI menyiapkan dependensi rilis sebelum update. VPS tidak menjalankan pnpm.");
  console.log("[3/5] Membuat backup terverifikasi dan memakai pengaturan Google Drive yang sudah ada.");
  attempt.step = "backup";
  await backup();
  console.log(`[4/5] Memasang rilis ${label} dari laptop tanpa kompilasi di VPS.`);
  attempt.step = "merge";
  run("git", ["merge", "--quiet", "--ff-only", "--no-overwrite-ignore", target]);
  check(git("rev-parse", "HEAD") === target, "Versi checkout tidak sesuai.");
  const stage = mkdtempSync(join(gitDir, "wa-bot-stage-"));
  let installed = false;
  const old = join(gitDir, "wa-bot-previous-dist");
  try {
    attempt.step = "validate";
    const info = unpack("release.json", stage, target);
    check(existsSync(join(stage, "index.js")) && (!withDashboard || existsSync(join(stage, "dashboard/server.js"))),
      "Paket belum lengkap.");
    check(spawnSync(process.execPath, ["--input-type=module", "-e",
      "const {parseEnv} = await import(process.argv[1]); parseEnv();", join(stage, "config/env.js")],
      { stdio: "ignore" }).status === 0, "Konfigurasi Bot 1 gagal divalidasi. Periksa .env sebelum restart.");
    const units = withDashboard ? [bot, dashboard] : [bot];
    console.log(`[5/5] Memuat kode baru dengan restart ${withDashboard ? "Bot 1 dan dashboard aktif" : "Bot 1"}.`);
    attempt.step = "install";
    if (existsSync("dist")) {
      rmSync(old, { recursive: true, force: true });
      renameSync("dist", old);
    }
    try { renameSync(stage, "dist"); installed = true; }
    catch (err) {
      if (existsSync(old)) renameSync(old, "dist");
      throw err;
    }
    attempt.step = "restart";
    run("sudo", ["systemctl", "restart", ...units]);
    for (const unit of units) check(active(unit), `${unit} belum aktif. Periksa status layanan.`);
    writeFileSync(marker, target + "\n" + info);
  } finally {
    if (!installed) rmSync(stage, { recursive: true, force: true });
  }
  if (existsSync(maintenance) && !readFileSync(maintenance).equals(readFileSync("scripts/maintain-server.sh"))) {
    console.warn("Skrip maintenance berubah. Tinjau salinan root sesuai DEPLOY.md sebelum memperbaruinya.");
  }
  console.log(`Selesai. Rilis ${label} aktif di systemd. Cek koneksi WhatsApp dengan .ping dari DM Owner.`);
}

update().then(() => recordUpdate("success"), async error => {
  await recordUpdate("failed");
  console.error("Update terhenti.", error.message);
  process.exitCode = 1;
});
