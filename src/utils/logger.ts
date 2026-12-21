import { pino, type Logger, type DestinationStream } from "pino";
import type { LogLevel } from "../config/env.js";

const privateField = /^(?:chatId|sender(?:Id|Pn|Lid)?|owner(?:Id|Numbers?)?|actor(?:Name|Id)|participant(?:Alt)?|pushName|phone(?:Number)?|pairingNumber|remoteJid(?:Alt)?|jid|lid|pn|url|uri|link|directPath|body|prompt|data|stack|headers|credentials|cookie|authorization|.*(?:password|secret|token|api[_-]?key|mediaKey)s?)$/i;

export function safeLogText(text: string): string {
  return text
    .replace(/(?:https?|wss?)(?::|%3a)(?:\/|%2f){2}[^\s<>"']+/gi, "[url]")
    .replace(/(?:bearer|basic)\s+\S+/gi, "[credential]")
    .replace(/\b(?:[\w-]{0,40}(?:key|secret|signature|token|password|cookie))\s*[:=]\s*["']?[^"'\s,;&]+/gi, "[credential]")
    .replace(/\b(?:AIza[\w-]{20,}|gsk_[\w-]{12,})/g, "[credential]")
    .replace(/\b[\w.+-]+(?:(?::|%3a)\d+)?(?:@|%40)(?:s\.whatsapp\.net|lid|g\.us|c\.us|newsletter|broadcast)\b/gi, "[jid]")
    .replace(/\+?\d(?:[ ()-]?\d){7,}/g, "[number]");
}

function scrub(value: unknown, depth = 0): unknown {
  if (depth > 10) return "[hidden]";
  if (typeof value === "string") return safeLogText(value);
  if (Array.isArray(value)) return value.map(item => scrub(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [
    safeLogText(key), privateField.test(key) ? "[hidden]" : scrub(field, depth + 1),
  ]));
}

// Final JSON includes child bindings, serialized errors and formatted arguments.
// Scrub once before either stdout or the pretty transport sees the record.
function streamWrite(line: string) {
  try { return JSON.stringify(scrub(JSON.parse(line))) + "\n"; }
  catch { return '{"level":40,"msg":"Log tidak dapat disamarkan."}\n'; }
}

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

export function createLogger(level: LogLevel = "info", destination?: DestinationStream): Logger {
  const hooks = { streamWrite };
  if (destination) return pino({ level, hooks }, destination);
  if (canUsePrettyTransport()) {
    return pino({
      level, hooks,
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
  return pino({ level, hooks });
}
