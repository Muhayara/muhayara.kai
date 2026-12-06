import { pino, type Logger } from "pino";
import type { LogLevel } from "../config/env.js";

function canUsePrettyTransport(): boolean {
  if (process.env.NODE_ENV === "production" || !process.stdout.isTTY) {
    return false;
  }
  try {
    if (typeof import.meta.resolve === "function") {
      import.meta.resolve("pino-pretty");
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function createLogger(level: LogLevel = "info"): Logger {
  if (canUsePrettyTransport()) {
    return pino({
      level,
      transport: {
        target: "pino-pretty",
        options: {
          colorize: true,
          translateTime: "SYS:HH:MM:ss",
          ignore: "pid,hostname",
        },
      },
    });
  }
  return pino({ level });
}
