import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "wa-update-"));
  roots.push(home);
  const repo = path.join(home, "bot");
  const origin = path.join(home, "origin");
  const env = { PATH: home + ":" + process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1",
    NODE_OPTIONS: "--import=" + home + "/fixture.mjs" };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { env, cwd, encoding: "utf8" }).trim();
  const write = (name: string, body: string) =>
    fs.writeFileSync(path.join(home, name), body, { mode: 0o755 });
  const read = (name: string) => fs.readFileSync(path.join(home, name), "utf8");
  const publish = (name: string, body: string) => {
    fs.writeFileSync(path.join(origin, name), body);
    if (name !== "src/index.ts") execFileSync(process.execPath, ["--input-type=module", "-e",
      'import {pack,inputs} from "./scripts/release.mjs";pack("release.json",inputs().digest)'], { cwd: origin, env });
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "release");
    return git(origin, "rev-parse", "HEAD");
  };
  // Only the fixture's fake installed file looks root-owned. No actual sudo or cron.
  write("fixture.mjs", `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const file = "/usr/local/sbin/wa-bot-maintain";
    const original = fs.lstatSync;
    fs.lstatSync = (p, ...args) => p === file ? { isFile: () => true, uid: 0, mode: 0o755 } : original(p, ...args);
    const read = fs.readFileSync;
    fs.readFileSync = (p, ...args) => read(p === file ? process.env.HOME + "/installed" : p, ...args);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (process.env.FAIL === "install" && from.endsWith("/candidate") && to === "dist") throw Error("install");
      return rename(from, to);
    };
    syncBuiltinESMExports();
    // Advance the readiness clock without sleeping or contacting a live dashboard.
    let now = 0;
    Object.defineProperty(performance, "now", {value: () => now});
    globalThis.setTimeout = (fn, ms) => { now += ms; queueMicrotask(fn); };
    globalThis.fetch = async (url, options) => {
      if (options.redirect !== "error" || options.headers.authorization) throw Error("unsafe probe");
      const home = process.env.HOME;
      const mode = read(home + "/mode", "utf8").trim();
      fs.appendFileSync(home + "/checks", "http\\n");
      if (url === "http://127.0.0.1:3847/")
        return new Response("test", {status:mode==="dashboard"?503:200,headers:{"content-type":"text/html"}});
      if (url !== "http://127.0.0.1:3847/api/queues") throw Error("unexpected request");
      if (options.headers["cf-ray"]) return new Response(null,{status:mode==="tunnel"?401:403});
      if (options.headers["x-wa-probe"] !== "auth") throw Error("missing probe");
      return new Response(null,{status:mode==="anonymous"?200:401,
        headers:mode==="keys"?{}:{"x-wa-auth-ready":"1"}});
    };
  `);
  write("installed", "maintenance");
  write("systemctl", `#!/bin/bash
case "$1" in
  show) case "$3" in
    User) id -un ;;
    WorkingDirectory) pwd ;;
    MainPID)
      if [[ $(cat "$HOME/mode") == crash && -f "$HOME/seen" ]]; then echo 456; else echo 123; fi
      touch "$HOME/seen" ;;
    *) exit 1 ;;
  esac ;;
  is-active) [[ "$3" == wa-bot.service || "$3" == wa-bot-dashboard.service && -z "$OFF" ]] ;;
  *) exit 1 ;;
esac`);
  write("sudo", String.raw`#!/bin/bash
case "$1 $2" in
  "crontab -l") cat "$HOME/cron" ;;
  "crontab -") cat > "$HOME/cron" ;;
  "systemctl restart")
    echo "$*" >> "$HOME/log"
    if [[ $(grep -c restart "$HOME/log") == 1 ]]; then mode=$FAIL; else mode=$RECOVERY; fi
    echo "$mode" > "$HOME/mode"
    case "$mode" in
      restart) exit 1 ;;
      edit) echo custom > scripts/maintain-server.sh; exit 1 ;;
      stale) exit 0 ;;
      marker) mkdir dist/.wa-bot-deployed ;;
    esac
    build=$(git rev-parse HEAD | cut -c1-10)
    [[ $mode != wrong ]] || build=deadbeef00
    now=$(date +%s%3N)
    state='"state":"open","connected":true'
    [[ $mode != offline ]] || state='"state":"reconnecting","connected":false'
    echo "{$state,\"updatedAtMs\":$now,\"monitoring\":{\"queueEpoch\":$now,\"build\":\"$build\"}}" > data/wa-health.json ;;
  *) exit 1 ;;
esac`);
  write("pnpm", '#!/bin/bash\necho pnpm >> "$HOME/log"\nexit 1\n');
  write("cron", "# keep\n30 3 * * 0 " + repo + "/scripts/maintain-server.sh >> /var/log/test 2>&1\n@daily true\n");
  write("log", "");
  write("checks", "");
  git(home, "init", "-qb", "main", "origin");
  fs.mkdirSync(path.join(origin, "scripts"));
  fs.mkdirSync(path.join(origin, "deploy"));
  write("origin/deploy/rollback-generation", "1");
  for (const name of ["update-bot.sh", "update-bot.mjs", "release.mjs", "verify-rollback.mjs"]) {
    fs.copyFileSync("scripts/" + name, path.join(origin, "scripts", name));
  }
  write("origin/scripts/backup-db.sh", 'echo "backup $DB_PATH" >> "$HOME/log"\nexit "${BACKUP:-0}"');
  write("origin/scripts/maintain-server.sh", "maintenance");
  for (const name of ["tsconfig.json", "tsconfig.build.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"])
    write("origin/" + name, "{}");
  write("origin/package.json", '{"type":"module"}');
  const { files } = JSON.parse(fs.readFileSync("release.json", "utf8"));
  for (const file of ["index", "config/env", "dashboard/server", "services/db/store", "services/wrapped",
    "services/group-access", "services/downloader/types", "utils/jid"]) {
    for (const folder of ["src", "dist"]) fs.mkdirSync(path.dirname(path.join(origin, folder, file)), {recursive:true});
    write("origin/src/" + file + ".ts", "export {}");
    write("origin/dist/" + file + ".js", file.startsWith("services/") || file.startsWith("utils/")
      ? files[file + ".js"] : 'export function parseEnv() { if (process.env.INVALID) throw Error("secret"); }');
  }
  write("origin/dist/stale.js", "stale");
  publish(".gitignore", "dist/\ndata/\n.env\nnode_modules\n");
  git(home, "clone", "-q", origin, repo);
  fs.cpSync(path.join(origin, "dist"), path.join(repo, "dist"), {recursive:true});
  write("bot/dist/build-info.json", JSON.stringify({commit:git(repo,"rev-parse","HEAD")}));
  fs.mkdirSync(path.join(repo, "data"));
  write("bot/data/test.db", "local data");
  fs.symlinkSync(path.resolve("node_modules"), path.join(repo, "node_modules"));
  write("bot/.env", "DB_PATH=data/test.db\n");
  const run = (args: string[] = [], extra = {}, input = "") => spawnSync(
    fs.existsSync(path.join(home, "update-wa")) ? "./update-wa" : "./bot/scripts/update-bot.sh", args,
    { cwd: home, env: { ...env, ...extra }, encoding: "utf8", input, timeout: 10000 });
  return { run, read, write, publish, head: () => git(repo, "rev-parse", "HEAD") };
}

it("installs a shortcut, migrates one approved cron path, fetches Git and skips repeat restarts", () => {
  const { run, read, write, publish, head } = fixture();
  const old = read("cron");
  const first = run(["--setup"], {}, "ya\n");
  expect(first.status, first.stderr).toBe(0);
  expect(read("cron")).toBe(old.replace(/\/[^ ]+\/scripts\/maintain-server\.sh/, "/usr/local/sbin/wa-bot-maintain"));
  expect(read("log")).toBe("backup data/test.db\nsystemctl restart wa-bot.service wa-bot-dashboard.service\n");
  write("log", "");
  write("mode", "anonymous");
  expect(run().stderr).toContain("Dashboard belum siap");
  write("mode", "");
  expect(run(["--setup"]).status).toBe(0);
  expect(read("log")).toBe("");
  const target = publish("new.txt", "new release");
  const result = run([], { OFF: "1", BACKUP: "2" });
  expect(result.status, result.stderr).toBe(0);
  expect(head()).toBe(target);
  expect(read("log")).toContain("systemctl restart wa-bot.service\n");
  expect(read("log")).not.toContain("dashboard");
  expect(read("log")).not.toMatch(/install|build/);
  expect(read("bot/release.json")).not.toContain("stale.js");
  expect(JSON.parse(read("bot/dist/build-info.json")).commit).toBe(target);
  expect(run().status).toBe(0);
  const releases = JSON.parse(read("bot/data/diagnostics/deployments.json"));
  expect(releases).toHaveLength(2);
  expect(releases[0]).toMatchObject({result:"success",step:"restart",to:target.slice(0,10),from:releases[1].to});
  publish("src/index.ts", "export const changed = 1;");
  expect(run().stderr).toContain("Paket tidak sesuai");
  expect(head()).toBe(target);
  expect(JSON.parse(read("bot/dist/build-info.json")).commit).toBe(target);
  expect(read("bot/.env")).toBe("DB_PATH=data/test.db\n");
}, 15000);

it("keeps cron intact on decline, duplicate schedules and unknown maintenance contents", () => {
  const { run, read, write } = fixture();
  const before = read("cron");
  expect(run(["--setup"], {}, "n\n").status).toBe(0);
  expect(read("cron")).toBe(before);
  write("installed", "different");
  expect(run(["--setup"], {}, "y\n").status).toBe(1);
  expect(read("cron")).toBe(before);
  write("installed", "maintenance");
  write("cron", before + before);
  expect(run(["--setup"], {}, "y\n").status).toBe(1);
  expect(read("cron")).toBe(before + before);
}, 15000);

it("stops on unsafe releases or failure, and retries failed validation without restarting early", () => {
  const { run, read, write, publish, head } = fixture();
  const before = head();
  const target = publish("new.txt", "release");
  expect(run([], { BACKUP: "1" }).status).toBe(1);
  expect(head()).toBe(before);

  const invalid = run([], { INVALID: "yes" });
  expect(invalid.status).toBe(1);
  expect(head()).toBe(before);
  expect(read("log")).not.toContain("pnpm");
  expect(invalid.stderr).not.toContain("secret");
  expect(read("log")).not.toContain("restart");
  expect(run().status).toBe(0);
  write("log", "");
  const log = read("bot/data/diagnostics/deployments.json");
  expect(log).not.toContain("secret");
  expect(JSON.parse(log)).toMatchObject([
    {result:"success",step:"restart",from:before.slice(0,10),to:target.slice(0,10)},
    {result:"failed",step:"validate",from:before.slice(0,10),rollback:"restored"},
    {result:"failed",step:"backup"},
  ]);
  publish("pnpm-lock.yaml", "changed");
  expect(run().stderr).toContain("Dependensi berubah");
  publish(".env.example", "NEW_KEY=");
  expect(run().status).toBe(1);
  write("bot/new.txt", "user edit");
  expect(run().stderr).toContain("bersih");
  expect(read("bot/new.txt")).toBe("user edit");
  expect(head()).toBe(target);
  expect(read("log")).toBe("");
}, 15000);

it.each(["restart","crash","wrong","stale","dashboard","anonymous","tunnel","keys","marker"])(
  "Bot 2: restores Git, build and active services once after %s failure", mode => {
    const { run, read, write, publish, head } = fixture();
    const before = head();
    const info = read("bot/dist/build-info.json");
    const oldMarker = before + "\n" + info;
    write("bot/dist/.wa-bot-deployed", oldMarker);
    write("origin/dist/index.js", "export const candidate = true;");
    const target = publish("dashboard.txt", "new");
    write("bot/data/wa-health.json", JSON.stringify({ state:"open", connected:true, updatedAtMs:Date.now(),
      monitoring:{queueEpoch:1, build:target.slice(0,10)} }));
    const result = run([], {FAIL:mode});
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("dipulihkan");
    expect(head()).toBe(before);
    expect(read("bot/dist/index.js")).not.toContain("candidate");
    expect(read("bot/dist/build-info.json")).toBe(info);
    expect(read("bot/dist/.wa-bot-deployed")).toBe(oldMarker);
    expect(read("bot/data/test.db")).toBe("local data");
    expect(read("bot/.env")).toBe("DB_PATH=data/test.db\n");
    expect(read("log")).toBe("backup data/test.db\n" +
      "systemctl restart wa-bot.service wa-bot-dashboard.service\n".repeat(2));
    expect(JSON.parse(read("bot/data/diagnostics/deployments.json"))).toMatchObject([{
      from:before.slice(0,10),to:target.slice(0,10),result:"failed",step:"restart",rollback:"restored",
    }]);
    if (mode === "restart") {
      const retry = run();
      expect(retry.status, retry.stderr).toBe(0);
      expect(head()).toBe(target);
      expect(read("bot/dist/index.js")).toContain("candidate");
      expect(read("bot/.git/wa-bot-previous-dist/.wa-bot-deployed")).toBe(oldMarker);
    }
  }, 20000);

it("keeps an inactive dashboard off and reports a reconnecting WA separately", () => {
  const { run, read, publish, head } = fixture();
  const target = publish("new.txt","update");
  const result = run([], {OFF:"1",FAIL:"offline"});
  expect(result.status, result.stderr).toBe(0);
  expect(result.stderr).toContain("koneksi WhatsApp masih menunggu");
  expect(read("checks")).toBe("");
  expect(read("log")).toBe("backup data/test.db\nsystemctl restart wa-bot.service\n");
  expect(head()).toBe(target);
}, 15000);

it("recovers the original dist if the second rename fails without restarting any unit", () => {
  const { run, read, write, publish, head } = fixture();
  const before = head();
  const installed = read("bot/dist/build-info.json");
  write("bot/data/session", "unchanged");
  publish("new.txt", "update");
  const result = run([], {FAIL:"install"});
  expect(result.status).toBe(1);
  expect(head()).toBe(before);
  expect(read("bot/dist/build-info.json")).toBe(installed);
  expect(read("bot/data/session")).toBe("unchanged");
  expect(read("log")).toBe("backup data/test.db\n");
  expect(JSON.parse(read("bot/data/diagnostics/deployments.json"))[0]).toMatchObject({
    result:"failed",step:"install",rollback:"restored",
  });
}, 15000);

it("leaves the old build in place and reports a failed recovery without retry loops", () => {
  const { run, read, publish, head } = fixture();
  const before = head();
  publish("new.txt", "update");
  const result = run([], {OFF:"1",FAIL:"restart",RECOVERY:"wrong"});
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Rollback tidak terkonfirmasi");
  expect(head()).toBe(before);
  expect(JSON.parse(read("bot/dist/build-info.json")).commit).toBe(before);
  expect(JSON.parse(read("bot/data/diagnostics/deployments.json"))[0].rollback).toBe("failed");
  expect(read("log")).toBe("backup data/test.db\n" + "systemctl restart wa-bot.service\n".repeat(2));
}, 15000);

it("never discards concurrent operator edits on a failed restart", () => {
  const { run, read, publish } = fixture();
  publish("new.txt", "update");
  const result = run([], {FAIL:"edit"});
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("Perubahan lokal dipertahankan");
  expect(read("bot/scripts/maintain-server.sh")).toBe("custom\n");
  expect(JSON.parse(read("bot/data/diagnostics/deployments.json"))[0].rollback).toBe("failed");
}, 15000);

it("blocks a declared incompatible migration before backup or deployment", () => {
  const { run, read, publish, head } = fixture();
  const before = head();
  publish("deploy/rollback-generation","2");
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("rollback-generation");
  expect(head()).toBe(before);
  expect(read("log")).toBe("");
});

it("detects an undeclared dropped column on a disposable SQLite database before restarting", () => {
  const { run, read, write, publish, head } = fixture();
  const before = head();
  const store = "origin/dist/services/db/store.js";
  write(store, read(store) + `
    const open = BotDatabase.prototype.enableWrapped;
    BotDatabase.prototype.enableWrapped = function () {
      this.sqlite.exec("ALTER TABLE audit_logs DROP COLUMN actor_name");
      return open.call(this);
    };`);
  publish("new.txt", "update");
  const result = run();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("kompatibilitas SQLite");
  expect(read("log")).toBe("backup data/test.db\n");
  expect(read("bot/data/test.db")).toBe("local data");
  expect(head()).toBe(before);
}, 15000);
