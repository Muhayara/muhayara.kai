import "dotenv/config";
import { z } from "zod";
import { extractDigits } from "../utils/jid.js";

const LogLevelSchema = z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]);
const AccessModeSchema = z.enum(["whitelist", "owner", "everyone", "self"]);
const GeminiThinkingLevelSchema = z.enum(["minimal", "low", "medium", "high", "xhigh"]);
const WaAuthMethodSchema = z.enum(["qr", "pairing"]);
const WaBrowserProfileSchema = z.enum(["web", "desktop", "android"]);
const AuthStorageSchema = z.enum(["file", "sqlite"]);

export type LogLevel = z.infer<typeof LogLevelSchema>;
export type AccessMode = z.infer<typeof AccessModeSchema>;
export type GeminiThinkingLevel = z.infer<typeof GeminiThinkingLevelSchema>;
export type WaAuthMethod = z.infer<typeof WaAuthMethodSchema>;
export type WaBrowserProfile = z.infer<typeof WaBrowserProfileSchema>;
export type AuthStorage = z.infer<typeof AuthStorageSchema>;

const dailyLimit = z.coerce.number().int().min(0).max(1_000_000).default(0);

export interface AppEnv {
  readonly dailyLimits?: { cloudconvert: number; groq: number; iloveapi: number; gemini: number };
  readonly botName: string;
  readonly prefixes: readonly string[];
  readonly ownerNumbers: readonly string[];
  readonly pairingNumber: string | null;
  readonly waAuthMethod: WaAuthMethod;
  readonly waBrowserProfile: WaBrowserProfile;
  readonly accessMode: AccessMode;
  readonly enabledCommands: readonly string[] | null;
  readonly blacklistedGroups?: readonly string[];
  readonly dmOnly: boolean;
  readonly logLevel: LogLevel;
  readonly gold?: { readonly socket: string; readonly groupJid: string; readonly communityJid: string };
  readonly dbPath: string;
  readonly backupDir?: string;
  readonly authStorage: AuthStorage;
  readonly authDir: string;
  readonly authDbPath: string;
  readonly cookiesDir: string;
  readonly rapidApiKey: string;
  readonly groqApiKey?: string;
  readonly cloudConvertApiKey?: string;
  readonly ilovePdfPublicKey?: string;
  readonly telegramBotToken?: string;
  readonly jerexdApiKeys: readonly string[];
  readonly redditProxyUrl: string;
  readonly redditProxySecret: string;
  readonly maxMediaMb: number;
  readonly downloadConcurrency: number;
  readonly geminiApiKey: string;
  readonly geminiModel: string;
  readonly geminiThinkingLevel: GeminiThinkingLevel;
  readonly geminiTimeoutMs: number;
  readonly stickerPackName: string;
  readonly stickerAuthor: string;
  readonly enableSoundSticker: boolean;
  readonly soundStickerMaxSec: number;
  readonly soundStickerMaxKb: number;
  readonly soundStickerMaxFps: number;
}

const parseBoolFlag = (defaultVal: "true" | "false") =>
  z
    .string()
    .optional()
    .default(defaultVal)
    .transform((v) => !["false", "0", "no", "off"].includes(v.trim().toLowerCase()));

const RawEnvSchema = z.object({
  BOT_NAME: z.string().trim().min(1).default("Muhayara.Kai"),
  PREFIXES: z.string().default(".,!,/"),
  OWNER_NUMBERS: z.string().optional().default(""),
  PAIRING_NUMBER: z.string().optional().default(""),
  WA_AUTH_METHOD: z
    .string()
    .optional()
    .default("qr")
    .transform((v) => v.trim().toLowerCase())
    .pipe(WaAuthMethodSchema),
  WA_BROWSER_PROFILE: z
    .string()
    .optional()
    .default("web")
    .transform((v) => v.trim().toLowerCase())
    .pipe(WaBrowserProfileSchema),
  ACCESS_MODE: AccessModeSchema.default("whitelist"),
  ENABLED_COMMANDS: z.string().optional().default(""),
  BLACKLISTED_GROUPS: z.string().optional().default(""),
  DM_ONLY: parseBoolFlag("true"),
  LOG_LEVEL: LogLevelSchema.default("info"),
  GOLD_SOCKET: z.string().trim().optional(),
  GOLD_GROUP_JID: z.string().trim().optional(),
  GOLD_COMMUNITY_JID: z.string().trim().optional(),
  BACKUP_DIR: z.string().trim().min(1).optional(),
  DB_PATH: z.string().trim().min(1).default("./data/bot.db"),
  AUTH_STORAGE: z
    .string()
    .optional()
    .default("file")
    .transform((v) => v.trim().toLowerCase())
    .pipe(AuthStorageSchema),
  AUTH_DIR: z.string().trim().min(1).default("./data/auth"),
  AUTH_DB_PATH: z.string().trim().min(1).default("./data/auth.db"),
  COOKIES_DIR: z.string().trim().min(1).default("./data/cookies"),
  RAPIDAPI_KEY: z.string().optional().default(""),
  CLOUDCONVERT_DAILY_LIMIT: dailyLimit,
  GROQ_DAILY_LIMIT: dailyLimit,
  ILOVEAPI_DAILY_LIMIT: dailyLimit,
  GEMINI_DAILY_LIMIT: dailyLimit,
  GROQ_API_KEY: z.string().trim().optional(),
  CLOUDCONVERT_API_KEY: z.string().trim().optional(),
  ILOVEPDF_PUBLIC_KEY: z.string().trim().optional(),
  TELEGRAM_BOT_TOKEN: z.string().trim().optional(),
  JEREXD_API_KEYS: z.string().optional().default(""),
  JEREXD_API_KEY: z.string().optional().default(""),
  REDDIT_PROXY_URL: z.string().optional().default(""),
  REDDIT_PROXY_SECRET: z.string().optional().default(""),
  MAX_MEDIA_MB: z.coerce.number().int().min(5).max(2000).default(200),
  DOWNLOAD_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().trim().min(1).default("gemini-4-hydrogen"),
  GEMINI_THINKING_LEVEL: z
    .string()
    .optional()
    .default("low")
    .transform((v) => v.trim().toLowerCase())
    .pipe(GeminiThinkingLevelSchema),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().min(10_000).max(180_000).default(45_000),
  STICKER_PACK_NAME: z.string().trim().min(1).default("Muhayara"),
  STICKER_AUTHOR: z.string().trim().min(1).default("IG: muhayara.kai"),
  ENABLE_SOUND_STICKER: parseBoolFlag("true"),
  SOUND_STICKER_MAX_SEC: z.coerce.number().int().min(1).max(30).default(30),
  SOUND_STICKER_MAX_KB: z.coerce.number().int().min(100).max(1000).default(950),
  SOUND_STICKER_MAX_FPS: z.coerce.number().int().min(1).max(120).default(24),
});

function parsePhoneList(raw: string): string[] {
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const digits = extractDigits(part);
    if (digits.length >= 8 && digits.length <= 16) {
      seen.add(digits);
    }
  }
  return [...seen];
}

function sanitizeSingleApiKey(rawVal: string | undefined): string {
  if (!rawVal) return "";
  const withoutInlineComment = rawVal.split("#")[0] ?? "";
  return withoutInlineComment.trim().replace(/^['"]|['"]$/g, "").trim();
}

export function extractJerexdApiKeys(raw: Record<string, string | undefined>): string[] {
  const collected: string[] = [];
  const pushKey = (candidate: string | undefined) => {
    const clean = sanitizeSingleApiKey(candidate);
    if (clean.length >= 6 && !collected.includes(clean)) {
      collected.push(clean);
    }
  };

  // 1. Comma-separated JEREXD_API_KEYS or single JEREXD_API_KEY
  for (const part of (raw.JEREXD_API_KEYS ?? "").split(",")) {
    pushKey(part);
  }
  pushKey(raw.JEREXD_API_KEY);

  // 2. Numbered keys such as jere_xd1, jere_xd2, JERE_XD1, JEREXD_API_KEY_1, etc.
  const numberedEntries = Object.entries(raw)
    .filter(([k]) => /^(?:jere_?xd|jerexd_?api_?key)_?\d+$/i.test(k.trim()))
    .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }));

  for (const [, val] of numberedEntries) {
    pushKey(val);
  }

  return collected;
}

export function parseEnv(raw: Record<string, string | undefined> = process.env): AppEnv {
  const parsed = RawEnvSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration (OWNER_NUMBERS / .env): ${details}`);
  }

  const data = parsed.data;
  let gold: AppEnv["gold"];
  if (data.GOLD_SOCKET && data.ACCESS_MODE !== "self") {
    const groupId = z.string().regex(/^\d+(?:-\d+)?@g\.us$/);
    const group = groupId.safeParse(data.GOLD_GROUP_JID);
    const community = groupId.safeParse(data.GOLD_COMMUNITY_JID);
    if (!group.success || !community.success || group.data === community.data) {
      throw new Error("Gold memerlukan GOLD_GROUP_JID dan GOLD_COMMUNITY_JID yang berbeda.");
    }
    gold = { socket: data.GOLD_SOCKET, groupJid: group.data, communityJid: community.data };
  }
  const ownerNumbers = parsePhoneList(data.OWNER_NUMBERS);
  if (ownerNumbers.length === 0 && data.ACCESS_MODE !== "self") {
    throw new Error(
      "Invalid OWNER_NUMBERS: masukkan minimal satu nomor telepon valid (8-16 digit, contoh: 6281234567890).",
    );
  }

  const parsedEnabledCommands = [
    ...new Set(
      data.ENABLED_COMMANDS.split(",")
        .map((c) => c.trim().replace(/^[.!/]+/, "").toLowerCase())
        .filter((c) => c.length > 0),
    ),
  ];
  const enabledCommands = parsedEnabledCommands.length > 0 ? parsedEnabledCommands : null;

  const blacklistedGroups = [
    ...new Set(
      data.BLACKLISTED_GROUPS.split(",")
        .map((g) => g.trim())
        .filter((g) => g.endsWith("@g.us")),
    ),
  ];

  const rawPairingDigits = extractDigits(data.PAIRING_NUMBER);
  let pairingNumber: string | null = null;
  if (data.PAIRING_NUMBER.trim().length > 0) {
    if (rawPairingDigits.length < 8 || rawPairingDigits.length > 16) {
      throw new Error("Invalid PAIRING_NUMBER: harus berupa 8-16 digit nomor internasional tanpa '+'.");
    }
    pairingNumber = rawPairingDigits;
  }

  const uniquePrefixes = [
    ...new Set(
      data.PREFIXES.split(",")
        .map((p) => p.trim())
        .filter((p) => p.length > 0),
    ),
  ].sort((a, b) => b.length - a.length);

  if (uniquePrefixes.length === 0) {
    throw new Error("Invalid PREFIXES: minimal satu prefix harus diatur.");
  }

  return {
    botName: data.BOT_NAME,
    prefixes: uniquePrefixes,
    ownerNumbers,
    pairingNumber,
    waAuthMethod: data.WA_AUTH_METHOD,
    waBrowserProfile: data.WA_BROWSER_PROFILE,
    accessMode: data.ACCESS_MODE,
    enabledCommands,
    blacklistedGroups,
    dmOnly: data.DM_ONLY,
    logLevel: data.LOG_LEVEL,
    gold,
    dbPath: data.DB_PATH,
    backupDir: data.BACKUP_DIR,
    authStorage: data.AUTH_STORAGE,
    authDir: data.AUTH_DIR,
    authDbPath: data.AUTH_DB_PATH,
    cookiesDir: data.COOKIES_DIR,
    rapidApiKey: data.RAPIDAPI_KEY.trim(),
    dailyLimits: {
      cloudconvert: data.CLOUDCONVERT_DAILY_LIMIT, groq: data.GROQ_DAILY_LIMIT,
      iloveapi: data.ILOVEAPI_DAILY_LIMIT, gemini: data.GEMINI_DAILY_LIMIT,
    },
    groqApiKey: data.GROQ_API_KEY,
    cloudConvertApiKey: data.CLOUDCONVERT_API_KEY,
    ilovePdfPublicKey: data.ILOVEPDF_PUBLIC_KEY,
    telegramBotToken: data.TELEGRAM_BOT_TOKEN,
    jerexdApiKeys: extractJerexdApiKeys(raw),
    redditProxyUrl: data.REDDIT_PROXY_URL.trim(),
    redditProxySecret: data.REDDIT_PROXY_SECRET.trim(),
    maxMediaMb: data.MAX_MEDIA_MB,
    downloadConcurrency: data.DOWNLOAD_CONCURRENCY,
    geminiApiKey: data.GEMINI_API_KEY.trim(),
    geminiModel: data.GEMINI_MODEL.trim(),
    geminiThinkingLevel: data.GEMINI_THINKING_LEVEL,
    geminiTimeoutMs: data.GEMINI_TIMEOUT_MS,
    stickerPackName: data.STICKER_PACK_NAME,
    stickerAuthor: data.STICKER_AUTHOR,
    enableSoundSticker: data.ENABLE_SOUND_STICKER,
    soundStickerMaxSec: data.SOUND_STICKER_MAX_SEC,
    soundStickerMaxKb: data.SOUND_STICKER_MAX_KB,
    soundStickerMaxFps: data.SOUND_STICKER_MAX_FPS,
  };
}
