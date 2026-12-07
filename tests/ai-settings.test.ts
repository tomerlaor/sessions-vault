import { describe, it, expect } from "vitest";
import {
  RANKING_ENABLED,
  DEFAULT_OPENROUTER_MODEL_ID,
  MIN_LYRICS_CANDIDATE_COUNT,
  MAX_LYRICS_CANDIDATE_COUNT,
  DEFAULT_LYRICS_CANDIDATE_COUNT,
  clampLyricsCandidateCount,
  friendlyModelName,
  friendlyModelLabel,
} from "../src/lib/ai-settings";
import {
  DEFAULT_LYRICS_CANDIDATE_COUNT as AI_DEFAULT_COUNT,
  MIN_LYRICS_CANDIDATE_COUNT as AI_MIN_COUNT,
  MAX_LYRICS_CANDIDATE_COUNT as AI_MAX_COUNT,
  DEFAULT_MODELS,
} from "../src/lib/ai";

describe("RANKING_ENABLED", () => {
  it("is off — #143's Suggestion ranking stays disabled until #141 M2 gets more runway", () => {
    expect(RANKING_ENABLED).toBe(false);
  });
});

describe("candidate count bounds (#141: capped at 3 everywhere)", () => {
  it("min/max/default are 2/3/3", () => {
    expect(MIN_LYRICS_CANDIDATE_COUNT).toBe(2);
    expect(MAX_LYRICS_CANDIDATE_COUNT).toBe(3);
    expect(DEFAULT_LYRICS_CANDIDATE_COUNT).toBe(3);
  });

  it("src/lib/ai.ts re-exports the exact same constants (one source of truth)", () => {
    expect(AI_MIN_COUNT).toBe(MIN_LYRICS_CANDIDATE_COUNT);
    expect(AI_MAX_COUNT).toBe(MAX_LYRICS_CANDIDATE_COUNT);
    expect(AI_DEFAULT_COUNT).toBe(DEFAULT_LYRICS_CANDIDATE_COUNT);
  });

  it("clampLyricsCandidateCount clamps below 2, above 3, and defaults when undefined", () => {
    expect(clampLyricsCandidateCount(0)).toBe(2);
    expect(clampLyricsCandidateCount(1)).toBe(2);
    expect(clampLyricsCandidateCount(2)).toBe(2);
    expect(clampLyricsCandidateCount(3)).toBe(3);
    expect(clampLyricsCandidateCount(4)).toBe(3);
    expect(clampLyricsCandidateCount(8)).toBe(3);
    expect(clampLyricsCandidateCount(undefined)).toBe(3);
    expect(clampLyricsCandidateCount(Number.NaN)).toBe(3);
  });
});

describe("default model", () => {
  it("OpenRouter's default is anthropic/claude-haiku-5.5", () => {
    expect(DEFAULT_OPENROUTER_MODEL_ID).toBe("anthropic/claude-haiku-5.5");
    expect(DEFAULT_MODELS.openrouter).toBe(DEFAULT_OPENROUTER_MODEL_ID);
  });
});

describe("friendlyModelName / friendlyModelLabel", () => {
  it("resolves a known id to its friendly name", () => {
    expect(friendlyModelName("anthropic/claude-haiku-5.5")).toBe(
      "Claude Haiku 5.5",
    );
  });

  it("returns null for an unknown id", () => {
    expect(friendlyModelName("some/unknown-model")).toBeNull();
  });

  it("combines friendly name and id for a known id", () => {
    expect(friendlyModelLabel("anthropic/claude-haiku-5.5")).toBe(
      "Claude Haiku 5.5 · anthropic/claude-haiku-5.5",
    );
  });

  it("falls back to the bare id for an unknown one", () => {
    expect(friendlyModelLabel("llama3")).toBe("llama3");
  });
});
