import fs from "node:fs";
import { GoogleGenAI } from "@google/genai";
import PQueue from "p-queue";
import type { Logger } from "pino";
import type { AppEnv } from "../../config/env.js";
import type { AuditService } from "../audit/audit-service.js";
import type { BotDatabase } from "../db/store.js";
import type { QueueSnapshot } from "../health/health-service.js";

export interface GeminiModelSpec {
  readonly id: string;
  readonly label: string;
  readonly tier: "Free & Paid" | "Paid Only";
  readonly summary: string;
  readonly supportsVision: boolean;
}

export const SUPPORTED_GEMINI_MODELS: readonly GeminiModelSpec[] = [
  {
    id: "gemini-4-hydrogen",
    label: "Gemini 4 Hydrogen (Default)",
    tier: "Free & Paid",
    summary: "1M token — cepat, seimbang & akurat untuk asisten harian, agentic, dan Vision gambar.",
    supportsVision: true,
  },
  {
    id: "gemini-4-argon",
    label: "Gemini 4 Argon",
    tier: "Free & Paid",
    summary: "1M token — penalaran frontier efisien untuk coding interaktif, analisis teknis & riset.",
    supportsVision: true,
  },
  {
    id: "gemini-4-neon",
    label: "Gemini 4 Neon",
    tier: "Paid Only",
    summary: "1M token — kecerdasan frontier dengan penyelesaian tugas end-to-end berkecepatan tinggi.",
    supportsVision: true,
  },
  {
    id: "gemini-4-carbon",
    label: "Gemini 4 Carbon (Flagship)",
    tier: "Paid Only",
    summary: "1M token — penalaran terdalam untuk arsitektur kode rumit, pembuktian sains & audit keamanan.",
    supportsVision: true,
  },
  {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    tier: "Free & Paid",
    summary: "1M token — paling cepat & paling hemat kuota untuk tanya jawab ringan berfrekuensi tinggi.",
    supportsVision: true,
  },
  {
    id: "gemini-3.1-flash-lite",
    label: "Gemini 3.1 Flash-Lite",
    tier: "Free & Paid",
    summary: "Ultra-ringan untuk pemrosesan teks cepat.",
    supportsVision: true,
  },
  {
    id: "gemma-4-31b-it",
    label: "Gemma 4 31B IT (Open Model)",
    tier: "Free & Paid",
    summary: "Model terbuka Gemma 4 Dense 31B parameter.",
    supportsVision: true,
  },
  {
    id: "gemma-4-26b-a4b-it",
    label: "Gemma 4 26B-A4B MoE (Open Model)",
    tier: "Free & Paid",
    summary: "Model terbuka Gemma 4 Mixture-of-Experts (26B total / 4B parameter aktif).",
    supportsVision: true,
  },
] as const;

const DEPRECATED_MODEL_PREFIXES = [
  "gemini-1.5",
  "gemini-2.0",
  "gemini-2.5",
  "gemini-3.5-flash",
  "gemini-3.7-flash",
] as const;

const ACTIVE_MODEL_SETTING_KEY = "ai.active_model";

export type InteractionContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mime_type: string };

export interface InteractionClientLike {
  interactions: {
    create(params: {
      model: string;
      input: string | readonly InteractionContentBlock[];
      system_instruction?: string;
      previous_interaction_id?: string;
    }): Promise<{
      id?: string;
      output_text?: string | null;
      outputText?: string | null;
      steps?: ReadonlyArray<{
        type?: string;
        content?: ReadonlyArray<{ type?: string; text?: string }>;
      }>;
    }>;
  };
}

export function normalizeGeminiModelId(rawModel: string): {
  readonly model: string;
  readonly substitutedFrom: string | null;
} {
  const cleaned = rawModel.trim().toLowerCase();
  if (!cleaned) {
    return { model: "gemini-4-hydrogen", substitutedFrom: null };
  }

  const isDeprecated = DEPRECATED_MODEL_PREFIXES.some(
    (prefix) =>
      cleaned === prefix ||
      (cleaned.startsWith(prefix) && cleaned !== "gemini-3.5-flash-lite"),
  );

  if (isDeprecated) {
    return { model: "gemini-4-hydrogen", substitutedFrom: cleaned };
  }

  return { model: cleaned, substitutedFrom: null };
}

export function isSupportedGeminiModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return SUPPORTED_GEMINI_MODELS.some((m) => m.id === normalized);
}

export function buildInteractionInput(params: {
  readonly prompt: string;
  readonly quotedText?: string | null;
  readonly imageBase64?: string | null;
  readonly imageMimeType?: string | null;
}): string | readonly InteractionContentBlock[] {
  const cleanQuoted = (params.quotedText ?? "").trim();
  const combinedPrompt = cleanQuoted
    ? `[Konteks pesan yang di-reply]:\n"${cleanQuoted.slice(0, 3_000)}"\n\n[Instruksi/Pertanyaan]:\n${params.prompt}`
    : params.prompt;

  if (params.imageBase64 && params.imageMimeType) {
    return [
      { type: "text", text: combinedPrompt },
      {
        type: "image",
        data: params.imageBase64,
        mime_type: params.imageMimeType,
      },
    ];
  }

  return combinedPrompt;
}

export function extractInteractionOutputText(response: {
  output_text?: string | null;
  outputText?: string | null;
  steps?: ReadonlyArray<{
    type?: string;
    content?: ReadonlyArray<{ type?: string; text?: string }>;
  }>;
}): string {
  if (typeof response.output_text === "string" && response.output_text.trim().length > 0) {
    return response.output_text.trim();
  }
  if (typeof response.outputText === "string" && response.outputText.trim().length > 0) {
    return response.outputText.trim();
  }

  if (Array.isArray(response.steps)) {
    const chunks: string[] = [];
    for (const step of response.steps) {
      if (step.type !== "model_output" || !Array.isArray(step.content)) continue;
      for (const part of step.content) {
        if (part.type === "text" && typeof part.text === "string" && part.text.length > 0) {
          chunks.push(part.text);
        }
      }
    }
    const joined = chunks.join("\n").trim();
    if (joined.length > 0) return joined;
  }

  return "";
}

function normalizeVisionMimeType(rawMime: string): string {
  const lower = rawMime.toLowerCase().split(";")[0]?.trim() ?? "";
  if (lower === "image/png" || lower === "image/webp" || lower === "image/gif") {
    return lower;
  }
  return "image/jpeg";
}

export interface AskAiParams {
  readonly chatId: string;
  readonly actorId: string;
  readonly actorName: string;
  readonly prompt: string;
  readonly quotedText?: string | null;
  readonly imageFilePath?: string | null;
  readonly imageMimeType?: string | null;
}

export interface AskAiResult {
  readonly answer: string;
  readonly model: string;
  readonly turnsCount: number;
  readonly usedVision: boolean;
  readonly sessionResetRecovered: boolean;
}

export class AiService {
  private readonly client: InteractionClientLike | null;
  private readonly chatLocks = new Map<string, PQueue>();
  private activeModel: string;
  private activeRunning = 0;

  constructor(
    private readonly env: AppEnv,
    private readonly store: BotDatabase,
    private readonly logger: Logger,
    private readonly audit?: AuditService,
    injectedClient?: InteractionClientLike,
  ) {
    const savedModel = store.getSetting(ACTIVE_MODEL_SETTING_KEY);
    const initialRaw = savedModel || env.geminiModel;
    const normalized = normalizeGeminiModelId(initialRaw);
    this.activeModel = normalized.model;

    if (normalized.substitutedFrom) {
      logger.warn(
        { deprecatedModel: normalized.substitutedFrom, activeModel: this.activeModel },
        "Model Gemini lawas/deprecated terdeteksi, otomatis dialihkan ke gemini-4-hydrogen.",
      );
    }

    if (injectedClient) {
      this.client = injectedClient;
    } else if (
      env.geminiApiKey.length > 10 &&
      env.geminiApiKey !== "your_gemini_api_key_here"
    ) {
      this.client = new GoogleGenAI({
        apiKey: env.geminiApiKey,
      }) as unknown as InteractionClientLike;
    } else {
      this.client = null;
    }
  }

  public get isConfigured(): boolean {
    return this.client !== null;
  }

  public getActiveModel(): string {
    return this.activeModel;
  }

  public setActiveModel(rawModel: string, actorId: string, actorName?: string): {
    readonly model: string;
    readonly substitutedFrom: string | null;
  } {
    const normalized = normalizeGeminiModelId(rawModel);
    if (!isSupportedGeminiModel(normalized.model)) {
      throw new Error(
        `Model \`${rawModel}\` tidak ada dalam daftar model resmi yang didukung.`,
      );
    }

    this.activeModel = normalized.model;
    this.store.setSetting(ACTIVE_MODEL_SETTING_KEY, normalized.model);

    this.audit?.record({
      actorId,
      actorName,
      action: "AI_MODEL",
      target: normalized.model,
      status: "ok",
      severity: "info",
      detail: {
        model: normalized.model,
        ...(normalized.substitutedFrom ? { substitutedFrom: normalized.substitutedFrom } : {}),
      },
    });

    return normalized;
  }

  public resetSession(chatId: string): boolean {
    return this.store.clearAiSession(chatId);
  }

  public getQueueStats(): QueueSnapshot {
    let queued = 0;
    for (const q of this.chatLocks.values()) {
      queued += q.size;
    }
    return {
      name: "AI",
      running: this.activeRunning,
      queued,
    };
  }

  private getChatQueue(chatId: string): PQueue {
    let q = this.chatLocks.get(chatId);
    if (!q) {
      q = new PQueue({ concurrency: 1 });
      this.chatLocks.set(chatId, q);
    }
    return q;
  }

  private buildSystemInstruction(): string {
    return [
      `Kamu adalah asisten AI cerdas bernama ${this.env.botName} di WhatsApp.`,
      "Gunakan bahasa Indonesia yang rapi, jelas, langsung ke inti, dan nyaman dibaca di layar HP WhatsApp.",
      "Gunakan format bold satu bintang (*judul*) secukupnya ala WhatsApp, jangan gunakan tabel Markdown lebar jika sulit dibaca di HP.",
    ].join(" ");
  }

  public async ask(params: AskAiParams): Promise<AskAiResult> {
    if (!this.client) {
      throw new Error(
        "GEMINI_API_KEY belum dikonfigurasi di file `.env`. Isi API key Google AI Studio terlebih dahulu.",
      );
    }

    const queue = this.getChatQueue(params.chatId);
    const startedAt = Date.now();

    const outcome = await queue.add(async (): Promise<AskAiResult> => {
      this.activeRunning += 1;
      try {
        let imageBase64: string | null = null;
        let imageMime: string | null = null;

        if (params.imageFilePath) {
          const imgBuf = fs.readFileSync(params.imageFilePath);
          imageBase64 = imgBuf.toString("base64");
          imageMime = normalizeVisionMimeType(params.imageMimeType ?? "image/jpeg");
        }

        const inputPayload = buildInteractionInput({
          prompt: params.prompt,
          quotedText: params.quotedText,
          imageBase64,
          imageMimeType: imageMime,
        });

        const existingSession = this.store.getAiSession(params.chatId);
        const model = this.activeModel;
        const sysInstruction = this.buildSystemInstruction();

        let interaction;
        let sessionResetRecovered = false;

        try {
          interaction = await this.client!.interactions.create({
            model,
            input: inputPayload,
            system_instruction: sysInstruction,
            ...(existingSession?.lastInteractionId
              ? { previous_interaction_id: existingSession.lastInteractionId }
              : {}),
          });
        } catch (firstErr) {
          // Jika previous_interaction_id sudah kedaluwarsa (mis. retensi 1 hari Free Tier), ulangi bersih 1x
          if (existingSession?.lastInteractionId) {
            this.logger.info(
              { chatId: params.chatId, err: String(firstErr) },
              "Sesi AI sebelumnya kedaluwarsa/tidak valid, memulai ulang sesi baru secara otomatis.",
            );
            this.store.clearAiSession(params.chatId);
            sessionResetRecovered = true;
            interaction = await this.client!.interactions.create({
              model,
              input: inputPayload,
              system_instruction: sysInstruction,
            });
          } else {
            throw firstErr;
          }
        }

        const answer = extractInteractionOutputText(interaction);
        if (!answer) {
          throw new Error("Model AI tidak mengembalikan teks jawaban.");
        }

        let turnsCount = 1;
        if (interaction.id) {
          const saved = this.store.upsertAiSession({
            chatId: params.chatId,
            lastInteractionId: interaction.id,
            model,
          });
          turnsCount = saved.turnsCount;
        }

        const usedVision = Boolean(imageBase64);
        this.audit?.record({
          actorId: params.actorId,
          actorName: params.actorName,
          action: "AI_QUERY",
          target: usedVision ? `${model}:vision` : model,
          status: "ok",
          severity: "info",
          detail: {
            model,
            vision: usedVision,
            turnsCount,
            durationMs: Date.now() - startedAt,
          },
        });

        return {
          answer,
          model,
          turnsCount,
          usedVision,
          sessionResetRecovered,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.audit?.record({
          actorId: params.actorId,
          actorName: params.actorName,
          action: "AI_QUERY",
          target: this.activeModel,
          status: "failed",
          severity: "error",
          detail: {
            model: this.activeModel,
            vision: Boolean(params.imageFilePath),
            err: msg,
            durationMs: Date.now() - startedAt,
          },
        });
        throw err;
      } finally {
        this.activeRunning = Math.max(0, this.activeRunning - 1);
      }
    });

    if (!outcome) {
      throw new Error("Antrean AI dibatalkan.");
    }

    if (queue.size === 0 && queue.pending === 0) {
      this.chatLocks.delete(params.chatId);
    }

    return outcome;
  }
}
