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

export function runYtDlp(args: readonly string[], timeoutMs: number = 180_000, startMs?: number, signal?: AbortSignal): Promise<SpawnResult> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  if (!hasSystemBinary("yt-dlp")) {
    return Promise.reject(
      new Error(
        "Binary `yt-dlp` belum terpasang di sistem Linux. Install dengan: `sudo pacman -S yt-dlp ffmpeg`",
      ),
    );
  }

  return new Promise((resolve, reject) => {
    // Stop a stalled lookup early, but keep the original limit for an active transfer/merge.
    const progress = startMs ? [
      "--progress", "--newline", "--progress-template", "download:WA_BYTES=%(progress.downloaded_bytes)s",
      "--retries", "1", "--extractor-retries", "1",
    ] : [];
    const child = spawn("yt-dlp", ["--no-exec", "--no-warnings", "--no-color", ...progress, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let forceKill: NodeJS.Timeout | undefined;

    const stop = () => {
      if (timedOut) return;
      timedOut = true;
      child.kill("SIGTERM");
      forceKill = setTimeout(() => {
        child.kill("SIGKILL");
      }, 3_000).unref();
    };
    signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, timeoutMs);
    let startup = startMs ? setTimeout(stop, startMs) : undefined;
    let tail = "";
    const observe = (chunk: string) => {
      if (!startup) return;
      tail += chunk;
      if (/WA_BYTES=[1-9]/.test(tail)) {
        clearTimeout(startup);
        startup = undefined;
      }
      tail = tail.slice(-20);
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    child.stdout.on("data", (chunk: string) => {
      observe(chunk);
      if (stdout.length < 5 * 1024 * 1024) {
        stdout += chunk;
      }
    });

    child.stderr.on("data", (chunk: string) => {
      observe(chunk);
      if (stderr.length < 128 * 1024) {
        stderr += chunk;
      }
    });

    const cleanup = () => {
      signal?.removeEventListener("abort", stop);
      clearTimeout(timer);
      clearTimeout(startup);
      clearTimeout(forceKill);
    };
    child.on("error", (err) => {
      cleanup();
      reject(signal?.aborted ? signal.reason : err);
    });

    child.on("close", (code) => {
      cleanup();
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code, stdout, stderr, timedOut });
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
