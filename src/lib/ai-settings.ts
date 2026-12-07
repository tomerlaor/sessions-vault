// Shared by the Settings UI (src/components/settings/SettingsModal.tsx) and
// the AI runtime (src/lib/ai.ts) so both read the exact same values — see
// issue #143.
//
// RANKING_ENABLED is the single kill switch for "Suggestion ranking" (a
// second model picking the best of several lyric candidates the first model
// wrote). It's off until the #141 M2 ranking-path fix has had more runway;
// flipping this one line to `true` (plus removing the "disabled" styling in
// SettingsModal's Advanced section) is meant to be the whole change needed
// to turn it back on.
//
// TODO(#144): before flipping this to true, pass `{ currentModelIsRankingOnly:
// true }` to the ranking-path `buildGeneratorConfig` calls in src/lib/ai.ts
// (generateDecisionsCandidateTexts, generateNextWordOptionsViaDecisions,
// generatePopupSuggestionsViaDecisions — currently around lines 1070, 1444,
// and 1671). Without that, a catalog-only ranking id left in `cfg.model`
// would be used as the writer once ranking is on. The standard
// (flag-off) path already passes the flag via ensureTextCapableConfig.
// Do not change those call sites until this flag is enabled.
export const RANKING_ENABLED = false;

// Plain Haiku 5.5, reasoning off (Tomer's decision on #143) — the model a
// fresh install, or any saved config with no model, resolves to. Matches the
// STATIC_REASONING_SEED entry in src/lib/openrouter.ts, so reasoning control
// works for it even before the OpenRouter catalog fetch resolves.
export const DEFAULT_OPENROUTER_MODEL_ID = "anthropic/claude-haiku-5.5";

// ANTHROPIC_MODELS (src/lib/ai.ts) has no Haiku 5.5 id yet, so the native
// Anthropic provider keeps its pre-existing default rather than pointing at
// an id that doesn't exist in that list — a deliberate, documented deviation
// from "default is anthropic/claude-haiku-5.5" for that one provider.
export const DEFAULT_ANTHROPIC_MODEL_ID = "claude-haiku-4-5-20251001";

// "Options per suggestion" (Suggestion ranking, Advanced). #141 found the
// lyrics UI never shows more than 3, so the cap moved down from 8 to 3
// everywhere a candidate count is read or written.
export const MIN_LYRICS_CANDIDATE_COUNT = 2;
export const MAX_LYRICS_CANDIDATE_COUNT = 3;
export const DEFAULT_LYRICS_CANDIDATE_COUNT = 3;

export function clampLyricsCandidateCount(n: number | undefined): number {
  const v = Math.round(n ?? DEFAULT_LYRICS_CANDIDATE_COUNT);
  if (!Number.isFinite(v)) return DEFAULT_LYRICS_CANDIDATE_COUNT;
  return Math.min(
    MAX_LYRICS_CANDIDATE_COUNT,
    Math.max(MIN_LYRICS_CANDIDATE_COUNT, v),
  );
}

// Settings → AI provider → Advanced: shown when a ranking-only model
// (isRankingOnlyModel, src/lib/openrouter-decisions.ts) is picked as the
// default Model or a per-feature writer (Lyrics suggestions / Tab
// structure) instead of under Suggestion ranking.
export const RANKING_ONLY_WRITER_WARNING_BASE =
  "This model can only rank suggestions, not write them.";

// Don't point at Suggestion ranking while that block is "Coming soon".
export const RANKING_ONLY_WRITER_WARNING = RANKING_ENABLED
  ? `${RANKING_ONLY_WRITER_WARNING_BASE} Pick it under Suggestion ranking instead.`
  : `${RANKING_ONLY_WRITER_WARNING_BASE} Suggestion ranking is coming soon.`;

// Display-only friendly names for the Settings "Model" combobox — "Claude
// Haiku 5.5 · anthropic/claude-haiku-5.5" rather than a bare id. Unknown ids
// (a hand-typed OpenRouter id, a local Ollama/LM Studio model name) just
// show as-is; this is cosmetic, never used for routing.
const FRIENDLY_MODEL_NAMES: Record<string, string> = {
  [DEFAULT_OPENROUTER_MODEL_ID]: "Claude Haiku 5.5",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-opus-4-7": "Claude Opus 4.7",
  "gpt-4.1": "GPT-4.1",
  "gpt-4.1-mini": "GPT-4.1 Mini",
  "gpt-4.1-nano": "GPT-4.1 Nano",
  "gpt-4o": "GPT-4o",
  "gpt-4o-mini": "GPT-4o Mini",
  "o4-mini": "o4-mini",
  o3: "o3",
  "o3-mini": "o3-mini",
  "o3-pro": "o3-pro",
  o1: "o1",
  "o1-mini": "o1-mini",
  "o1-pro": "o1-pro",
};

export function friendlyModelName(id: string): string | null {
  return FRIENDLY_MODEL_NAMES[id] ?? null;
}

export function friendlyModelLabel(id: string): string {
  const name = friendlyModelName(id);
  return name ? `${name} · ${id}` : id;
}
