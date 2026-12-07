// #143: with the REAL (unmocked) RANKING_ENABLED = false, no ai.ts call
// site may ever reach the OpenRouter Decisions endpoint — not even for a
// config that already has a ranking model configured (the exact "existing
// configs that had a ranking model set" acceptance criterion). The flag-on
// coverage for the same call sites lives in tests/ai.test.ts and
// tests/ai-reasoning.test.ts, which mock src/lib/ai-settings to flip it on.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { generateObjectMock, generateTextMock, streamTextMock } = vi.hoisted(
  () => ({
    generateObjectMock: vi.fn(async () => ({
      object: { options: [], suggestions: [] },
      usage: {},
      finishReason: "stop",
      response: { modelId: "mock" },
    })),
    generateTextMock: vi.fn(async () => ({
      text: "a plain reply",
      usage: {},
      finishReason: "stop",
      response: { modelId: "mock" },
    })),
    streamTextMock: vi.fn((opts: { onFinish?: (r: unknown) => void }) => {
      const usage = {};
      opts?.onFinish?.({
        text: "ok",
        usage,
        finishReason: "stop",
        response: { modelId: "mock" },
      });
      return {
        textStream: (async function* () {
          yield "ok";
        })(),
        usage: Promise.resolve(usage),
        finishReason: Promise.resolve("stop"),
      };
    }),
  }),
);

vi.mock("ai", () => ({
  generateObject: generateObjectMock,
  generateText: generateTextMock,
  streamText: streamTextMock,
  wrapLanguageModel: ({ model }: { model: unknown }) => model,
}));

import {
  isRankingActive,
  streamLyricsSuggestion,
  generateNextWordOptions,
  generatePopupSuggestions,
  generateLyricsLineCandidates,
  resolveFeatureConfig,
  testAIConnection,
} from "../src/lib/ai";
import {
  RANKING_ENABLED,
  DEFAULT_OPENROUTER_MODEL_ID,
} from "../src/lib/ai-settings";
import {
  OPENROUTER_DECISIONS_URL,
  OPENROUTER_DECISIONS_MODELS_URL,
  resetOpenRouterDecisionsModelsCache,
} from "../src/lib/openrouter-decisions";
import type { AIConfig } from "../src/types";

// ensureTextCapableConfig's existing (pre-#143) safety net still does a
// harmless, cached GET against the model *catalog* to see if a model id it
// doesn't recognize by pattern is secretly a decisions model — that's not
// what "never calls the decisions endpoint" is about. Only the alpha
// decisions POST (the actual ranking/judging call) must never fire.
function decisionsEndpointCalls(fetchMock: ReturnType<typeof vi.fn>): number {
  return fetchMock.mock.calls.filter(
    ([url]) => url === OPENROUTER_DECISIONS_URL,
  ).length;
}

// A "legacy ranking config": provider openrouter, a ranking-only model
// already sitting in lyricsRankingModel, and lyricsRankingEnabled turned on
// — exactly what migrateAIConfig produces from a pre-#143 config that had
// one set (src/lib/ai-migration.ts). RANKING_ENABLED being false must still
// win.
const legacyRankingCfg: AIConfig = {
  provider: "openrouter",
  apiKey: "or-key",
  baseUrl: "",
  model: "anthropic/claude-haiku-4.5",
  lyricsGeneratorModel: "anthropic/claude-haiku-4.5",
  lyricsRankingEnabled: true,
  lyricsRankingModel: "typesafe/jev-1.14",
};

describe("RANKING_ENABLED (real, unmocked)", () => {
  it("is false in this build", () => {
    expect(RANKING_ENABLED).toBe(false);
  });

  it("isRankingActive is false for a fully-configured ranking config", () => {
    expect(isRankingActive(legacyRankingCfg)).toBe(false);
  });
});

describe("ranking disabled: no ai.ts call site reaches the decisions endpoint", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    generateObjectMock.mockClear();
    generateTextMock.mockClear();
    streamTextMock.mockClear();
    resetOpenRouterDecisionsModelsCache();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("streamLyricsSuggestion never calls the decisions endpoint", async () => {
    const chunks: string[] = [];
    for await (const chunk of streamLyricsSuggestion(
      legacyRankingCfg,
      "sys",
      "prompt",
    )) {
      chunks.push(chunk);
    }
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    expect(streamTextMock).toHaveBeenCalledTimes(1);
  });

  it("generateNextWordOptions never calls the decisions endpoint", async () => {
    await generateNextWordOptions(legacyRankingCfg, "sys", "prompt");
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    expect(generateObjectMock).toHaveBeenCalledTimes(1);
  });

  it("generatePopupSuggestions never calls the decisions endpoint", async () => {
    await generatePopupSuggestions(legacyRankingCfg, "sys", "prompt");
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    expect(generateObjectMock).toHaveBeenCalledTimes(1);
  });

  it("testAIConnection never calls the decisions endpoint", async () => {
    await testAIConnection(legacyRankingCfg);
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    expect(generateTextMock).toHaveBeenCalledTimes(1);
  });

  it("generateLyricsLineCandidates never calls the decisions endpoint", async () => {
    generateObjectMock.mockResolvedValueOnce({
      object: { candidates: [{ text: "a line" }] },
      usage: {},
      finishReason: "stop",
      response: { modelId: "mock" },
    });
    await generateLyricsLineCandidates(legacyRankingCfg, "sys", "prompt");
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    expect(generateObjectMock).toHaveBeenCalledTimes(1);
  });
});

describe("writer fallback: skip a ranking-only cfg.model when no generator is set", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    generateObjectMock.mockClear();
    generateTextMock.mockClear();
    streamTextMock.mockClear();
    resetOpenRouterDecisionsModelsCache();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetOpenRouterDecisionsModelsCache();
  });

  const noGenerator: AIConfig = {
    provider: "openrouter",
    apiKey: "or-key",
    baseUrl: "",
    model: "typesafe/jev-1.14",
  };

  it("testAIConnection falls back to the OpenRouter default (Haiku 5.5) when no generator is set", async () => {
    await testAIConnection(noGenerator);
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    const usedModel = generateTextMock.mock.calls[0][0].model;
    expect(usedModel.modelId).toBe(DEFAULT_OPENROUTER_MODEL_ID);
    expect(usedModel.modelId).toBe("anthropic/claude-haiku-5.5");
  });

  it("streamLyricsSuggestion falls back to the default, not the ranking-only model", async () => {
    const iter = streamLyricsSuggestion(noGenerator, "sys", "prompt");
    for await (const chunk of iter) {
      expect(typeof chunk).toBe("string");
    }
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    const usedModel = streamTextMock.mock.calls[0][0].model;
    expect(usedModel.modelId).toBe(DEFAULT_OPENROUTER_MODEL_ID);
  });

  it("generateNextWordOptions via a lyricsModel override falls back to the default", async () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "",
      model: "anthropic/claude-haiku-5.5",
      lyricsModel: "typesafe/jev-1.14",
    };
    await generateNextWordOptions(
      resolveFeatureConfig(cfg, "lyrics"),
      "sys",
      "prompt",
    );
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    const usedModel = generateObjectMock.mock.calls[0][0].model;
    expect(usedModel.modelId).toBe(DEFAULT_OPENROUTER_MODEL_ID);
  });

  it("falls back for a catalog-only decisions id (not in the jev-* pattern)", async () => {
    fetchMock.mockImplementation(async (url: unknown) => {
      if (String(url) === OPENROUTER_DECISIONS_MODELS_URL) {
        return {
          ok: true,
          json: async () => ({
            data: [{ id: "acme/rank-only", name: "Acme Ranker" }],
          }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    await testAIConnection({
      provider: "openrouter",
      apiKey: "or-key",
      baseUrl: "",
      model: "acme/rank-only",
    });
    expect(decisionsEndpointCalls(fetchMock)).toBe(0);
    const usedModel = generateTextMock.mock.calls[0][0].model;
    expect(usedModel.modelId).toBe(DEFAULT_OPENROUTER_MODEL_ID);
  });
});
