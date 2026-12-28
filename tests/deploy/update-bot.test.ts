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
    syncBuiltinESMExports();
  `);
  write("installed", "maintenance");
  write("systemctl", `#!/bin/bash
case "$1" in
  show) if [[ "$3" == User ]]; then id -un; else pwd; fi ;;
  is-active) [[ "$3" == wa-bot.service || "$3" == wa-bot-dashboard.service && -z "$OFF" ]] ;;
  *) exit 1 ;;
esac`);
  write("sudo", `#!/bin/bash
case "$1 $2" in
  "crontab -l") cat "$HOME/cron" ;;
  "crontab -") cat > "$HOME/cron" ;;
  "systemctl restart") echo "$*" >> "$HOME/log" ;;
  *) exit 1 ;;
esac`);
  write("pnpm", '#!/bin/bash\necho pnpm >> "$HOME/log"\nexit 1\n');
  write("cron", "# keep\n30 3 * * 0 " + repo + "/scripts/maintain-server.sh >> /var/log/test 2>&1\n@daily true\n");
  write("log", "");
  git(home, "init", "-qb", "main", "origin");
  fs.mkdirSync(path.join(origin, "scripts"));
  for (const name of ["update-bot.sh", "update-bot.mjs", "release.mjs"]) {
    fs.copyFileSync("scripts/" + name, path.join(origin, "scripts", name));
  }
  write("origin/scripts/backup-db.sh", 'echo "backup $DB_PATH" >> "$HOME/log"\nexit "${BACKUP:-0}"');
  write("origin/scripts/maintain-server.sh", "maintenance");
  for (const name of ["tsconfig.json", "tsconfig.build.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"])
    write("origin/" + name, "{}");
  write("origin/package.json", '{"type":"module"}');
  for (const file of ["index", "config/env", "dashboard/server"]) {
    for (const folder of ["src", "dist"]) fs.mkdirSync(path.dirname(path.join(origin, folder, file)), {recursive:true});
    write("origin/src/" + file + ".ts", "export {}");
    write("origin/dist/" + file + ".js", 'export function parseEnv() { if (process.env.INVALID) throw Error("secret"); }');
  }
  write("origin/dist/stale.js", "stale");
  publish(".gitignore", "dist/\ndata/\n.env\nnode_modules\n");
  git(home, "clone", "-q", origin, repo);
  fs.symlinkSync(path.resolve("node_modules"), path.join(repo, "node_modules"));
  write("bot/.env", "DB_PATH=data/test.db\n");
  const run = (args: string[] = [], extra = {}, input = "") => spawnSync(
    fs.existsSync(path.join(home, "update-wa")) ? "./update-wa" : "./bot/scripts/update-bot.sh", args,
    { cwd: home, env: { ...env, ...extra }, encoding: "utf8", input, timeout: 5000 });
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
  expect(read("log")).not.toContain("pnpm");
  expect(invalid.stderr).not.toContain("secret");
  expect(read("log")).not.toContain("restart");
  expect(run().status).toBe(0);
  write("log", "");
  const log = read("bot/data/diagnostics/deployments.json");
  expect(log).not.toContain("secret");
  expect(JSON.parse(log)).toMatchObject([
    {result:"success",step:"restart",from:"unknown",to:target.slice(0,10)},
    {result:"failed",step:"validate",from:"unknown"},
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
