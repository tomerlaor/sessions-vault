// Importing scripts/ai-cli.ts runs its top-level parseArgs() and main(): both
// are safe under vitest because process.argv in the test worker carries no
// CLI-style flags (so parseArgs sees an empty argv, and main() just prints
// help and returns, since there's no command to run).
import { describe, it, expect, beforeAll, vi, afterEach } from "vitest";

describe("ai-cli --reasoning", () => {
  beforeAll(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
  });

  it("resolveLyricsReasoning maps the CLI flag onto AIConfig.lyricsReasoning", async () => {
    const { resolveLyricsReasoning } = await import("../scripts/ai-cli");
    expect(resolveLyricsReasoning("off")).toBe("off");
    expect(resolveLyricsReasoning("default")).toBe("provider-default");
    expect(resolveLyricsReasoning("minimal")).toBe("minimal");
    expect(resolveLyricsReasoning("low")).toBe("low");
    expect(resolveLyricsReasoning("medium")).toBe("medium");
    expect(resolveLyricsReasoning("high")).toBe("high");
  });

  it("buildConfig defaults lyricsReasoning to 'off' when --reasoning is omitted", async () => {
    const { buildConfig } = await import("../scripts/ai-cli");
    expect(buildConfig().lyricsReasoning).toBe("off");
  });

  // #143: candidates everywhere moved from 2-8 to 2-3 (#141); the ranking
  // fields mirror --decisions/--model so isRankingActive (src/lib/ai.ts)
  // can drive the same --decisions flow once RANKING_ENABLED is flipped on.
  it("buildConfig defaults candidates to 3 and leaves ranking off for a plain model", async () => {
    const { buildConfig } = await import("../scripts/ai-cli");
    const cfg = buildConfig();
    expect(cfg.lyricsCandidateCount).toBe(3);
    expect(cfg.lyricsRankingEnabled).toBe(false);
    expect(cfg.lyricsRankingModel).toBeUndefined();
  });
});

describe("ai-cli --decisions / --candidates (#143 review)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("buildConfig default generator matches the app OpenRouter default (Haiku 5.5)", async () => {
    const { buildConfig } = await import("../scripts/ai-cli");
    expect(buildConfig().lyricsGeneratorModel).toBe(
      "anthropic/claude-haiku-5.5",
    );
  });

  it("--decisions on marks ranking enabled and uses --model as the ranking model", async () => {
    const { buildConfigFrom } = await import("../scripts/ai-cli");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cfg = buildConfigFrom({
      decisions: "on",
      model: "anthropic/claude-haiku-5.5",
    });
    expect(cfg.lyricsDecisionsMode).toBe("on");
    expect(cfg.lyricsRankingEnabled).toBe(true);
    expect(cfg.lyricsRankingModel).toBe("anthropic/claude-haiku-5.5");
    warn.mockRestore();
  });

  it("--decisions off leaves ranking off even for a jev model", async () => {
    const { buildConfigFrom } = await import("../scripts/ai-cli");
    const cfg = buildConfigFrom({
      decisions: "off",
      model: "typesafe/jev-1.14",
    });
    expect(cfg.lyricsDecisionsMode).toBe("off");
    expect(cfg.lyricsRankingEnabled).toBe(false);
    expect(cfg.lyricsRankingModel).toBeUndefined();
  });

  it("--decisions auto + a jev model turns ranking on", async () => {
    const { buildConfigFrom } = await import("../scripts/ai-cli");
    const cfg = buildConfigFrom({
      decisions: "auto",
      model: "typesafe/jev-1.14",
    });
    expect(cfg.lyricsDecisionsMode).toBe("auto");
    expect(cfg.lyricsRankingEnabled).toBe(true);
    expect(cfg.lyricsRankingModel).toBe("typesafe/jev-1.14");
  });

  it("parseCandidatesOption rejects 1 and 4", async () => {
    const { parseCandidatesOption } = await import("../scripts/ai-cli");
    expect(() => parseCandidatesOption("1")).toThrow(
      /must be an integer between 2 and 3/,
    );
    expect(() => parseCandidatesOption("4")).toThrow(
      /must be an integer between 2 and 3/,
    );
    expect(parseCandidatesOption("2")).toBe(2);
    expect(parseCandidatesOption("3")).toBe(3);
  });

  it("warns when --decisions on is a no-op because RANKING_ENABLED is off", async () => {
    const { buildConfigFrom, DECISIONS_ON_NOOP_WARNING } =
      await import("../scripts/ai-cli");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    buildConfigFrom({ decisions: "on", model: "typesafe/jev-1.14" });
    expect(warn).toHaveBeenCalledWith(DECISIONS_ON_NOOP_WARNING);
  });
});
