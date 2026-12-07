// Pure, idempotent migration applied every time a saved AI config is read
// (src/db/queries/ai.ts's getAIConfig / getAIConfigWithoutKey) — see issue
// #143. Never called on a missing config (no saved row at all); only on one
// that already exists, however old.
import type { AIConfig, LyricsDecisionsMode } from "../types";
import { isDecisionsModelId } from "./openrouter-decisions";
import { DEFAULT_MODELS, OPENAI_MODELS, ANTHROPIC_MODELS } from "./ai";
import {
  DEFAULT_OPENROUTER_MODEL_ID,
  DEFAULT_ANTHROPIC_MODEL_ID,
  clampLyricsCandidateCount,
} from "./ai-settings";

function defaultModelFor(provider: AIConfig["provider"]): string {
  if (provider === "anthropic") return DEFAULT_ANTHROPIC_MODEL_ID;
  if (provider === "openrouter") return DEFAULT_OPENROUTER_MODEL_ID;
  return DEFAULT_MODELS[provider];
}

// Chat/writer models we must not treat as ranking-only just because a
// pre-#143 config had lyricsDecisionsMode: "on". Catalog-only ranking ids
// won't be in this set, so mode "on" still moves those.
const KNOWN_WRITER_MODEL_IDS: Set<string> = new Set([
  ...Object.values(DEFAULT_MODELS),
  ...OPENAI_MODELS,
  ...ANTHROPIC_MODELS,
  DEFAULT_OPENROUTER_MODEL_ID,
  DEFAULT_ANTHROPIC_MODEL_ID,
  // The pre-#143 OpenRouter default — still a writer, still in the wild.
  "anthropic/claude-haiku-4.5",
]);

function isKnownWriterModelId(id: string): boolean {
  return KNOWN_WRITER_MODEL_IDS.has(id);
}

// A saved id should move into lyricsRankingModel when it's a known
// ranking-only pattern (or in an optional catalog set), or when the user
// forced decisions detection on a non-writer id (catalog-only rankers).
function isLegacyRankingId(
  id: string | undefined,
  mode: LyricsDecisionsMode | undefined,
  knownRankingIds?: Set<string>,
): boolean {
  if (!id) return false;
  if (isDecisionsModelId(id, knownRankingIds)) return true;
  if (mode === "on") return !isKnownWriterModelId(id);
  return false;
}

// Moves one field into lyricsRankingModel. An already-populated
// lyricsRankingModel always wins; the writer is restored from the legacy
// generator if one was set, otherwise left empty so the later default-model
// fill (or "Same as default") can kick in.
function takeRankingModel(
  cfg: AIConfig,
  field: "model" | "lyricsModel",
): AIConfig {
  const legacy = cfg[field];
  if (!legacy) return cfg;
  return {
    ...cfg,
    lyricsRankingModel: cfg.lyricsRankingModel || legacy,
    [field]: cfg.lyricsGeneratorModel || "",
  };
}

export function migrateAIConfig(
  raw: AIConfig,
  knownRankingIds?: Set<string>,
): AIConfig {
  let cfg: AIConfig = { ...raw };
  const mode = cfg.lyricsDecisionsMode;

  // model and lyricsModel are migrated independently — a ranking-only id
  // in either field must move in a single pass (an existing
  // lyricsRankingModel wins). Checking only lyricsModel first, and skipping
  // model whenever lyricsModel was set, was not idempotent when both were
  // ranking-only, and left model=jev in place when lyricsModel was a writer.
  if (isLegacyRankingId(cfg.lyricsModel, mode, knownRankingIds)) {
    cfg = takeRankingModel(cfg, "lyricsModel");
  }
  if (isLegacyRankingId(cfg.model, mode, knownRankingIds)) {
    cfg = takeRankingModel(cfg, "model");
  }

  // Ranking stays off until a user actively turns it on under Advanced (and
  // RANKING_ENABLED, src/lib/ai-settings.ts, is also true) — never implied
  // just because a pre-#143 config happened to have a ranking model set.
  if (cfg.lyricsRankingEnabled === undefined) {
    cfg = { ...cfg, lyricsRankingEnabled: false };
  }

  // "Decisions model detection" is gone from the UI; nothing reads this
  // anymore.
  if (cfg.lyricsDecisionsMode !== undefined) {
    const { lyricsDecisionsMode: _dropped, ...rest } = cfg;
    cfg = rest;
  }

  // Carried over under the same field name ("Options per suggestion" in the
  // new Advanced UI), clamped to the new 2–3 range (#141).
  if (cfg.lyricsCandidateCount !== undefined) {
    cfg = {
      ...cfg,
      lyricsCandidateCount: clampLyricsCandidateCount(cfg.lyricsCandidateCount),
    };
  }

  // Fresh/missing model → the new default for this provider, reasoning off.
  if (!cfg.model) {
    cfg = {
      ...cfg,
      model: defaultModelFor(cfg.provider),
      lyricsReasoning: cfg.lyricsReasoning ?? "off",
    };
  }

  // Missing/undefined already means "deny" everywhere this is read
  // (src/lib/openrouter.ts's openRouterDataCollection) — set explicitly here
  // too so the new privacy checkbox always has a concrete saved value to
  // render.
  if (cfg.openRouterDenyDataCollection === undefined) {
    cfg = { ...cfg, openRouterDenyDataCollection: true };
  }

  return cfg;
}

// What a brand-new install's AI config starts from before anything has ever
// been saved — run through migrateAIConfig so the Settings UI's very first
// render already shows the #143 default (OpenRouter, Claude Haiku 5.5,
// reasoning off) instead of the pre-#143 OpenAI/empty-model placeholder.
export function freshAIConfig(): AIConfig {
  return migrateAIConfig({
    provider: "openrouter",
    apiKey: "",
    baseUrl: "",
    model: "",
  });
}
