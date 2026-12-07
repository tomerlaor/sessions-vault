import {
  generateObject,
  generateText,
  streamText,
  wrapLanguageModel,
} from "ai";
import type { LanguageModelUsage } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { z } from "zod";
import type {
  AIConfig,
  AIFeature,
  Instrument,
  LyricSuggestionMode,
} from "../types";
import {
  OPENROUTER_BASE_URL,
  openRouterDataCollection,
  createOpenRouterFetch,
} from "./openrouter";
import {
  isDecisionsModelId,
  fetchOpenRouterDecisionsModels,
  rankLyricCandidates,
  pingDecisionsModel,
} from "./openrouter-decisions";
import {
  extractJsonText,
  parseNextWordOptions,
  rawTextFromObjectError,
  repairAiJsonText,
} from "./parse-ai-json";
import { isLocalProvider } from "./lyrics-privacy";
import {
  RANKING_ENABLED,
  DEFAULT_OPENROUTER_MODEL_ID,
  MIN_LYRICS_CANDIDATE_COUNT,
  MAX_LYRICS_CANDIDATE_COUNT,
  DEFAULT_LYRICS_CANDIDATE_COUNT,
  clampLyricsCandidateCount,
} from "./ai-settings";
import {
  createTraceContext,
  createTracingMiddleware,
  hashPrompt,
  scrubError,
  type SpanMode,
  type SpanRecord,
  type SpanStatus,
  type TraceContext,
} from "./ai-trace";

export const DEFAULT_MODELS: Record<string, string> = {
  openai: "gpt-4.1-mini",
  anthropic: "claude-haiku-4-5-20251001",
  openrouter: DEFAULT_OPENROUTER_MODEL_ID,
  ollama: "llama3",
  lmstudio: "local-model",
};

export const OPENAI_MODELS = [
  // GPT-4.1 family
  "gpt-4.1",
  "gpt-4.1-mini",
  "gpt-4.1-nano",
  // GPT-4o family
  "gpt-4o",
  "gpt-4o-mini",
  // o-series reasoning
  "o4-mini",
  "o3",
  "o3-mini",
  "o3-pro",
  "o1",
  "o1-mini",
  "o1-pro",
];
export const ANTHROPIC_MODELS = [
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-7",
];

// Vite inlines import.meta.env at build time (DEV is boolean false in
// production). Under the Node CLI (tsx / `npm run ai`) it is undefined, so
// every default argument must tolerate a missing env object.
export function resolveAiLogEnv(
  env?: { DEV?: boolean },
  metaEnv?: { DEV?: boolean },
): { DEV?: boolean } {
  return env ?? metaEnv ?? {};
}

// Release builds must never print prompts or responses to the console.
export function shouldLogAI(env?: { DEV?: boolean }): boolean {
  return !!resolveAiLogEnv(env, import.meta.env).DEV;
}

// DEV console sink of a completed trace SpanRecord (T1, #89) — never prints
// prompt/system/output text because SpanRecord never carries it. This is
// the only overload new code should reach for; the string-label overload
// below is kept so existing call sites compile unchanged.
export function logAI(span: SpanRecord, env?: { DEV?: boolean }): void;
export function logAI(
  fn: string,
  fields: {
    model: string;
    system?: string;
    prompt?: string;
    messages?: { role: string; content: string }[];
    usage?: LanguageModelUsage;
    finishReason?: string;
    text?: string;
    durationMs: number;
    // Model that actually answered, as reported by the provider. For routers
    // such as typesafe/jev-router this may differ from `model`, or just echo it.
    servedBy?: string;
  },
  env?: { DEV?: boolean },
): void;
export function logAI(
  fnOrSpan: string | SpanRecord,
  fieldsOrEnv?:
    | {
        model: string;
        system?: string;
        prompt?: string;
        messages?: { role: string; content: string }[];
        usage?: LanguageModelUsage;
        finishReason?: string;
        text?: string;
        durationMs: number;
        servedBy?: string;
      }
    | { DEV?: boolean },
  maybeEnv?: { DEV?: boolean },
): void {
  if (typeof fnOrSpan !== "string") {
    const span = fnOrSpan;
    const env = fieldsOrEnv as { DEV?: boolean } | undefined;
    if (!shouldLogAI(env)) return;
    console.group(
      `%c[AI] span ${span.operation}`,
      "color:#ff7a45;font-weight:700",
    );
    console.log(
      "feature    :",
      span.feature,
      span.mode ? `(${span.mode})` : "",
    );
    console.log(
      "provider   :",
      span.provider ?? "(unknown)",
      span.locality ? `· ${span.locality}` : "",
    );
    console.log("model      :", span.requestModel ?? "(unknown)");
    if (span.responseModel) console.log("served by  :", span.responseModel);
    console.log("status     :", span.status, `(attempts: ${span.attempts})`);
    if (span.durationMs !== undefined) {
      console.log("duration   :", `${span.durationMs}ms`);
    }
    if (span.ttftMs !== undefined && span.ttftMs !== null) {
      console.log("ttft       :", `${span.ttftMs}ms`);
    }
    if (span.inputTokens !== undefined || span.outputTokens !== undefined) {
      console.log(
        "tokens     :",
        `${span.inputTokens ?? "?"} in + ${span.outputTokens ?? "?"} out`,
      );
    }
    if (span.finishReason) console.log("finish     :", span.finishReason);
    if (span.promptHash) console.log("prompt hash:", span.promptHash);
    if (span.errorType) {
      console.log("error      :", span.errorType, span.errorMessage ?? "");
    }
    console.groupEnd();
    return;
  }

  const fn = fnOrSpan;
  const {
    model,
    system,
    prompt,
    messages,
    usage,
    finishReason,
    text,
    durationMs,
    servedBy,
  } = fieldsOrEnv as {
    model: string;
    system?: string;
    prompt?: string;
    messages?: { role: string; content: string }[];
    usage?: LanguageModelUsage;
    finishReason?: string;
    text?: string;
    durationMs: number;
    servedBy?: string;
  };
  const env = maybeEnv;
  if (!shouldLogAI(env)) return;
  const clip = (s: string, n = 200) => (s.length > n ? s.slice(0, n) + "…" : s);
  console.group(`%c[AI] ${fn}`, "color:#ff7a45;font-weight:700");
  console.log("model      :", model);
  console.log("served by  :", servedBy ?? "(not reported)");
  if (system) console.log("system     :", clip(system));
  if (prompt) console.log("prompt     :", clip(prompt));
  if (messages?.length) {
    console.group("messages");
    messages.forEach((m) =>
      console.log(`  ${m.role.padEnd(9)}:`, clip(m.content)),
    );
    console.groupEnd();
  }
  console.log("duration   :", `${durationMs}ms`);
  if (usage) {
    const total = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
    console.log(
      "tokens     :",
      `${usage.inputTokens ?? "?"} in + ${usage.outputTokens ?? "?"} out = ${total} total`,
    );
  }
  if (finishReason) console.log("finish     :", finishReason);
  if (text) console.log("response   :", clip(text));
  console.groupEnd();
}

// Returns cfg with `model` replaced by the feature's override, if one is set.
export function resolveFeatureConfig(
  cfg: AIConfig,
  feature: AIFeature,
): AIConfig {
  const override = feature === "lyrics" ? cfg.lyricsModel : cfg.tabAgentModel;
  return override ? { ...cfg, model: override } : cfg;
}

// Only the lyrics paths and the style summary opt in — see buildProvider.
interface BuildProviderOptions {
  applyLyricsReasoning?: boolean;
}

function buildProviderModel(
  cfg: AIConfig,
  model: string,
  opts?: BuildProviderOptions,
) {
  switch (cfg.provider) {
    case "openai":
      return createOpenAI({ apiKey: cfg.apiKey })(model);

    case "anthropic":
      return createAnthropic({ apiKey: cfg.apiKey })(model);

    case "openrouter":
      return createOpenAI({
        baseURL: OPENROUTER_BASE_URL,
        apiKey: cfg.apiKey,
        headers: { "X-Title": "Sessions" },
        // OpenRouter's stable API is chat completions, not the Responses API
        // that createOpenAI(...)(model) targets by default.
        fetch: createOpenRouterFetch({
          dataCollection: openRouterDataCollection(cfg),
          reasoning: opts?.applyLyricsReasoning
            ? (cfg.lyricsReasoning ?? "off")
            : undefined,
        }),
      }).chat(model);

    case "ollama":
      return createOpenAI({
        baseURL: (cfg.baseUrl || "http://localhost:11434") + "/v1",
        apiKey: "ollama",
      })(model);

    case "lmstudio":
      return createOpenAI({
        baseURL: (cfg.baseUrl || "http://localhost:1234") + "/v1",
        apiKey: "lm-studio",
      })(model);
  }
}

// The single choke point every provider client goes through (T1, #89). When
// a trace is given, the resulting model is wrapped with the tracing
// middleware, so every one of the 7 call sites below is observed the same
// way regardless of provider. There is no persistence here — a trace with
// no `store` just records attempts/usage onto `trace.span` in memory.
// `opts.applyLyricsReasoning` opts an OpenRouter call site into
// `cfg.lyricsReasoning` (default "off") — lyrics stream/next_word/popup,
// the decisions generators, and the style summary; the Tab Agent, tab
// structure, and testAIConnection omit it and keep the provider default.
function buildProvider(
  cfg: AIConfig,
  trace?: TraceContext,
  opts?: BuildProviderOptions,
) {
  const model = cfg.model || DEFAULT_MODELS[cfg.provider];
  const base = buildProviderModel(cfg, model, opts);
  if (!trace) return base;

  trace.span.provider = cfg.provider;
  trace.span.locality = isLocalProvider(cfg.provider) ? "local" : "cloud";
  trace.span.requestModel = model;

  return wrapLanguageModel({
    model: base,
    middleware: createTracingMiddleware(trace),
  });
}

// Used by any call site that doesn't thread a TraceContext through. Still
// wraps the provider via buildProvider so untraced call sites remain visible
// to a DEV console warning instead of silently skipping tracing.
function resolveTrace(
  trace: TraceContext | undefined,
  meta: { operation: string; mode?: SpanMode },
): TraceContext {
  if (trace) return trace;
  if (shouldLogAI()) {
    console.warn(
      `[ai-trace] ${meta.operation} called without a trace context; recording as feature:"unknown"`,
    );
  }
  return createTraceContext({
    feature: "unknown",
    operation: meta.operation,
    mode: meta.mode,
  });
}

// Shared by every call site's outer catch: classifies the final (possibly
// already-transformed, e.g. by generateObjectLenient's fallback) error onto
// the operation-level span. Tracing must never throw, so this swallows its
// own failures — the original error is always rethrown by the caller.
function finalizeTraceError(trace: TraceContext, err: unknown): void {
  try {
    const { errorType, errorMessage } = scrubError(err);
    const status: SpanStatus =
      errorType === "abort"
        ? err instanceof Error && err.name === "TimeoutError"
          ? "timeout"
          : "cancelled"
        : "error";
    trace.span.status = status;
    trace.span.errorType = errorType;
    trace.span.errorMessage = errorMessage;
  } catch {
    // tracing failures must never break the model call
  }
}

// Fills in the span metadata ai.ts's wrappers can know without ever storing
// prompt/system/output text itself — only char counts, params and (when a
// salt is available on the trace) a keyed hash.
async function annotateTrace(
  trace: TraceContext,
  opts: {
    system?: string;
    prompt?: string;
    params?: Record<string, unknown>;
  },
): Promise<void> {
  if (opts.system !== undefined) trace.span.systemChars = opts.system.length;
  if (opts.prompt !== undefined) trace.span.promptChars = opts.prompt.length;
  if (opts.params) trace.span.paramsJson = JSON.stringify(opts.params);
  if (trace.salt && opts.system !== undefined && opts.prompt !== undefined) {
    try {
      trace.span.promptHash = await hashPrompt(
        trace.salt,
        opts.system,
        opts.prompt,
      );
    } catch {
      // never block a call on a hashing failure
    }
  }
}

// ── OpenRouter decisions: "generate, then decide" ───────────────────────────
// A decisions model (e.g. typesafe/jev-1.14) can't write text, so wherever
// one is configured as the (feature-resolved) model, a separate chat
// "generator" model produces the actual text and the decisions model only
// ranks/judges it. See src/lib/openrouter-decisions.ts for the API itself.

export {
  DEFAULT_LYRICS_CANDIDATE_COUNT,
  MIN_LYRICS_CANDIDATE_COUNT,
  MAX_LYRICS_CANDIDATE_COUNT,
};
const clampCandidateCount = clampLyricsCandidateCount;

// The single choke point every call site below checks before reaching the
// OpenRouter Decisions ranking pipeline (rankByDecisions / pingDecisionsModel)
// — see issue #143. False whenever RANKING_ENABLED is false, even for a
// config that still carries a ranking model from before the #143 redesign
// (lyricsRankingEnabled/lyricsRankingModel, or the legacy --decisions-style
// fields scripts/ai-cli.ts sets).
export function isRankingActive(cfg: AIConfig): boolean {
  return (
    RANKING_ENABLED &&
    cfg.provider === "openrouter" &&
    !!cfg.lyricsRankingEnabled &&
    !!cfg.lyricsRankingModel
  );
}

// The config a ranking/decisions call goes out with: same connection, but
// `model` swapped to the configured ranking model rather than the writer.
// Only ever called once isRankingActive(cfg) has confirmed lyricsRankingModel
// is set.
function buildRankingConfig(cfg: AIConfig): AIConfig {
  return { ...cfg, model: cfg.lyricsRankingModel || cfg.model };
}

// The config the generator/writer stage runs with: same connection, but a
// text-capable model instead of the ranking-only one. The UI no longer
// sets lyricsGeneratorModel (#143), so we must not fall through to
// cfg.model when that id is itself ranking-only — that's the common case
// inside ensureTextCapableConfig, where cfg.model IS the ranker.
interface WriterModelOptions {
  // Set when the caller already knows cfg.model is ranking-only, including
  // catalog-only ids that isDecisionsModelId can't see without a fetch.
  // ensureTextCapableConfig always passes this.
  currentModelIsRankingOnly?: boolean;
  knownDecisionIds?: Set<string>;
}

function isUsableWriterModel(
  id: string | undefined,
  knownDecisionIds?: Set<string>,
): id is string {
  return !!id && !isDecisionsModelId(id, knownDecisionIds);
}

function defaultWriterModel(provider: AIConfig["provider"]): string {
  return DEFAULT_MODELS[provider] || DEFAULT_OPENROUTER_MODEL_ID;
}

function buildGeneratorConfig(
  cfg: AIConfig,
  opts?: WriterModelOptions,
): AIConfig {
  const known = opts?.knownDecisionIds;
  const writer =
    (isUsableWriterModel(cfg.lyricsGeneratorModel, known)
      ? cfg.lyricsGeneratorModel
      : undefined) ||
    (!opts?.currentModelIsRankingOnly && isUsableWriterModel(cfg.model, known)
      ? cfg.model
      : undefined) ||
    defaultWriterModel(cfg.provider);
  return { ...cfg, model: writer };
}

// Resolves whether `cfg.model` (already feature-resolved by the caller) is
// an OpenRouter decisions model: the user's lyricsDecisionsMode override
// wins, then the built-in pattern list (no network needed), then the
// catalog fetch as a last resort. A failed catalog fetch (offline) resolves
// to false rather than throwing, since callers treat "not decisions" as the
// safe default (same behavior as before this feature existed).
export async function isLyricsModelDecisions(cfg: AIConfig): Promise<boolean> {
  if (cfg.provider !== "openrouter") return false;
  const model = cfg.model || DEFAULT_MODELS.openrouter;
  if (cfg.lyricsDecisionsMode === "on") return true;
  if (cfg.lyricsDecisionsMode === "off") return false;
  if (isDecisionsModelId(model)) return true;
  try {
    const catalog = await fetchOpenRouterDecisionsModels();
    return catalog.some((m) => m.id === model);
  } catch {
    return false;
  }
}

// Swaps in the generator config when `cfg` is a decisions model, for the
// call sites that only ever need plain text (style summary, tab agent) and
// have no ranking step of their own.
async function ensureTextCapableConfig(cfg: AIConfig): Promise<AIConfig> {
  if (cfg.provider !== "openrouter") return cfg;
  if (!(await isLyricsModelDecisions(cfg))) return cfg;
  // cfg.model has just been classified as ranking-only (pattern or catalog).
  return buildGeneratorConfig(cfg, { currentModelIsRankingOnly: true });
}

function emptyUsage(): LanguageModelUsage {
  return {
    inputTokens: 0,
    inputTokenDetails: {
      noCacheTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokens: 0,
    outputTokenDetails: { textTokens: 0, reasoningTokens: 0 },
    totalTokens: 0,
  };
}

// Sums two usage objects. Defensive about missing nested fields because
// test mocks (and possibly some providers) return a bare `{}`.
function addUsage(
  a: LanguageModelUsage | undefined,
  b: LanguageModelUsage | undefined,
): LanguageModelUsage {
  const base = a ?? emptyUsage();
  if (!b) return base;
  return {
    inputTokens: (base.inputTokens ?? 0) + (b.inputTokens ?? 0),
    inputTokenDetails: {
      noCacheTokens:
        (base.inputTokenDetails?.noCacheTokens ?? 0) +
        (b.inputTokenDetails?.noCacheTokens ?? 0),
      cacheReadTokens:
        (base.inputTokenDetails?.cacheReadTokens ?? 0) +
        (b.inputTokenDetails?.cacheReadTokens ?? 0),
      cacheWriteTokens:
        (base.inputTokenDetails?.cacheWriteTokens ?? 0) +
        (b.inputTokenDetails?.cacheWriteTokens ?? 0),
    },
    outputTokens: (base.outputTokens ?? 0) + (b.outputTokens ?? 0),
    outputTokenDetails: {
      textTokens:
        (base.outputTokenDetails?.textTokens ?? 0) +
        (b.outputTokenDetails?.textTokens ?? 0),
      reasoningTokens:
        (base.outputTokenDetails?.reasoningTokens ?? 0) +
        (b.outputTokenDetails?.reasoningTokens ?? 0),
    },
    totalTokens: (base.totalTokens ?? 0) + (b.totalTokens ?? 0),
  };
}

// Converts the Decisions API's plain {input_tokens, output_tokens} usage
// into the shape the rest of this file (and LyricsCallMetrics) use.
function decisionsUsageAsLanguageModelUsage(usage: {
  inputTokens: number;
  outputTokens: number;
}): LanguageModelUsage {
  return {
    inputTokens: usage.inputTokens,
    inputTokenDetails: {
      noCacheTokens: usage.inputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    outputTokens: usage.outputTokens,
    outputTokenDetails: { textTokens: usage.outputTokens, reasoningTokens: 0 },
    totalTokens: usage.inputTokens + usage.outputTokens,
  };
}

export interface LyricsRankerStageMetrics {
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number };
  cost?: number;
  model: string;
}

export interface LyricsGeneratorStageMetrics {
  durationMs: number;
  usage?: LanguageModelUsage;
  model: string;
  count?: number;
}

// Ranks already-generated text items by the decisions model and reorders
// `items` to match (best first). Falls back to the original order — and
// logs in dev only — if the ranking call fails for any reason other than
// an abort, so the lyrics helper/eval still works when ranking errors.
async function rankByDecisions<T extends { text: string }>(
  cfg: AIConfig,
  system: string,
  prompt: string,
  items: T[],
  signal: AbortSignal | undefined,
): Promise<{ items: T[]; ranker?: LyricsRankerStageMetrics }> {
  if (items.length < 2) return { items };
  try {
    const result = await rankLyricCandidates(
      cfg,
      { system, prompt, candidates: items.map((it) => it.text) },
      { signal },
    );
    // Duplicate candidate texts are matched in order via per-text queues,
    // so a repeated suggestion doesn't get assigned to the wrong item.
    const queues = new Map<string, T[]>();
    for (const item of items) {
      const queue = queues.get(item.text) ?? [];
      queue.push(item);
      queues.set(item.text, queue);
    }
    const reordered: T[] = [];
    for (const text of result.ranked) {
      const queue = queues.get(text);
      const next = queue?.shift();
      if (next) reordered.push(next);
    }
    for (const queue of queues.values()) reordered.push(...queue);
    return {
      items: reordered,
      ranker: {
        durationMs: result.durationMs,
        usage: result.usage,
        cost: result.cost,
        model: result.servedModel,
      },
    };
  } catch (err) {
    if (signal?.aborted) throw err;
    if (shouldLogAI()) {
      logAI("rankByDecisions", {
        model: cfg.model,
        text: `ranking failed, using unranked order: ${err instanceof Error ? err.message : String(err)}`,
        durationMs: 0,
      });
    }
    return { items };
  }
}

// R1 capped next_word answers at 60 tokens. Structured JSON for 4 short
// options needs a small envelope on top of those words; this stays a tight
// cap, not an open-ended completion.
export const NEXT_WORD_MAX_OUTPUT_TOKENS = 120;

// R5: next_line/alternative now ask for up to 5 (typically 3) short lines
// in one structured call instead of one streamed 80-token line. S1 (R5
// review): 260 left Hebrew too close to the edge (recorded eval: mean 184.7
// tokens, max 231 — 88.8% of that cap) — 400 keeps comfortable headroom;
// billing is per used token, so the higher cap costs nothing when a reply
// doesn't need it.
export const LYRICS_CANDIDATES_MAX_OUTPUT_TOKENS = 400;

export const lyricsCandidateItemSchema = z.object({
  text: z.string(),
  endWord: z.string().optional(),
  intendedRhyme: z.string().optional(),
});

// R5: the structured shape every line-level mode (completion, next_line,
// alternative) asks for — see src/lib/lyrics-ai.ts's buildLyricsCandidatesPrompt
// for the instruction text and rankLineCandidates for how the candidates are
// validated/ranked once they're back. The model's own endWord/intendedRhyme
// are never trusted for validation — they only help the model reason, same
// as next_word's kind="rhyme" tag (see verifyNextWordRhymes) — so neither is
// required here, and a model that skips one shouldn't fail the whole
// response. No upper bound either (R5 review): a model that offers 6+
// candidates when 3 were asked for must still parse — LYRICS_CANDIDATE_CAP
// below trims the list locally instead of making that a validation failure
// (rankLineCandidates already caps what's actually shown at 3).
export const lyricsCandidatesSchema = z.object({
  candidates: z.array(lyricsCandidateItemSchema).min(1),
});

export type LyricsCandidatesObject = z.infer<typeof lyricsCandidatesSchema>;

// S1 (R5 review): a truncated reply (the model hit maxOutputTokens mid-
// array) fails generateObject's own JSON parse entirely, even though one or
// more candidates in the array are already complete. Salvages those by
// scanning the "candidates" array's raw text for balanced {...} items —
// stopping at the array's own "]" or wherever the text simply ends — and
// parsing each one independently, so a reply that completed 2 of 3
// candidates before running out of room still yields 2 instead of nothing.
// Passed as generateObjectLenient's `parseObject`, so it's only ever tried
// after generateObject itself has already failed — a normal, complete
// reply never reaches this.
export function parseTruncatedLyricsCandidates(
  text: string,
): LyricsCandidatesObject | null {
  const candidatesKeyIdx = text.indexOf('"candidates"');
  if (candidatesKeyIdx === -1) return null;
  const arrayStart = text.indexOf("[", candidatesKeyIdx);
  if (arrayStart === -1) return null;

  const items: z.infer<typeof lyricsCandidateItemSchema>[] = [];
  let depth = 0;
  let itemStart = -1;
  for (let i = arrayStart + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      if (depth === 0) itemStart = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && itemStart !== -1) {
        try {
          const parsed = lyricsCandidateItemSchema.safeParse(
            JSON.parse(text.slice(itemStart, i + 1)),
          );
          if (parsed.success) items.push(parsed.data);
        } catch {
          // A malformed (not just truncated) item — stop rather than guess
          // past it; whatever already parsed still counts.
        }
        itemStart = -1;
      }
    } else if (ch === "]" && depth === 0) {
      break;
    }
  }
  return items.length > 0 ? { candidates: items } : null;
}

// A generous local cap, well above what's ever asked for (3) or shown
// (rankLineCandidates keeps at most 3) — just a backstop against an
// unbounded reply, applied after parsing rather than as a schema max() so
// an over-generous model doesn't fail validation and fall through to the
// lenient generateText retry for nothing.
export const LYRICS_CANDIDATE_CAP = 8;

const JSON_ONLY_INSTRUCTION =
  "Return only a single JSON object that matches the required schema. No markdown fences and no commentary.";

async function generateObjectLenient<S extends z.ZodTypeAny>({
  provider,
  schema,
  system,
  prompt,
  maxOutputTokens,
  maxRetries,
  signal,
  parseObject,
}: {
  provider: ReturnType<typeof buildProvider>;
  schema: S;
  system?: string;
  prompt: string;
  maxOutputTokens?: number;
  maxRetries?: number;
  signal?: AbortSignal;
  // Optional lenient parser tried before the schema, so recovery can accept
  // aliases or salvage a truncated reply. The generateObject call itself
  // still uses `schema` so the model is shown the canonical JSON shape.
  parseObject?: (text: string) => z.infer<S> | null;
}): Promise<{
  object: z.infer<S>;
  usage?: LanguageModelUsage;
  finishReason?: string;
  response?: { modelId?: string };
}> {
  const parseFromText = (text: string): z.infer<S> | null => {
    if (parseObject) {
      const custom = parseObject(text);
      if (custom) return custom;
    }
    const extracted = extractJsonText(text);
    if (!extracted) return null;
    try {
      const parsed = schema.safeParse(JSON.parse(extracted));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  try {
    const result = await generateObject({
      model: provider,
      schema,
      system,
      prompt,
      maxOutputTokens,
      maxRetries,
      abortSignal: signal,
      experimental_repairText: repairAiJsonText,
    });
    return {
      object: result.object,
      usage: result.usage,
      finishReason: result.finishReason,
      response: result.response,
    };
  } catch (error) {
    if (signal?.aborted) throw error;

    const raw = rawTextFromObjectError(error);
    const recovered = raw ? parseFromText(raw) : null;
    if (recovered) {
      return { object: recovered };
    }

    const fallback = await generateText({
      model: provider,
      system: [system, JSON_ONLY_INSTRUCTION].filter(Boolean).join("\n\n"),
      prompt,
      maxOutputTokens,
      maxRetries: 0,
      abortSignal: signal,
    });
    const fromText = parseFromText(fallback.text);
    if (fromText) {
      return {
        object: fromText,
        usage: fallback.usage,
        finishReason: fallback.finishReason,
        response: fallback.response,
      };
    }

    const rawCombined = (fallback.text || raw).trim();
    const base =
      error instanceof Error
        ? error.message
        : "No object generated: could not parse the response.";
    // The model's raw output never belongs in Error.message — it can echo
    // lyrics, tab chat content, or anything else the user typed, and
    // Error.message is what traces, logs and `err.message` displays in the
    // UI eventually see. It survives only on `err.text`, same as the error
    // generateObject itself throws.
    const err = new Error(base) as Error & {
      text?: string;
      finishReason?: string;
      usage?: LanguageModelUsage;
    };
    if (rawCombined) err.text = rawCombined;
    if (fallback.finishReason) err.finishReason = fallback.finishReason;
    if (fallback.usage) err.usage = fallback.usage;
    throw err;
  }
}

export async function testAIConnection(
  cfg: AIConfig,
  options?: { trace?: TraceContext },
): Promise<void> {
  const trace = resolveTrace(options?.trace, { operation: "test_connection" });
  try {
    if (isRankingActive(cfg)) {
      const rankingCfg = buildRankingConfig(cfg);
      const t0 = Date.now();
      const response = await pingDecisionsModel(rankingCfg);
      trace.span.provider = rankingCfg.provider;
      trace.span.requestModel = rankingCfg.model || rankingCfg.provider;
      trace.span.responseModel = response.model;
      trace.span.durationMs = Date.now() - t0;
      logAI("testAIConnection", {
        model: rankingCfg.model || rankingCfg.provider,
        prompt: "decisions ping (noul question)",
        servedBy: response.model,
        durationMs: trace.span.durationMs,
      });
      return;
    }
    const effectiveCfg = await ensureTextCapableConfig(cfg);
    const provider = buildProvider(effectiveCfg, trace);
    const t0 = Date.now();
    await generateText({
      model: provider,
      prompt: "Reply with the single word: ok",
      onFinish({ text, usage, finishReason, response }) {
        trace.span.durationMs = Date.now() - t0;
        trace.span.outputChars = text.length;
        logAI("testAIConnection", {
          model: effectiveCfg.model || effectiveCfg.provider,
          prompt: "Reply with the single word: ok",
          usage,
          finishReason,
          servedBy: response?.modelId,
          text,
          durationMs: trace.span.durationMs,
        });
      },
    });
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export interface TabGenerationInput {
  sectionName: string;
  instruments: Instrument[];
  chords: string;
  bars: number;
  timeSignature: string;
  styleNote: string;
}

export const tabPartsSchema = z.object({
  parts: z.array(
    z.object({
      instrument: z.enum(["guitar", "bass", "drums"]),
      name: z.string(),
      content: z.string(),
    }),
  ),
});

export type GeneratedParts = z.infer<typeof tabPartsSchema>;

export async function generateTabStructure(
  cfg: AIConfig,
  input: TabGenerationInput,
  signal?: AbortSignal,
  options?: { trace?: TraceContext },
): Promise<GeneratedParts> {
  const trace = resolveTrace(options?.trace, { operation: "tab_structure" });
  // Decisions models can't write text — fall back to the generator model.
  const effectiveCfg = await ensureTextCapableConfig(cfg);
  const provider = buildProvider(effectiveCfg, trace);

  const instList = input.instruments.join(", ");
  const styleClause = input.styleNote ? `\nStyle/feel: ${input.styleNote}` : "";

  const prompt = `Generate blank ASCII tablature structure for the following song section.
Do NOT fill in any notes or fret numbers — use only dashes for empty beats.
Use | to mark bar lines. Each bar should have exactly 4 beats in ${input.timeSignature} time (adjust beat count accordingly).
Put the section name as a comment on the first line using // notation.

Section: ${input.sectionName}
Instruments: ${instList}
Chord progression: ${input.chords}
Number of bars: ${input.bars}
Time signature: ${input.timeSignature}${styleClause}

Rules per instrument:
- guitar: 6 strings labeled e B G D A E (high to low), one line each, bar lines with |
- bass: 4 strings labeled G D A E, one line each, bar lines with |
- drums: rows labeled BD SN HH (add OH CY if useful), bar lines with |, use - for empty beats

Name each part as "<SectionName> <Instrument>" (e.g. "Verse Guitar").
Return exactly ${input.instruments.length} part(s), one per requested instrument.`;

  await annotateTrace(trace, {
    prompt,
    params: { schema: "tabParts" },
  });
  const t0 = Date.now();
  try {
    const result = await generateObjectLenient({
      provider,
      schema: tabPartsSchema,
      prompt,
      signal,
    });
    trace.span.durationMs = Date.now() - t0;
    trace.span.outputChars = JSON.stringify(result.object).length;
    logAI("generateTabStructure", {
      model: effectiveCfg.model || effectiveCfg.provider,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs: trace.span.durationMs,
    });

    return result.object;
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export async function chatWithTabAgent(
  cfg: AIConfig,
  system: string,
  messages: { role: "user" | "assistant"; content: string }[],
  signal?: AbortSignal,
  options?: { trace?: TraceContext },
): Promise<string> {
  const trace = resolveTrace(options?.trace, { operation: "tab_chat" });
  // Decisions models can't write text — fall back to the generator model.
  const effectiveCfg = await ensureTextCapableConfig(cfg);
  const provider = buildProvider(effectiveCfg, trace);
  await annotateTrace(trace, { system, params: { maxOutputTokens: 400 } });
  const t0 = Date.now();
  try {
    const result = await generateText({
      model: provider,
      system,
      messages,
      maxOutputTokens: 400,
      abortSignal: signal,
      onFinish({ text, usage, finishReason, response }) {
        trace.span.durationMs = Date.now() - t0;
        trace.span.outputChars = text.length;
        logAI("chatWithTabAgent", {
          model: effectiveCfg.model || effectiveCfg.provider,
          system,
          messages,
          usage,
          finishReason,
          servedBy: response?.modelId,
          text,
          durationMs: trace.span.durationMs,
        });
      },
    });
    return result.text.trim();
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

// ── Lyrics AI ─────────────────────────────────────────────────────────────────

// Timing/usage for a single model call, collected for the eval harness
// (scripts/lyrics-eval). Optional and additive — existing callers that don't
// pass a callback see no behavior change.
export interface LyricsCallMetrics {
  ttftMs: number | null; // time to first stream chunk; null if none arrived
  totalMs: number; // end-to-end total, including the ranker stage if any
  usage?: LanguageModelUsage; // end-to-end total, summed across stages
  finishReason?: string;
  // Present only on the OpenRouter decisions "generate, then decide" path.
  generator?: LyricsGeneratorStageMetrics;
  ranker?: LyricsRankerStageMetrics;
  // Generator-order texts, before the ranker reorders them. The eval uses
  // these to score every candidate and measure picker accuracy. `pickedIndex`
  // is the index in this array of the suggestion that was actually returned
  // (0 when ranking is skipped or falls back to the unranked order).
  unrankedCandidates?: string[];
  pickedIndex?: number;
}

interface CandidateResult {
  text: string;
  usage?: LanguageModelUsage;
}

async function generateOneLyricCandidate(
  generatorCfg: AIConfig,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  trace: TraceContext,
): Promise<CandidateResult> {
  const provider = buildProvider(generatorCfg, trace, {
    applyLyricsReasoning: true,
  });
  const result = await generateText({
    model: provider,
    system,
    prompt,
    maxOutputTokens: 80,
    maxRetries: 0,
    abortSignal: signal,
  });
  return { text: result.text.trim(), usage: result.usage };
}

// Shared "generate, then decide" core for the decisions-model path: fans
// out `lyricsCandidateCount` candidates to the generator model and has the
// decisions model rank them. Two callers build on this with different
// output shapes — streamLyricsSuggestionViaDecisions (below) yields only
// the winner for backward compatibility with the streaming contract;
// generateLyricsLineCandidatesViaDecisions (R5) returns the whole ranked
// list so the caller can validate/re-rank locally and keep more than one.
// Throws (rather than returning an empty result) when every candidate
// generation failed, so both callers' existing abort/error handling stays
// unchanged.
async function generateDecisionsCandidateTexts(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  trace: TraceContext,
): Promise<{
  unranked: string[];
  ranked: string[];
  generator: LyricsGeneratorStageMetrics;
  genUsage: LanguageModelUsage;
  ranker?: LyricsRankerStageMetrics;
}> {
  // TODO(#144): pass { currentModelIsRankingOnly: true } before enabling
  // RANKING_ENABLED (see the comment on that flag in src/lib/ai-settings.ts).
  const generatorCfg = buildGeneratorConfig(cfg);
  const count = clampCandidateCount(cfg.lyricsCandidateCount);
  const t0 = Date.now();

  const settled = await Promise.allSettled(
    Array.from({ length: count }, () =>
      generateOneLyricCandidate(generatorCfg, system, prompt, signal, trace),
    ),
  );
  const fulfilled = settled.filter(
    (r): r is PromiseFulfilledResult<CandidateResult> =>
      r.status === "fulfilled",
  );
  if (fulfilled.length === 0) {
    const firstRejected = settled.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    throw firstRejected
      ? firstRejected.reason
      : new Error("All candidate generations failed");
  }

  const generatorMs = Date.now() - t0;
  const genUsage = fulfilled.reduce(
    (acc, r) => addUsage(acc, r.value.usage),
    emptyUsage(),
  );
  if (shouldLogAI()) {
    logAI("lyrics candidates (generator stage)", {
      model: generatorCfg.model,
      system,
      prompt,
      usage: genUsage,
      durationMs: generatorMs,
    });
  }

  const unranked = fulfilled
    .map((r) => r.value.text)
    .filter((t) => t.length > 0);
  const generator: LyricsGeneratorStageMetrics = {
    durationMs: generatorMs,
    usage: genUsage,
    model: generatorCfg.model,
    count,
  };
  if (unranked.length === 0) {
    return { unranked, ranked: [], generator, genUsage };
  }

  const unrankedItems = unranked.map((text) => ({ text }));
  const { items: rankedItems, ranker } = await rankByDecisions(
    buildRankingConfig(cfg),
    system,
    prompt,
    unrankedItems,
    signal,
  );
  return {
    unranked,
    ranked: rankedItems.map((it) => it.text),
    generator,
    genUsage,
    ranker,
  };
}

// Decisions variant of streamLyricsSuggestion: generates
// `lyricsCandidateCount` candidates in parallel with the generator model,
// has the decisions model rank them, and yields only the winner once (no
// incremental tokens — the ranking step needs the full candidate text).
async function* streamLyricsSuggestionViaDecisions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  onMetrics: ((metrics: LyricsCallMetrics) => void) | undefined,
  trace: TraceContext,
): AsyncGenerator<string> {
  try {
    const t0 = Date.now();
    const { unranked, ranked, generator, genUsage, ranker } =
      await generateDecisionsCandidateTexts(cfg, system, prompt, signal, trace);

    if (unranked.length === 0) {
      trace.span.durationMs = Date.now() - t0;
      onMetrics?.({ ttftMs: null, totalMs: Date.now() - t0, usage: genUsage });
      return;
    }

    const picked = ranked[0] ?? unranked[0];
    const pickedIndex = Math.max(0, unranked.indexOf(picked));
    trace.span.durationMs = Date.now() - t0;
    trace.span.outputChars = picked.length;
    yield picked;

    if (onMetrics) {
      const totalMs = Date.now() - t0;
      const usage = ranker
        ? addUsage(genUsage, decisionsUsageAsLanguageModelUsage(ranker.usage))
        : genUsage;
      // One emission once ranking completes — no earlier partial token to
      // time, so ttftMs and totalMs are the same here.
      onMetrics({
        ttftMs: totalMs,
        totalMs,
        usage,
        generator,
        ranker,
        unrankedCandidates: unranked,
        pickedIndex,
      });
    }
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export async function* streamLyricsSuggestion(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal?: AbortSignal,
  onMetrics?: (metrics: LyricsCallMetrics) => void,
  options?: { trace?: TraceContext },
): AsyncGenerator<string> {
  const trace = resolveTrace(options?.trace, {
    operation: "stream_suggestion",
  });
  await annotateTrace(trace, {
    system,
    prompt,
    params: { maxOutputTokens: 80, maxRetries: 0 },
  });

  if (isRankingActive(cfg)) {
    yield* streamLyricsSuggestionViaDecisions(
      cfg,
      system,
      prompt,
      signal,
      onMetrics,
      trace,
    );
    return;
  }
  const effectiveCfg = await ensureTextCapableConfig(cfg);
  const provider = buildProvider(effectiveCfg, trace, {
    applyLyricsReasoning: true,
  });
  const t0 = Date.now();
  let ttftMs: number | null = null;
  try {
    // streamText is intentionally not awaited — result.textStream is consumed lazily
    const result = streamText({
      model: provider,
      system,
      prompt,
      maxOutputTokens: 80,
      maxRetries: 0,
      abortSignal: signal,
      onFinish({ text, usage, finishReason, response }) {
        trace.span.durationMs = Date.now() - t0;
        trace.span.outputChars = text.length;
        logAI("streamLyricsSuggestion", {
          model: effectiveCfg.model || effectiveCfg.provider,
          system,
          prompt,
          usage,
          finishReason,
          servedBy: response?.modelId,
          text,
          durationMs: trace.span.durationMs,
        });
      },
    });
    for await (const chunk of result.textStream) {
      if (ttftMs === null) ttftMs = Date.now() - t0;
      yield chunk;
    }
    // Await usage/finishReason after the stream is fully consumed so the
    // eval harness (and any other onMetrics caller) does not race onFinish.
    if (onMetrics) {
      const [usage, finishReason] = await Promise.all([
        result.usage,
        result.finishReason,
      ]);
      onMetrics({ ttftMs, totalMs: Date.now() - t0, usage, finishReason });
    }
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

// R5: completion/next_line/alternative now ask for several candidates in a
// single call instead of one streamed line. endWord/intendedRhyme are
// whatever the model self-reported (or absent, on the decisions path, which
// never generates structured JSON) — callers validate/re-rank with the
// local prosody engine (src/lib/lyrics-ai.ts's rankLineCandidates) rather
// than trusting either field.
export interface LyricsLineCandidate {
  text: string;
  endWord?: string;
  intendedRhyme?: string;
}

export interface LyricsLineCandidatesResult {
  candidates: LyricsLineCandidate[];
  usage?: LanguageModelUsage;
  finishReason?: string;
  generator?: LyricsGeneratorStageMetrics;
  ranker?: LyricsRankerStageMetrics;
}

// Decisions variant: reuses the exact same "generate N, rank them" pipeline
// as streamLyricsSuggestionViaDecisions, but returns the whole ranked list
// (capped by the generator's own candidate count, typically 4) instead of
// just the winner — no second generation pass. The caller
// (generateLyricsLineCandidates) and, beyond it, rankLineCandidates decide
// how many of these survive sanitizing/validation and are actually shown.
async function generateLyricsLineCandidatesViaDecisions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  onMetrics: ((metrics: LyricsCallMetrics) => void) | undefined,
  trace: TraceContext,
): Promise<LyricsLineCandidatesResult> {
  const t0 = Date.now();
  const { unranked, ranked, generator, genUsage, ranker } =
    await generateDecisionsCandidateTexts(cfg, system, prompt, signal, trace);
  const totalMs = Date.now() - t0;
  trace.span.durationMs = totalMs;
  trace.span.candidates = unranked.length;
  trace.span.outputChars = JSON.stringify(ranked).length;

  const usage = ranker
    ? addUsage(genUsage, decisionsUsageAsLanguageModelUsage(ranker.usage))
    : genUsage;
  onMetrics?.({
    ttftMs: totalMs,
    totalMs,
    usage,
    generator,
    ranker,
    unrankedCandidates: unranked,
    pickedIndex: 0,
  });

  const texts = ranked.length > 0 ? ranked : unranked;
  return {
    candidates: texts.map((text) => ({ text })),
    usage,
    generator,
    ranker,
  };
}

// Standard (non-decisions) variant: exactly one generateObject call against
// lyricsCandidatesSchema — not 3 sequential streams — asking for several
// meaningfully different one-line candidates at once.
export async function generateLyricsLineCandidates(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal?: AbortSignal,
  onMetrics?: (metrics: LyricsCallMetrics) => void,
  options?: {
    trace?: TraceContext;
    // M2 (R5 review): the plain (non-JSON) single-line prompt pair for the
    // decisions "generate, then decide" path's generator, which is a plain
    // generateText call (generateOneLyricCandidate, below) — it must never
    // see `system`/`prompt`'s "return JSON in the candidates array..."
    // instruction, or the reply sanitizes to "{" or a truncated JSON
    // fragment. Falls back to `system`/`prompt` when omitted so a caller
    // that only cares about the standard path can skip it.
    singleLine?: { system: string; prompt: string };
  },
): Promise<LyricsLineCandidatesResult> {
  const trace = resolveTrace(options?.trace, { operation: "line_candidates" });
  await annotateTrace(trace, {
    system,
    prompt,
    params: {
      maxOutputTokens: LYRICS_CANDIDATES_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      schema: "lyricsCandidates",
    },
  });

  if (isRankingActive(cfg)) {
    try {
      const singleLine = options?.singleLine ?? { system, prompt };
      return await generateLyricsLineCandidatesViaDecisions(
        cfg,
        singleLine.system,
        singleLine.prompt,
        signal,
        onMetrics,
        trace,
      );
    } catch (err) {
      finalizeTraceError(trace, err);
      throw err;
    }
  }

  try {
    const effectiveCfg = await ensureTextCapableConfig(cfg);
    const provider = buildProvider(effectiveCfg, trace, {
      applyLyricsReasoning: true,
    });
    const t0 = Date.now();
    const result = await generateObjectLenient({
      provider,
      schema: lyricsCandidatesSchema,
      system,
      prompt,
      maxOutputTokens: LYRICS_CANDIDATES_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      signal,
      parseObject: parseTruncatedLyricsCandidates,
    });
    const durationMs = Date.now() - t0;
    trace.span.durationMs = durationMs;
    trace.span.candidates = result.object.candidates.length;
    trace.span.outputChars = JSON.stringify(result.object).length;
    logAI("generateLyricsLineCandidates", {
      model: effectiveCfg.model || effectiveCfg.provider,
      system,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs,
    });
    onMetrics?.({
      ttftMs: durationMs,
      totalMs: durationMs,
      usage: result.usage,
      finishReason: result.finishReason,
    });
    return {
      candidates: result.object.candidates.slice(0, LYRICS_CANDIDATE_CAP),
      usage: result.usage,
      finishReason: result.finishReason,
    };
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export const nextWordOptionsSchema = z.object({
  options: z.array(
    z.object({
      text: z.string(),
      kind: z.enum(["rhyme", "continuation"]),
    }),
  ),
});

async function generateNextWordOptionsViaDecisions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal: AbortSignal | undefined,
  onMetrics: ((metrics: LyricsCallMetrics) => void) | undefined,
  trace: TraceContext,
): Promise<z.infer<typeof nextWordOptionsSchema>> {
  try {
    // TODO(#144): pass { currentModelIsRankingOnly: true } before enabling
    // RANKING_ENABLED (see the comment on that flag in src/lib/ai-settings.ts).
    const generatorCfg = buildGeneratorConfig(cfg);
    const t0 = Date.now();
    const provider = buildProvider(generatorCfg, trace, {
      applyLyricsReasoning: true,
    });
    const result = await generateObjectLenient({
      provider,
      schema: nextWordOptionsSchema,
      system,
      prompt,
      maxOutputTokens: NEXT_WORD_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      signal,
      parseObject: parseNextWordOptions,
    });
    const generatorMs = Date.now() - t0;
    logAI("generateNextWordOptions (generator stage)", {
      model: generatorCfg.model,
      system,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs: generatorMs,
    });

    const unranked = result.object.options;
    const { items: ranked, ranker } = await rankByDecisions(
      buildRankingConfig(cfg),
      system,
      prompt,
      unranked,
      signal,
    );
    const pickedIndex = ranked[0] ? unranked.indexOf(ranked[0]) : 0;

    const totalMs = Date.now() - t0;
    const usage = ranker
      ? addUsage(result.usage, decisionsUsageAsLanguageModelUsage(ranker.usage))
      : result.usage;
    trace.span.durationMs = totalMs;
    trace.span.outputChars = JSON.stringify(ranked).length;
    onMetrics?.({
      ttftMs: totalMs,
      totalMs,
      usage,
      finishReason: result.finishReason,
      generator: {
        durationMs: generatorMs,
        usage: result.usage,
        model: generatorCfg.model,
      },
      ranker,
      unrankedCandidates: unranked.map((o) => o.text),
      pickedIndex: pickedIndex < 0 ? 0 : pickedIndex,
    });
    return { options: ranked };
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export async function generateNextWordOptions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  signal?: AbortSignal,
  onMetrics?: (metrics: LyricsCallMetrics) => void,
  options?: { trace?: TraceContext },
): Promise<z.infer<typeof nextWordOptionsSchema>> {
  const trace = resolveTrace(options?.trace, { operation: "next_word" });
  await annotateTrace(trace, {
    system,
    prompt,
    params: {
      maxOutputTokens: NEXT_WORD_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      schema: "nextWordOptions",
    },
  });

  if (isRankingActive(cfg)) {
    return generateNextWordOptionsViaDecisions(
      cfg,
      system,
      prompt,
      signal,
      onMetrics,
      trace,
    );
  }
  try {
    const effectiveCfg = await ensureTextCapableConfig(cfg);
    const provider = buildProvider(effectiveCfg, trace, {
      applyLyricsReasoning: true,
    });
    const t0 = Date.now();
    const result = await generateObjectLenient({
      provider,
      schema: nextWordOptionsSchema,
      system,
      prompt,
      maxOutputTokens: NEXT_WORD_MAX_OUTPUT_TOKENS,
      maxRetries: 0,
      signal,
      parseObject: parseNextWordOptions,
    });
    const durationMs = Date.now() - t0;
    trace.span.durationMs = durationMs;
    trace.span.outputChars = JSON.stringify(result.object).length;
    logAI("generateNextWordOptions", {
      model: effectiveCfg.model || effectiveCfg.provider,
      system,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs,
    });
    // generateObject resolves once, with no partial results — TTFT == total.
    onMetrics?.({
      ttftMs: durationMs,
      totalMs: durationMs,
      usage: result.usage,
      finishReason: result.finishReason,
    });
    return result.object;
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

const ALL_LYRIC_MODES: [LyricSuggestionMode, ...LyricSuggestionMode[]] = [
  "completion",
  "alternative",
  "next_line",
  "next_word",
];

// mode is a plain string, not z.enum(ALL_LYRIC_MODES) — one item with a
// mode the caller doesn't recognize (or, via buildPopupSuggestionsSchema
// below, one that's simply disabled) must not fail validation for the
// WHOLE response. filterPopupSuggestions is what actually enforces which
// modes are allowed to show, applied after parsing.
export const popupSuggestionsSchema = z.object({
  suggestions: z.array(
    z.object({
      mode: z.string(),
      text: z.string(),
    }),
  ),
});

export type PopupSuggestions = z.infer<typeof popupSuggestionsSchema>;

// Shared by buildPopupSuggestionsSchema and generatePopupSuggestions's two
// filterPopupSuggestions call sites, so both agree on what "enabled" means
// when the caller passes an empty list — in practice that never happens
// with a real popup request (determineSuggestionMode returns null before
// buildLyricsPopupPrompt is ever called with no modes on), so this is a
// harmless, mutually-consistent fallback rather than a meaningful default.
function resolvedPopupModes(
  enabledModes: LyricSuggestionMode[],
): LyricSuggestionMode[] {
  return enabledModes.length > 0 ? enabledModes : ALL_LYRIC_MODES;
}

// R5: built from the modes the writer actually has enabled, so the model is
// given a concrete, dynamic target. The schema itself no longer REJECTS a
// disabled/unknown mode (that used to fail validation for every suggestion
// in the response, not just the offending one, triggering a lenient
// generateText retry) — only the field's description changes with
// `enabledModes`; filterPopupSuggestions drops anything that doesn't
// actually belong once the reply is parsed.
export function buildPopupSuggestionsSchema(
  enabledModes: LyricSuggestionMode[],
) {
  const modes = resolvedPopupModes(enabledModes);
  return z.object({
    suggestions: z.array(
      z.object({
        mode: z.string().describe(`One of: ${modes.join(", ")}`),
        text: z.string(),
      }),
    ),
  });
}

// R5 review (#78 acceptance criterion): the popup must never show an item
// whose mode isn't enabled. Applied after parsing (both the standard and
// decisions generation paths below) rather than relying on the now-lenient
// schema to reject it, so one bad item just gets dropped instead of failing
// the entire response. A plain intersection against `enabledModes` as
// given — callers that want the "empty means no restriction" convenience
// (resolvedPopupModes above) resolve it before calling this.
export function filterPopupSuggestions<T extends { mode: string }>(
  items: T[],
  enabledModes: LyricSuggestionMode[],
): (T & { mode: LyricSuggestionMode })[] {
  const allowed = new Set<string>(enabledModes);
  return items.filter((item): item is T & { mode: LyricSuggestionMode } =>
    allowed.has(item.mode),
  );
}

// What generatePopupSuggestions actually hands back — narrower than the raw
// schema's `mode: string` because every caller below runs the result
// through filterPopupSuggestions before returning.
export interface ResolvedPopupSuggestions {
  suggestions: (PopupSuggestions["suggestions"][number] & {
    mode: LyricSuggestionMode;
  })[];
}

async function generatePopupSuggestionsViaDecisions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  enabledModes: LyricSuggestionMode[] | undefined,
  signal: AbortSignal | undefined,
  trace: TraceContext,
): Promise<ResolvedPopupSuggestions> {
  try {
    // TODO(#144): pass { currentModelIsRankingOnly: true } before enabling
    // RANKING_ENABLED (see the comment on that flag in src/lib/ai-settings.ts).
    const generatorCfg = buildGeneratorConfig(cfg);
    const t0 = Date.now();
    const provider = buildProvider(generatorCfg, trace, {
      applyLyricsReasoning: true,
    });
    const result = await generateObjectLenient({
      provider,
      schema: buildPopupSuggestionsSchema(enabledModes ?? []),
      system,
      prompt,
      maxOutputTokens: 300,
      maxRetries: 1,
      signal,
    });
    logAI("generatePopupSuggestions (generator stage)", {
      model: generatorCfg.model,
      system,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs: Date.now() - t0,
    });

    const allowed = filterPopupSuggestions(
      result.object.suggestions,
      resolvedPopupModes(enabledModes ?? []),
    );
    // Rank within the list — the popup shows every suggestion, best first.
    const { items: ranked } = await rankByDecisions(
      buildRankingConfig(cfg),
      system,
      prompt,
      allowed,
      signal,
    );
    trace.span.durationMs = Date.now() - t0;
    trace.span.outputChars = JSON.stringify(ranked).length;
    return { suggestions: ranked };
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export async function generatePopupSuggestions(
  cfg: AIConfig,
  system: string,
  prompt: string,
  enabledModes?: LyricSuggestionMode[],
  signal?: AbortSignal,
  options?: { trace?: TraceContext },
): Promise<ResolvedPopupSuggestions> {
  const trace = resolveTrace(options?.trace, { operation: "popup" });
  await annotateTrace(trace, {
    system,
    prompt,
    params: { maxOutputTokens: 300, maxRetries: 1, schema: "popupSuggestions" },
  });

  if (isRankingActive(cfg)) {
    return generatePopupSuggestionsViaDecisions(
      cfg,
      system,
      prompt,
      enabledModes,
      signal,
      trace,
    );
  }
  try {
    const effectiveCfg = await ensureTextCapableConfig(cfg);
    const provider = buildProvider(effectiveCfg, trace, {
      applyLyricsReasoning: true,
    });
    const t0 = Date.now();
    const result = await generateObjectLenient({
      provider,
      schema: buildPopupSuggestionsSchema(enabledModes ?? []),
      system,
      prompt,
      maxOutputTokens: 300,
      maxRetries: 1,
      signal,
    });
    trace.span.durationMs = Date.now() - t0;
    trace.span.outputChars = JSON.stringify(result.object).length;
    logAI("generatePopupSuggestions", {
      model: effectiveCfg.model || effectiveCfg.provider,
      system,
      prompt,
      usage: result.usage,
      finishReason: result.finishReason,
      servedBy: result.response?.modelId,
      text: JSON.stringify(result.object),
      durationMs: trace.span.durationMs,
    });
    return {
      suggestions: filterPopupSuggestions(
        result.object.suggestions,
        resolvedPopupModes(enabledModes ?? []),
      ),
    };
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}

export async function generateStyleSummary(
  cfg: AIConfig,
  recentAccepted: string[],
  signal?: AbortSignal,
  options?: { trace?: TraceContext },
): Promise<string> {
  if (recentAccepted.length === 0) return "";
  const trace = resolveTrace(options?.trace, { operation: "style_summary" });
  // Decisions models can't write text — fall back to the generator model.
  const effectiveCfg = await ensureTextCapableConfig(cfg);
  const provider = buildProvider(effectiveCfg, trace, {
    applyLyricsReasoning: true,
  });
  const t0 = Date.now();
  const prompt = `Analyse the following song lyric lines written by a musician. Write a 1-2 sentence description of their lyric writing style — focus on rhyme scheme, line length, imagery, tone, and vocabulary register. Be concise and specific.\n\nLines:\n${recentAccepted.map((t, i) => `${i + 1}. ${t}`).join("\n")}\n\nDescription:`;
  await annotateTrace(trace, {
    prompt,
    params: { maxOutputTokens: 60, maxRetries: 1 },
  });
  try {
    const result = await generateText({
      model: provider,
      prompt,
      maxOutputTokens: 60,
      maxRetries: 1,
      abortSignal: signal,
      onFinish({ text, usage, finishReason, response }) {
        trace.span.durationMs = Date.now() - t0;
        trace.span.outputChars = text.length;
        logAI("generateStyleSummary", {
          model: effectiveCfg.model || effectiveCfg.provider,
          prompt: `${recentAccepted.length} lyric lines`,
          usage,
          finishReason,
          servedBy: response?.modelId,
          text,
          durationMs: trace.span.durationMs,
        });
      },
    });
    return result.text.trim();
  } catch (err) {
    finalizeTraceError(trace, err);
    throw err;
  }
}
