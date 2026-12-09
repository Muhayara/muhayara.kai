import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

it("rotates live output, logs the crash status, restarts and forwards SIGTERM", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "wabot-supervisor-"));
  const script = path.join(root, "deploy/chroot/run-wabot.sh");
  const log = path.join(root, "data/logs/wabot.log");
  const limit = 5 * 1024 * 1024;
  let supervisor: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  try {
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.copyFileSync("deploy/chroot/run-wabot.sh", script);
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "dist/index.js"), `
      const fs = require("node:fs");
      if (fs.existsSync("restart")) {
        console.log("restarted");
        process.on("SIGTERM", () => { console.log("stopped"); process.exit(0); });
        setInterval(() => {}, 1000);
      } else {
        process.stdout.write(Buffer.alloc(${limit}, 65), () => console.error("rotated-live"));
        setInterval(() => { if (fs.existsSync("restart")) process.exit(7); }, 20);
      }
    `);
    supervisor = spawn("sh", [script], { stdio: "ignore" });
    exited = once(supervisor, "exit");
    const contents = () => fs.readFileSync(log, "utf8");
    await vi.waitFor(() => expect(contents()).toBe("rotated-live\n"), { timeout: 5000 });
    expect(fs.readFileSync(log + ".1").equals(Buffer.alloc(limit, 65))).toBe(true);
    fs.writeFileSync(path.join(root, "restart"), "");
    await vi.waitFor(() => expect(contents()).toContain("(kode 7)"), { timeout: 5000 });
    await vi.waitFor(() => expect(contents()).toContain("restarted"), { timeout: 8000 });
    supervisor.kill("SIGTERM");
    expect(await exited).toEqual([0, null]);
    expect(contents()).toMatch(/stopped\n$/);
    expect(contents().match(/Restart dalam/g)).toHaveLength(1);
  } finally {
    if (supervisor && supervisor.exitCode === null && supervisor.signalCode === null) {
      supervisor.kill("SIGTERM");
      await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 25_000);
