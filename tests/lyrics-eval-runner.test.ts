import { describe, it, expect, vi, beforeEach } from "vitest";

const {
  streamLyricsSuggestionMock,
  generateNextWordOptionsMock,
  generateLyricsLineCandidatesMock,
} = vi.hoisted(() => ({
  streamLyricsSuggestionMock: vi.fn(),
  generateNextWordOptionsMock: vi.fn(),
  generateLyricsLineCandidatesMock: vi.fn(),
}));

vi.mock("../src/lib/ai", async () => {
  const actual =
    await vi.importActual<typeof import("../src/lib/ai")>("../src/lib/ai");
  return {
    ...actual,
    streamLyricsSuggestion: streamLyricsSuggestionMock,
    generateNextWordOptions: generateNextWordOptionsMock,
    generateLyricsLineCandidates: generateLyricsLineCandidatesMock,
  };
});

import { runTrial, CHECK_NAMES } from "../scripts/lyrics-eval/runner";
import type { EvalFixture } from "../scripts/lyrics-eval/types";
import type { AIConfig } from "../src/types";

const cfg: AIConfig = {
  provider: "openai",
  apiKey: "test-key",
  baseUrl: "",
  model: "gpt-4.1-mini",
};

function fixture(overrides: Partial<EvalFixture> = {}): EvalFixture {
  return {
    id: "test-fixture",
    lang: "en",
    mode: "next_line",
    lyrics: "I walked down a street in the rain",
    cursor: 36,
    expect: {},
    ...overrides,
  };
}

beforeEach(() => {
  streamLyricsSuggestionMock.mockReset();
  generateNextWordOptionsMock.mockReset();
  generateLyricsLineCandidatesMock.mockReset();
});

describe("runTrial: empty-output / length-reasoning classification", () => {
  it("errors (not a format fail) when the stream yields nothing and finishReason is length with reasoning tokens spent", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({
        ttftMs: null,
        totalMs: 50,
        usage: {
          outputTokens: 80,
          outputTokenDetails: { reasoningTokens: 80 },
        },
        finishReason: "length",
      });
      if (false as boolean) yield "";
    });

    const trial = await runTrial(cfg, fixture());

    expect(trial.error).toMatch(/length/);
    expect(trial.rawOutput).toBe("");
    for (const name of CHECK_NAMES) {
      expect(trial.checks[name].status).toBe("skip");
    }
  });

  it("stays a format fail (not an error) when empty output has finishReason stop and no reasoning tokens", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({
        ttftMs: 5,
        totalMs: 10,
        usage: {
          outputTokens: 0,
          outputTokenDetails: { reasoningTokens: 0 },
        },
        finishReason: "stop",
      });
      if (false as boolean) yield "";
    });

    const trial = await runTrial(cfg, fixture());

    expect(trial.error).toBeUndefined();
    expect(trial.checks.format.status).toBe("fail");
    expect(trial.checks.format.detail).toBe("empty output");
  });
});

describe("runTrial: next_word with zero options", () => {
  it("errors instead of scoring aggregateOptionChecks' format fail", async () => {
    generateNextWordOptionsMock.mockImplementation(
      async (
        _cfg: AIConfig,
        _system: string,
        _prompt: string,
        _signal: AbortSignal | undefined,
        onMetrics?: (m: unknown) => void,
      ) => {
        onMetrics?.({ ttftMs: 10, totalMs: 10, usage: {} });
        return { options: [] };
      },
    );

    const trial = await runTrial(cfg, fixture({ mode: "next_word" }));

    expect(trial.error).toBe("no options returned");
    for (const name of CHECK_NAMES) {
      expect(trial.checks[name].status).toBe("skip");
    }
  });
});

describe("runTrial: normal trials still score", () => {
  it("scores a non-empty stream trial normally", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({
        ttftMs: 5,
        totalMs: 20,
        usage: { outputTokens: 4 },
        finishReason: "stop",
      });
      yield "down the empty road";
    });

    const trial = await runTrial(cfg, fixture());

    expect(trial.error).toBeUndefined();
    expect(trial.rawOutput).toBe("down the empty road");
    expect(trial.checks.format.status).not.toBe("skip");
  });

  it("flags omittedLeadingSpace (#102 diagnostic) for a glued completion-mode trial", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({ ttftMs: 5, totalMs: 20, usage: {}, finishReason: "stop" });
      yield "away";
    });

    const trial = await runTrial(
      cfg,
      fixture({
        mode: "completion",
        lyrics: "I walk",
        cursor: 6,
      }),
    );

    expect(trial.error).toBeUndefined();
    expect(trial.omittedLeadingSpace).toBe(true);
    // The diagnostic is independent from pass/fail — format still passes.
    expect(trial.checks.format.status).toBe("pass");
  });

  it("does not flag omittedLeadingSpace when the prefix already ends in whitespace", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({ ttftMs: 5, totalMs: 20, usage: {}, finishReason: "stop" });
      yield "away";
    });

    const trial = await runTrial(
      cfg,
      fixture({
        mode: "completion",
        lyrics: "I walk ",
        cursor: 7,
      }),
    );

    expect(trial.omittedLeadingSpace).toBe(false);
  });

  it("scores formatRaw against the raw reply, separately from the sanitized format check", async () => {
    // A labeled, quoted reply fails format on the raw text but passes once
    // sanitizeLyricsOutput cleans it up — formatRaw must reflect the raw
    // (pre-sanitize) model behavior, not the same pass the sanitized check
    // already reports.
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({ ttftMs: 5, totalMs: 20, usage: {}, finishReason: "stop" });
      yield 'Next line: "down the empty road"';
    });

    const trial = await runTrial(cfg, fixture());

    expect(trial.formatRaw?.status).toBe("fail");
    expect(trial.checks.format.status).toBe("pass");
  });

  it("scores a non-empty next_word trial normally", async () => {
    generateNextWordOptionsMock.mockImplementation(
      async (
        _cfg: AIConfig,
        _system: string,
        _prompt: string,
        _signal: AbortSignal | undefined,
        onMetrics?: (m: unknown) => void,
      ) => {
        onMetrics?.({ ttftMs: 10, totalMs: 10, usage: {} });
        return {
          options: [
            { text: "slowly", kind: "continuation" },
            { text: "away", kind: "rhyme" },
          ],
        };
      },
    );

    const trial = await runTrial(cfg, fixture({ mode: "next_word" }));

    expect(trial.error).toBeUndefined();
    expect(trial.checks.format.status).not.toBe("skip");
  });
});

// M4 (R5 review, owner decision): completion keeps the legacy streaming
// path even under --line-candidates, so a before/after run is
// apples-to-apples — only next_line/alternative switch to the structured
// multi-candidate call.
describe("runTrial: M4 — completion stays on the legacy path under --line-candidates", () => {
  it("completion issues exactly one stream call and zero generateLyricsLineCandidates calls", async () => {
    streamLyricsSuggestionMock.mockImplementation(async function* (
      _cfg: AIConfig,
      _system: string,
      _prompt: string,
      _signal: AbortSignal | undefined,
      onMetrics?: (m: unknown) => void,
    ) {
      onMetrics?.({ ttftMs: 5, totalMs: 20, usage: {}, finishReason: "stop" });
      yield "away";
    });

    const trial = await runTrial(
      cfg,
      fixture({ mode: "completion", lyrics: "I walk ", cursor: 7 }),
      { candidates: true },
    );

    expect(trial.error).toBeUndefined();
    expect(streamLyricsSuggestionMock).toHaveBeenCalledTimes(1);
    expect(generateLyricsLineCandidatesMock).not.toHaveBeenCalled();
  });

  it("next_line DOES use generateLyricsLineCandidates under --line-candidates", async () => {
    generateLyricsLineCandidatesMock.mockImplementation(
      async (
        _cfg: AIConfig,
        _system: string,
        _prompt: string,
        _signal: AbortSignal | undefined,
        onMetrics?: (m: unknown) => void,
      ) => {
        onMetrics?.({ ttftMs: 10, totalMs: 10, usage: {} });
        return { candidates: [{ text: "down the empty road" }] };
      },
    );

    const trial = await runTrial(cfg, fixture({ mode: "next_line" }), {
      candidates: true,
    });

    expect(trial.error).toBeUndefined();
    expect(generateLyricsLineCandidatesMock).toHaveBeenCalledTimes(1);
    expect(streamLyricsSuggestionMock).not.toHaveBeenCalled();
  });
});
