import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const binaryCache = new Map<string, boolean>();

export function hasSystemBinary(binName: string): boolean {
  const cached = binaryCache.get(binName);
  if (cached !== undefined) return cached;

  const pathEnv = process.env.PATH ?? "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      binaryCache.set(binName, true);
      return true;
    } catch {
      // Continue scanning PATH
    }
  }
  binaryCache.set(binName, false);
  return false;
}

export interface SpawnResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function runYtDlp(args: readonly string[], timeoutMs: number = 180_000): Promise<SpawnResult> {
  if (!hasSystemBinary("yt-dlp")) {
    return Promise.reject(
      new Error(
        "Binary `yt-dlp` belum terpasang di sistem Linux. Install dengan: `sudo pacman -S yt-dlp ffmpeg`",
      ),
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn("yt-dlp", ["--no-exec", "--no-warnings", "--no-color", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3_000).unref();
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 5 * 1024 * 1024) {
        stdout += chunk;
      }
    });

    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 128 * 1024) {
        stderr += chunk;
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(forceKill);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

export function listDownloadedFiles(dirPath: string): string[] {
  if (!fs.existsSync(dirPath)) return [];
  return fs
    .readdirSync(dirPath)
    .filter((name) => !name.endsWith(".part") && !name.endsWith(".ytdl") && !name.endsWith(".temp"))
    .map((name) => path.join(dirPath, name))
    .filter((full) => {
      try {
        const st = fs.statSync(full);
        return st.isFile() && st.size > 0;
      } catch {
        return false;
      }
    })
    .sort();
}
