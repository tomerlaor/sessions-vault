// Pure, idempotent migration applied every time a saved AI config is read
// (src/db/queries/ai.ts's getAIConfig / getAIConfigWithoutKey) — see issue
// #143. Never called on a missing config (no saved row at all); only on one
// that already exists, however old.
import type { AIConfig } from "../types";
import { isDecisionsModelId } from "./openrouter-decisions";
import { DEFAULT_MODELS } from "./ai";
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

export function migrateAIConfig(raw: AIConfig): AIConfig {
  let cfg: AIConfig = { ...raw };

  // Pre-#143: a ranking-only ("decisions") model id could end up directly in
  // the per-feature lyrics override or the default model. Move it to the
  // new, dormant lyricsRankingModel field and restore the writer from
  // whatever used to generate the candidates it ranked — or leave it empty
  // ("Same as default") if there wasn't one. lyricsModel takes priority,
  // matching how resolveFeatureConfig already preferred it over `model`.
  const rankingField: "lyricsModel" | "model" | null = cfg.lyricsModel
    ? isDecisionsModelId(cfg.lyricsModel)
      ? "lyricsModel"
      : null
    : isDecisionsModelId(cfg.model)
      ? "model"
      : null;

  if (rankingField) {
    const legacyRankingModel = cfg[rankingField];
    cfg = {
      ...cfg,
      lyricsRankingModel: cfg.lyricsRankingModel || legacyRankingModel,
      [rankingField]: cfg.lyricsGeneratorModel || "",
    };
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
    const { lyricsDecisionsMode, ...rest } = cfg;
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
