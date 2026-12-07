import { describe, it, expect } from "vitest";
import { migrateAIConfig, freshAIConfig } from "../src/lib/ai-migration";
import type { AIConfig } from "../src/types";

describe("freshAIConfig", () => {
  it("defaults a brand-new install to OpenRouter Claude Haiku 5.5, reasoning off", () => {
    const cfg = freshAIConfig();
    expect(cfg.provider).toBe("openrouter");
    expect(cfg.model).toBe("anthropic/claude-haiku-5.5");
    expect(cfg.lyricsReasoning).toBe("off");
    expect(cfg.openRouterDenyDataCollection).toBe(true);
  });
});

describe("migrateAIConfig: defaults", () => {
  it("fills in the default model + reasoning off for any config with no model", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.model).toBe("anthropic/claude-haiku-5.5");
    expect(migrated.lyricsReasoning).toBe("off");
  });

  it("keeps the current provider's own default when it has no model (e.g. ollama)", () => {
    const cfg: AIConfig = {
      provider: "ollama",
      apiKey: "",
      baseUrl: "",
      model: "",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.model).toBe("llama3");
  });

  it("uses the existing native Anthropic default (no Haiku 5.5 id in ANTHROPIC_MODELS yet)", () => {
    const cfg: AIConfig = {
      provider: "anthropic",
      apiKey: "",
      baseUrl: "",
      model: "",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.model).toBe("claude-haiku-4-5-20251001");
  });

  it("never touches an already-saved model", () => {
    const cfg: AIConfig = {
      provider: "openai",
      apiKey: "",
      baseUrl: "",
      model: "gpt-4.1",
    };
    expect(migrateAIConfig(cfg).model).toBe("gpt-4.1");
  });

  it("defaults openRouterDenyDataCollection to true when unset", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-5.5",
    };
    expect(migrateAIConfig(cfg).openRouterDenyDataCollection).toBe(true);
  });

  it("keeps a saved openRouterDenyDataCollection: false (an explicit opt-in to data collection)", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-5.5",
      openRouterDenyDataCollection: false,
    };
    expect(migrateAIConfig(cfg).openRouterDenyDataCollection).toBe(false);
  });
});

describe("migrateAIConfig: preserves existing settings without loss", () => {
  it("keeps the saved model, key, and per-feature overrides untouched", () => {
    const cfg: AIConfig = {
      provider: "openai",
      apiKey: "sk-test",
      baseUrl: "",
      model: "gpt-4o",
      lyricsModel: "gpt-4o-mini",
      tabAgentModel: "gpt-4.1",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.apiKey).toBe("sk-test");
    expect(migrated.model).toBe("gpt-4o");
    expect(migrated.lyricsModel).toBe("gpt-4o-mini");
    expect(migrated.tabAgentModel).toBe("gpt-4.1");
  });
});

describe("migrateAIConfig: legacy ranking model migration", () => {
  it("moves a ranking-only lyricsModel into lyricsRankingModel and restores the writer from lyricsGeneratorModel", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsModel: "typesafe/jev-router",
      lyricsGeneratorModel: "anthropic/claude-haiku-4.5",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.lyricsRankingModel).toBe("typesafe/jev-router");
    expect(migrated.lyricsModel).toBe("anthropic/claude-haiku-4.5");
    expect(migrated.lyricsRankingEnabled).toBe(false);
  });

  it("moves a ranking-only default model into lyricsRankingModel, falling back the now-empty default model to the #143 default (there's no 'same as default' for the default itself)", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "typesafe/jev-1.14",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.lyricsRankingModel).toBe("typesafe/jev-1.14");
    expect(migrated.model).toBe("anthropic/claude-haiku-5.5");
  });

  it("drops lyricsDecisionsMode", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsDecisionsMode: "on",
    };
    expect(migrateAIConfig(cfg)).not.toHaveProperty("lyricsDecisionsMode");
  });

  it("is idempotent — running it twice gives the same result as running it once", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsModel: "typesafe/jev-router",
      lyricsGeneratorModel: "anthropic/claude-haiku-4.5",
      lyricsCandidateCount: 6,
      lyricsDecisionsMode: "on",
    };
    const once = migrateAIConfig(cfg);
    const twice = migrateAIConfig(once);
    expect(twice).toEqual(once);
  });
});

describe("migrateAIConfig: candidate count clamp (#141)", () => {
  it("clamps a legacy count above 3 down to 3", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsCandidateCount: 8,
    };
    expect(migrateAIConfig(cfg).lyricsCandidateCount).toBe(3);
  });

  it("clamps a count below 2 up to 2", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsCandidateCount: 1,
    };
    expect(migrateAIConfig(cfg).lyricsCandidateCount).toBe(2);
  });

  it("leaves an in-range count untouched", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
      lyricsCandidateCount: 2,
    };
    expect(migrateAIConfig(cfg).lyricsCandidateCount).toBe(2);
  });

  it("leaves an unset count untouched (no implicit default written)", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "anthropic/claude-haiku-4.5",
    };
    expect(migrateAIConfig(cfg).lyricsCandidateCount).toBeUndefined();
  });
});

describe("migrateAIConfig: model and lyricsModel are independent", () => {
  it("moves a ranking-only default model even when lyricsModel is a writer", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "sk-keep",
      baseUrl: "",
      model: "typesafe/jev-1.14",
      lyricsModel: "gpt-4o",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.lyricsRankingModel).toBe("typesafe/jev-1.14");
    expect(migrated.model).toBe("anthropic/claude-haiku-5.5");
    expect(migrated.lyricsModel).toBe("gpt-4o");
    expect(migrated.apiKey).toBe("sk-keep");
  });

  it("moves both fields in a single pass when model and lyricsModel are ranking-only", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "typesafe/jev-1.14",
      lyricsModel: "typesafe/jev-router",
      lyricsGeneratorModel: "anthropic/claude-haiku-4.5",
    };
    const migrated = migrateAIConfig(cfg);
    // lyricsModel is inspected first, so it seeds lyricsRankingModel;
    // model's jev then does not overwrite an already-set ranking model.
    expect(migrated.lyricsRankingModel).toBe("typesafe/jev-router");
    expect(migrated.lyricsModel).toBe("anthropic/claude-haiku-4.5");
    expect(migrated.model).toBe("anthropic/claude-haiku-4.5");
    expect(migrateAIConfig(migrated)).toEqual(migrated);
  });

  it("keeps an already-saved lyricsRankingModel rather than overwriting it", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "typesafe/jev-1.14",
      lyricsModel: "typesafe/jev-router",
      lyricsRankingModel: "already/ranker",
    };
    expect(migrateAIConfig(cfg).lyricsRankingModel).toBe("already/ranker");
  });

  it("moves a catalog-only id when lyricsDecisionsMode is on", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "acme/rank-only",
      lyricsDecisionsMode: "on",
    };
    const migrated = migrateAIConfig(cfg);
    expect(migrated.lyricsRankingModel).toBe("acme/rank-only");
    expect(migrated.model).toBe("anthropic/claude-haiku-5.5");
    expect(migrated).not.toHaveProperty("lyricsDecisionsMode");
  });

  it("moves a catalog-only id supplied via knownRankingIds even in auto mode", () => {
    const cfg: AIConfig = {
      provider: "openrouter",
      apiKey: "",
      baseUrl: "",
      model: "acme/rank-only",
      lyricsDecisionsMode: "auto",
    };
    const migrated = migrateAIConfig(cfg, new Set(["acme/rank-only"]));
    expect(migrated.lyricsRankingModel).toBe("acme/rank-only");
    expect(migrated.model).toBe("anthropic/claude-haiku-5.5");
  });
});

describe("migrateAIConfig: idempotence fuzz", () => {
  it("migrate(migrate(x)) equals migrate(x) over the legacy-field combos", () => {
    const models = [
      "",
      "anthropic/claude-haiku-5.5",
      "anthropic/claude-haiku-4.5",
      "typesafe/jev-1.14",
      "typesafe/jev-router",
      "gpt-4o",
      "acme/rank-only",
    ];
    const lyricsModels = [undefined, ...models];
    const generators = [
      undefined,
      "",
      "anthropic/claude-haiku-4.5",
      "anthropic/claude-haiku-5.5",
    ];
    const rankingModels = [undefined, "", "typesafe/jev-1.14"];
    const modes = [undefined, "auto", "on", "off"] as const;
    const counts = [undefined, 1, 3, 8];

    let checked = 0;
    for (const model of models) {
      for (const lyricsModel of lyricsModels) {
        for (const lyricsGeneratorModel of generators) {
          for (const lyricsRankingModel of rankingModels) {
            for (const lyricsDecisionsMode of modes) {
              for (const lyricsCandidateCount of counts) {
                const cfg: AIConfig = {
                  provider: "openrouter",
                  apiKey: "k",
                  baseUrl: "",
                  model,
                  ...(lyricsModel !== undefined ? { lyricsModel } : {}),
                  ...(lyricsGeneratorModel !== undefined
                    ? { lyricsGeneratorModel }
                    : {}),
                  ...(lyricsRankingModel !== undefined
                    ? { lyricsRankingModel }
                    : {}),
                  ...(lyricsDecisionsMode !== undefined
                    ? { lyricsDecisionsMode }
                    : {}),
                  ...(lyricsCandidateCount !== undefined
                    ? { lyricsCandidateCount }
                    : {}),
                };
                const once = migrateAIConfig(cfg);
                const twice = migrateAIConfig(once);
                expect(twice).toEqual(once);
                checked++;
              }
            }
          }
        }
      }
    }
    // 7 models × 8 lyricsModels × 4 generators × 3 rankingModels × 4 modes × 4 counts
    expect(checked).toBe(7 * 8 * 4 * 3 * 4 * 4);
  });
});
