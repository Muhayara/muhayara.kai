import { snapshot as dashboardSnapshot } from "../../src/dashboard/data.js";
import { BotDatabase } from "../../src/services/db/store.js";
import { backupReport } from "../../src/services/health/backup-status.js";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, it, vi } from "vitest";

it("reports missing heartbeat after startup and resolves state alongside the configured database", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-heartbeat-"));
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    fs.copyFileSync("scripts/heartbeat.sh", path.join(root, "scripts/heartbeat.sh"));
    fs.symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "dir");
    fs.writeFileSync(path.join(root, ".env"), 'DB_PATH="custom dir/bot.db"\n');
    fs.writeFileSync(path.join(root, "systemctl"), `#!/bin/sh
if [ "$1" = "is-active" ]; then printf 'active\\n'; else printf '%s\\n' "$ACTIVE_SINCE_US"; fi
`, { mode: 0o700 });
    fs.writeFileSync(path.join(root, "curl"), '#!/bin/bash\nprintf "%s\\n" "${!#}"\n', { mode: 0o700 });

    const url = "https://example.invalid/check";
    const ping = (uptimeMs: number) => {
      const result = spawnSync("bash", ["scripts/heartbeat.sh"], {
        cwd: root,
        env: {
          PATH: `${root}:${process.env.PATH}`,
          HEALTHCHECK_PING_URL: url,
          ACTIVE_SINCE_US: String(process.hrtime.bigint() / 1000n - BigInt(uptimeMs) * 1000n),
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };

    expect(ping(1000)).toBe(url);
    expect(ping(240_000)).toBe(`${url}/fail`);

    const healthPath = path.join(root, "custom dir", "wa-health.json");
    fs.mkdirSync(path.dirname(healthPath));
    fs.writeFileSync(healthPath, JSON.stringify({ connected: true, state: "open", updatedAtMs: Date.now() }));
    expect(ping(240_000)).toBe(url);

    fs.writeFileSync(healthPath, JSON.stringify({
      connected: false,
      state: "reconnecting",
      updatedAtMs: Date.now(),
      disconnectedSinceMs: Date.now() - 240_000,
    }));
    expect(ping(240_000)).toBe(`${url}/fail`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("continues maintenance after a Drive failure only if the local snapshot succeeded", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-backup-maintenance-"));
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    for (const script of ["backup-db.sh", "maintain-server.sh", "verify-backup.mjs", "backup-paths.mjs", "backup-status.mjs"]) {
      fs.copyFileSync(`scripts/${script}`, path.join(root, "scripts", script));
    }

    fs.writeFileSync(path.join(root, "rclone"), `#!/bin/sh
case "$1" in
  listremotes)
    if [ "$DRIVE_FAILURE" = "list" ]; then exit 9; fi
    printf 'gdrive:\\n'
    ;;
  copy) echo ran-upload; [ "$DRIVE_FAILURE" != "copy" ] ;;
esac
`, { mode: 0o700 });
    fs.writeFileSync(path.join(root, "sudo"), "#!/bin/sh\necho ran-maintenance\n", { mode: 0o700 });
    fs.writeFileSync(path.join(root, "yt-dlp"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });

    const dbPath = path.join(root, "bot.db");
    const bot = new BotDatabase(dbPath);
    try { bot.enableWrapped().preference("synthetic","off"); } finally { bot.close(); }
    const db = new DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE sample (value INTEGER);
        INSERT INTO sample VALUES (7);
      `);
    } finally {
      db.close();
    }

    const run = (script: string, source: string, backupDir: string, driveFailure: string, keep = "1") =>
      spawnSync("bash", [`scripts/${script}`], {
        cwd: root,
        env: {
          PATH: `${root}:${process.env.PATH}`,
          DB_PATH: source,
          BACKUP_DIR: backupDir,
          BACKUP_RCLONE_REMOTE: "gdrive:test",
          BACKUP_KEEP_COUNT: keep,
          DRIVE_FAILURE: driveFailure,
        },
        encoding: "utf8",
      });

    const rotation = path.join(root, "rotation");
    fs.mkdirSync(rotation);
    for (let i = 0; i < 5; i++) {
      const archive = path.join(rotation, `bot-old-${i}.db.gz`);
      fs.writeFileSync(archive, "preserve");
      fs.utimesSync(archive, 1, 1);
    }
    const before = fs.readdirSync(rotation);
    for (const keep of ["0", "-1", "", "abc", "1+1", "08", "9".repeat(25)]) {
      const invalid = run("backup-db.sh", dbPath, rotation, "", keep);
      expect(invalid.status).toBe(1);
      expect(invalid.stderr).toContain("BACKUP_KEEP_COUNT");
      expect(invalid.stdout).toBe("");
      expect(fs.readdirSync(rotation)).toEqual(before);
    }
    for (const keep of [4, 1]) {
      const valid = run("backup-db.sh", dbPath, rotation, "list", String(keep));
      expect(valid.status, valid.stderr).toBe(2);
      expect(fs.readdirSync(rotation)).toHaveLength(keep);
      // Allow the next test to run during the same second.
      const latest = fs.readdirSync(rotation).find(name => !name.startsWith("bot-old-"))!;
      fs.renameSync(path.join(rotation, latest), path.join(rotation, `bot-old-snapshot-${keep}.db.gz`));
    }

    const listing = run("backup-db.sh", dbPath, path.join(root, "listing"), "list");
    expect(listing.status, listing.stderr).toBe(2);
    expect(listing.stderr).toContain("GAGAL membaca daftar remote");
    expect(await backupReport({ dbPath, backupDir: path.join(root, "listing") })).toContain("unggahan gagal");

    const backupDir = path.join(root, "partial");
    const partial = run("maintain-server.sh", dbPath, backupDir, "copy");
    expect(partial.status, partial.stderr).toBe(0);
    expect(partial.stderr).toContain("Maintenance lanjut");
    expect(partial.stdout).toContain("ran-maintenance");
    const monitor = dashboardSnapshot(root,false,1,"all").service.backup;
    expect(monitor?.monitor?.weekly).toMatchObject({source:"weekly",result:"failed",step:"upload"});
    expect(monitor?.weeklyOverdue).toBe(false);
    expect(monitor?.monitor?.history.filter(e=>e.result==="pending")).toHaveLength(0);
    const report = await backupReport({ dbPath, backupDir });
    expect(report).toContain("ukuran sesuai catatan");
    expect(report).toContain("unggahan gagal");
    expect(report).not.toMatch(/gdrive:test|bot-.*db.gz|rclone/);
    expect(fs.statSync(dbPath + ".backup-status.json").mode & 0o777).toBe(0o600);
    const snapshot = fs.readdirSync(backupDir).find((name) => name.endsWith(".db.gz"));
    expect(snapshot).toBeDefined();
    const restored = path.join(root, "restored.db");
    fs.writeFileSync(restored, gunzipSync(fs.readFileSync(path.join(backupDir, snapshot!))));
    const restoredDb = new DatabaseSync(restored, { readOnly: true });
    try {
      expect(restoredDb.prepare("SELECT count(*) AS n FROM wrapped_off").get()?.n).toBe(1);
      expect(restoredDb.prepare("SELECT value FROM sample").get()).toMatchObject({ value: 7 });
    } finally {
      restoredDb.close();
    }

    const valid = run("backup-db.sh", dbPath, path.join(root, "valid"), "");
    expect(valid.status, valid.stderr).toBe(0);
    expect(valid.stdout.indexOf("Integritas: gzip dan SQLite OK")).toBeGreaterThanOrEqual(0);
    expect(valid.stdout.indexOf("ran-upload")).toBeGreaterThan(valid.stdout.indexOf("Integritas: gzip dan SQLite OK"));

    const success = { dbPath, backupDir: path.join(root, "valid") };
    const status = await backupReport(success, Date.now() + 8 * 86_400_000);
    expect(status).toContain("8 hari");
    expect(status).toContain("unggahan berhasil");
    const [good] = fs.readdirSync(success.backupDir);
    const goodPath = path.join(success.backupDir, good!);
    const original = fs.readFileSync(goodPath);
    const corruptWrapped = new DatabaseSync(dbPath);
    try {
      corruptWrapped.exec("ALTER TABLE wrapped_meta RENAME COLUMN secret TO legacy_secret");
      const broken = run("backup-db.sh", dbPath, success.backupDir, "");
      expect(broken.status).toBe(1);
      expect(broken.stderr).toContain("wrapped_meta.secret");
      expect(broken.stdout).not.toContain("ran-upload");
      expect(fs.readFileSync(goodPath)).toEqual(original);
      corruptWrapped.exec("ALTER TABLE wrapped_meta RENAME COLUMN legacy_secret TO secret");
    } finally { corruptWrapped.close(); }
    const bad = new DatabaseSync(dbPath);
    try { bad.exec("ALTER TABLE reminders RENAME COLUMN message TO renamed"); } finally { bad.close(); }
    const rejected = run("backup-db.sh", dbPath, success.backupDir, "");
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("reminders.message");
    expect(rejected.stdout).not.toContain("ran-upload");
    expect(fs.readdirSync(success.backupDir)).toEqual([good]);
    expect(fs.readFileSync(goodPath)).toEqual(original);
    const failed = await backupReport(success);
    expect(failed).toContain("terakhir gagal");
    expect(failed).toContain("unggahan berhasil");
    fs.rmSync(success.backupDir, { recursive: true });
    expect(await backupReport(success)).toContain("Arsip lokal hilang");

    const invalidSource = path.join(root, "invalid.db");
    const invalidDb = new DatabaseSync(invalidSource);
    try {
      invalidDb.exec("CREATE TABLE missing_bot_schema (id INTEGER)");
    } finally {
      invalidDb.close();
    }

    const existingFiles = fs.readdirSync(backupDir);
    const invalid = run("maintain-server.sh", invalidSource, backupDir, "");
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("Verifikasi gagal");
    expect(invalid.stdout).not.toContain("ran-upload");
    expect(await backupReport({ dbPath: invalidSource, backupDir })).toContain("Belum ada snapshot");
    expect(invalid.stdout).not.toContain("ran-maintenance");
    expect(fs.readdirSync(backupDir)).toEqual(existingFiles);

    const missing = run("maintain-server.sh", path.join(root, "missing.db"), path.join(root, "missing"), "copy");
    expect(missing.status).toBe(1);
    expect(missing.stdout).not.toContain("ran-maintenance");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("checks the rclone config before upload and keeps paths and command output out of WhatsApp", async () => {
  const { createBackupCommand } = await import("../../src/commands/owner/backup.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-backup-config-"));
  try {
    const file = path.join(root, "db.sqlite");
    new BotDatabase(file).close();
    fs.writeFileSync(path.join(root, "rclone"), "#!/bin/sh\necho executed\nexit 1\n", { mode: 0o700 });
    const result = spawnSync("bash", ["scripts/backup-db.sh"], { encoding: "utf8", env: {
      PATH: root + ":" + process.env.PATH, DB_PATH: file, BACKUP_DIR: path.join(root, "backup"),
      RCLONE_CONFIG: path.join(root, "missing.conf"),
    } });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("konfigurasi rclone tidak dapat dibaca");
    expect(result.stdout).not.toContain("executed");
    const scriptPath = path.join(root, "backup.sh");
    fs.writeFileSync(scriptPath, "echo '/private/rclone.conf: permission denied' >&2\nexit 2\n");
    let reply = "";
    const cmd = createBackupCommand({ dbPath: file, scriptPath });
    await cmd.run({ react: async () => {}, reply: async (text: string) => { reply = text; } } as never, [], "");
    expect(reply).toContain("Backup Parsial");
    expect(reply).toContain("kepemilikan");
    expect(reply).not.toContain("/private");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it("locks the database across manual and scheduled backups through Drive and releases on termination", async () => {
  const { setTimeout: sleep } = await import("node:timers/promises");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-lock-"));
  const file = path.join(root, "test.db");
  const status = file + ".backup-status.json";
  const env = { PATH: root + ":" + process.env.PATH, DB_PATH: file, BACKUP_DIR: root + "/archives",
    RCLONE_CONFIG: root + "/mock.conf", BACKUP_KEEP_COUNT: "1", TEST_ROOT: root };
  let child: import("node:child_process").ChildProcess | undefined;
  try {
    new BotDatabase(file).close();
    fs.writeFileSync(env.RCLONE_CONFIG, "");
    fs.writeFileSync(root + "/sudo", "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    fs.writeFileSync(root + "/rclone", `#!/bin/sh
case "$3" in
  listremotes) echo gdrive: ;;
  copy) if [ "$HOLD" = yes ]; then touch "$TEST_ROOT/started"; exec sleep 20; fi ;;
esac
`, { mode: 0o700 });
    child = spawn("bash", ["scripts/backup-db.sh"], { detached: true, env: { ...env, HOLD: "yes" }, stdio: "ignore" });
    const done = once(child, "close");
    for (let i=0; i<100 && !fs.existsSync(root + "/started"); i++) await sleep(50);
    expect(fs.existsSync(root + "/started")).toBe(true);
    const pending = fs.readFileSync(status, "utf8");
    for (const script of ["backup-db.sh", "maintain-server.sh"]) {
      // Keep maintenance isolated even if a future change removes the lock.
      expect(spawnSync("bash", ["scripts/" + script], { env }).status).toBe(75);
      expect(fs.readFileSync(status, "utf8")).toBe(pending);
      await sleep(1050);
    }
    process.kill(-child.pid!, "SIGTERM");
    expect((await done)[0]).toBe(2);
    expect(JSON.parse(fs.readFileSync(status, "utf8")).snapshot.drive).toBe("failed");
    expect(spawnSync("bash", ["scripts/backup-db.sh"], { env }).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(status, "utf8")).snapshot.drive).toBe("uploaded");
    expect(fs.readdirSync(env.BACKUP_DIR)).toHaveLength(1);
  } finally {
    if (child?.pid && child.exitCode === null && !child.signalCode) process.kill(-child.pid, "SIGKILL");
    fs.rmSync(root, { recursive:true, force:true });
  }
}, 15000);

it("Bot 2: weekly OAuth refresh and manual .backup share account, config and destination", async () => {
  const { createBackupCommand } = await import("../../src/commands/owner/backup.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-backup-account-"));
  const home = path.join(root, "service home");
  const folder = path.join(home, ".config/rclone");
  const config = path.join(folder, "rclone.conf");
  const dbPath = path.join(root, "bot.db");
  const backupDir = path.join(root, "archives");
  const executable = (name: string, body: string) =>
    fs.writeFileSync(path.join(root, name), "#!/bin/bash\nset -eu\n" + body, { mode: 0o700 });
  try {
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(config, "initial", { mode: 0o600 });
    fs.mkdirSync(path.join(root, "scripts"));
    for (const name of ["backup-db.sh","backup-paths.mjs", "backup-status.mjs","verify-backup.mjs"]) {
      fs.copyFileSync("scripts/" + name, path.join(root, "scripts", name));
    }
    new BotDatabase(dbPath).close();

    // Simulate cron and systemd without needing real root privileges, PAM or a running unit.
    executable("id", 'if [[ "$#" == 1 ]]; then echo 0; elif [[ "$2" == bot_test ]]; then echo 1001; else echo 0; fi');
    executable("systemctl", `
[[ "$5" == wa-bot.service ]]
case "$3" in
  User) echo "$SERVICE_ACCOUNT" ;;
  WorkingDirectory) echo "$TEST_ROOT" ;;
  *) exit 1 ;;
esac`);
    executable("runuser", `
[[ "$1" == -u && "$2" == bot_test && "$3" == -- && "$4" == /bin/bash ]]
[[ ! -v HOME && ! -v XDG_CONFIG_HOME && ! -v ROOT_ONLY && "$5" == "$PWD/scripts/backup-db.sh" ]]
export PATH="$PWD:$PATH" HOME="$PWD/service home"
shift 3
exec "$@"`);
    executable("sudo", 'echo maintenance-ran');
    executable("rclone", `
[[ "$1" == --config && "$2" == "$HOME/.config/rclone/rclone.conf" ]]
case "$3" in
  listremotes) echo gdrive: ;;
  copy)
    [[ "$5" == gdrive:test ]]
    cat "$2" > "$2.tmp"
    echo refreshed >> "$2.tmp"
    mv "$2.tmp" "$2"
    cp "$4" "$HOME/upload.gz"
    ;;
  delete) [[ "$4" == gdrive:test ]] ;;
  *) exit 1 ;;
esac`);
    const env = {
      PATH: root + ":" + process.env.PATH, DB_PATH: dbPath, BACKUP_DIR: backupDir,
      BACKUP_RCLONE_REMOTE: "gdrive:test", BACKUP_KEEP_COUNT: "1",
    };
    const weekly = (account: string) => spawnSync("bash", ["scripts/maintain-server.sh", "--backup-only"], {
      encoding: "utf8", env: { ...env, ROOT_ONLY:"yes", TEST_ROOT:root, SERVICE_ACCOUNT:account,
        HOME:root, XDG_CONFIG_HOME:root },
    });
    for (const account of ["", "root", "other_uid_zero"]) {
      expect(weekly(account).status).toBe(1);
      expect(fs.existsSync(backupDir)).toBe(false);
    }
    const scheduled = weekly("bot_test");
    expect(scheduled.status, scheduled.stderr).toBe(0);
    expect(scheduled.stdout).not.toContain("maintenance-ran");
    expect(fs.readFileSync(config, "utf8")).toBe("initialrefreshed\n");
    const checkUpload = () => {
      const record = JSON.parse(fs.readFileSync(dbPath + ".backup-status.json", "utf8"));
      expect(record.snapshot.drive).toBe("uploaded");
      expect(fs.readFileSync(path.join(home, "upload.gz")).equals(
        fs.readFileSync(path.join(backupDir, record.snapshot.name)))).toBe(true);
      expect(fs.statSync(config).mode & 0o777).toBe(0o600);
      expect(fs.statSync(config).uid).toBe(fs.statSync(dbPath).uid);
      fs.unlinkSync(path.join(backupDir, record.snapshot.name));
      fs.unlinkSync(path.join(home, "upload.gz"));
    };
    checkUpload();

    for (const [key, value] of Object.entries({ ...env, HOME: home })) vi.stubEnv(key, value);
    vi.stubEnv("RCLONE_CONFIG", undefined);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    const manual = createBackupCommand({ dbPath, scriptPath:path.join(root,"scripts/backup-db.sh") });
    let reply = "";
    const ctx = { react: async () => {}, reply: async (text: string) => { reply = text; } } as never;
    await manual.run(ctx, [], "");
    expect(reply).toContain("Berhasil diunggah");
    expect(fs.readFileSync(config, "utf8")).toBe("initialrefreshed\nrefreshed\n");
    checkUpload();
    fs.chmodSync(config, 0o400);
    const partial = weekly("bot_test");
    expect(partial.status, partial.stderr).toBe(2);
    expect(partial.stderr).toContain("tidak dapat diperbarui");
    expect(partial.stdout).not.toContain("maintenance-ran");
    expect(fs.existsSync(path.join(home, "upload.gz"))).toBe(false);
    const failed = JSON.parse(fs.readFileSync(dbPath + ".backup-status.json", "utf8"));
    expect(failed.snapshot.drive).toBe("failed");
    expect(failed.monitor.history).toMatchObject([
      {source:"check", result:"failed",step:"config_write"},
      {source:"manual", result:"uploaded"},
      {source:"check", result:"uploaded"},
    ]);
    expect(failed.monitor.lastUploadAt).toBe(failed.monitor.history[1].at);
    expect(failed.monitor.weekly).toBeNull();
    fs.unlinkSync(path.join(backupDir, failed.snapshot.name));
    fs.chmodSync(config, 0o600);
    fs.chmodSync(folder, 0o500);
    await manual.run(ctx, [], "");
    expect(reply).toContain("Backup Parsial");
    expect(reply).toContain("foldernya");
    expect(reply).not.toContain(home);
    expect(fs.existsSync(path.join(home, "upload.gz"))).toBe(false);
    expect(await backupReport({ dbPath, backupDir })).toContain("unggahan gagal");
  } finally {
    vi.unstubAllEnvs();
    if (fs.existsSync(folder)) fs.chmodSync(folder, 0o700);
    fs.rmSync(root, { recursive:true, force:true });
  }
}, 15000);

it("Bot 2 checks a simulated Drive copy, tests temporary restore only after a match and expires evidence on new uploads", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"wa-drive-check-"));
  const db = path.join(root,"bot.db");
  try {
    const bot = new BotDatabase(db);
    try { bot.enableWrapped().preference("synthetic","off"); } finally { bot.close(); }
    const before = fs.readFileSync(db);
    const name = "bot-20261228-111111.db.gz";
    const local = path.join(root,name);
    const remote = path.join(root,"remote.gz");
    const tmp = path.join(root,"test-temp");
    fs.mkdirSync(tmp);
    fs.writeFileSync(path.join(root,"rclone"), `#!/bin/sh
[ "$1" = cat ] && [ "$2" = --count ] && [ "$4" = -- ] && [ "$5" = gdrive:test/${name} ] || exit 9
head -c "$3" "$REMOTE"
`, {mode:0o700});
    const env = {PATH:root+":"+process.env.PATH,DB_PATH:db,BACKUP_DIR:root,BACKUP_RCLONE_REMOTE:"gdrive:test",REMOTE:remote,TMPDIR:tmp};
    const status = (at:number)=>{
      fs.writeFileSync(db+".backup-status.json",JSON.stringify({
        updatedAt:at,failed:false,snapshot:{name,verifiedAt:at,size:fs.statSync(local).size,drive:"uploaded"},
      }));
    };
    const run = ()=>spawnSync(process.execPath,["scripts/check-drive-backup.mjs"],{env,encoding:"utf8"});
    const view = ()=>dashboardSnapshot(root,false,1,"all").service.backup?.check;
    fs.writeFileSync(local,gzipSync(before));
    const at = Date.now()-30000;
    status(at);
    expect(view()).toBeNull();
    fs.copyFileSync(local,remote);
    const ok=run();
    expect(ok.status,ok.stderr).toBe(0);
    expect(view()).toMatchObject({matched:true,restored:true});
    expect(fs.statSync(db+".backup-check.json").mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(db+".backup-check.json","utf8")).not.toMatch(/gdrive|\.gz|\.db/);
    status(at+1000);
    expect(view()).toBeNull();
    fs.writeFileSync(remote,Buffer.alloc(fs.statSync(local).size,1));
    expect(run().status).toBe(1);
    expect(view()).toMatchObject({matched:false,restored:null});
    fs.copyFileSync(remote,local);
    expect(run().status).toBe(1);
    expect(view()).toMatchObject({matched:true,restored:false});
    expect(fs.readdirSync(tmp)).toEqual([]);
    expect(fs.readFileSync(db).equals(before)).toBe(true);
  } finally {fs.rmSync(root,{recursive:true,force:true});}
});

it("isolates default archives, rotation and Drive restore by database on one host", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wa-backup-paths-"));
  try {
    fs.mkdirSync(path.join(root, "scripts"));
    for (const script of ["backup-db.sh", "verify-backup.mjs", "backup-paths.mjs", "backup-status.mjs", "check-drive-backup.mjs"]) {
      fs.copyFileSync("scripts/" + script, path.join(root, "scripts", script));
    }
    fs.writeFileSync(path.join(root, "rclone"), `#!/bin/sh
set -eu
case "$1" in
  listremotes) echo gdrive: ;;
  copy) echo "$3" > "$DB_PATH.dest"; mkdir -p "$DRIVE/$3"; cp "$2" "$DRIVE/$3/" ;;
  delete) echo "$2 $3 $4" > "$DB_PATH.rotation" ;;
  cat) head -c "$3" "$DRIVE/$5" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
    const destinations = new Set<string>();
    const runs = [];
    for (const file of ["data/bot.db", "data/dev/bot.db", "data/custom.db"]) {
      const dbPath = path.join(root, file);
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      new BotDatabase(dbPath).close();
      const env = { PATH: root + ":" + process.env.PATH, DB_PATH: dbPath, BACKUP_KEEP_COUNT: "1", DRIVE: root + "/mock" };
      const result = spawnSync("bash", ["scripts/backup-db.sh"], { cwd: root, env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      const dest = fs.readFileSync(dbPath + ".dest", "utf8").trim();
      if (file === "data/bot.db") expect(dest).toBe("gdrive:Backup-wabot/" + os.hostname().split(".")[0]);
      expect(fs.readFileSync(dbPath + ".rotation", "utf8").trim()).toBe(dest + " --max-depth 1");
      destinations.add(dest);
      runs.push(env);
    }
    expect(destinations.size).toBe(3);
    for (const env of runs) {
      const report = await backupReport({ dbPath: env.DB_PATH });
      expect(report).toContain("ukuran sesuai catatan");
      const check = spawnSync(process.execPath, ["scripts/check-drive-backup.mjs"], { cwd: root, env, encoding: "utf8" });
      expect(check.status, check.stderr).toBe(0);
      expect(check.stdout).toContain("pemulihan sementara lulus");
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 15000);
