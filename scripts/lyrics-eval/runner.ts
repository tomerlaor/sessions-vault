// Drives each fixture through the production prompt builders and model
// calls (src/lib/lyrics-ai.ts, src/lib/ai.ts), applies the checkers, and
// collects timing/usage. This module makes live network calls — it is only
// ever invoked from the `eval` CLI command, never from tests.
import type { LanguageModelUsage } from "ai";
import {
  generateLyricsLineCandidates,
  generateNextWordOptions,
  isRankingActive,
  streamLyricsSuggestion,
  type LyricsCallMetrics,
  type LyricsGeneratorStageMetrics,
  type LyricsRankerStageMetrics,
} from "../../src/lib/ai";
import {
  buildLyricsCandidatesPrompt,
  buildLyricsSuggestionPrompt,
  buildNextWordOptionsPrompt,
  chorusMirrorLine,
  computeCandidateTarget,
  normalizeNextWord,
  normalizeNextWordOptions,
  PROMPT_VERSION,
  rankLineCandidates,
  sanitizeSuggestion,
  usesLineCandidates,
  type LyricsSuggestionInput,
  type NextWordOption,
} from "../../src/lib/lyrics-ai";
import type { AIConfig } from "../../src/types";
import { rawTextFromObjectError } from "../../src/lib/parse-ai-json";
import { currentSection, loadEnglishDict } from "../../src/lib/prosody";
import {
  applyCopyGuard,
  sanitizeLyricsOutput,
  trimRepeatedTail,
} from "../../src/lib/lyrics-sanitize";
import {
  checkCliche,
  checkFormat,
  checkLanguage,
  checkNoCopy,
  checkOmittedLeadingSpace,
  checkRhyme,
  checkSyllables,
  type CheckContext,
  type CheckResult,
} from "./checks";
import type { EvalExpect, EvalFixture, EvalLang, EvalMode } from "./types";

export const CHECK_NAMES = [
  "format",
  "syllables",
  "rhyme",
  "noCopy",
  "language",
  "cliche",
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

// One pre-ranking candidate, scored with the same checkers as the trial
// winner. Present on the decisions "generate, then decide" path so the
// report can measure picker accuracy against first/random/best.
export interface ScoredCandidate {
  text: string;
  index: number;
  isPick: boolean;
  isFirst: boolean;
  checks: Record<CheckName, CheckResult>;
}

export interface TrialOutcome {
  rawOutput: string;
  ttftMs: number | null;
  totalMs: number;
  usage?: LanguageModelUsage;
  finishReason?: string;
  reasoningTokens?: number;
  error?: string;
  checks: Record<CheckName, CheckResult>;
  // Diagnostic only (see checkOmittedLeadingSpace in ./checks) — never
  // affects `checks` or the pass rate. Undefined for non-completion modes
  // and error trials, where the raw-adjacency signal doesn't apply.
  omittedLeadingSpace?: boolean;
  // Format, scored against the model's RAW (unsanitized) reply — a
  // diagnostic alongside `checks.format` (which scores the sanitized text
  // and so measures what the writer actually sees, not whether the model
  // followed the "bare line" instruction on its own). Never affects the
  // pass rate. Undefined for next_word (no single raw string to score) and
  // error trials.
  formatRaw?: CheckResult;
  // noCopy, scored against the pre-guard sanitized text — a diagnostic
  // alongside `checks.noCopy` (which scores the text after the client-side
  // copy guard has already dropped/rescued a copy, per the R6 review's
  // §7.1 fix — so `checks.noCopy` is close to always-pass by construction).
  // This is what would have failed without the guard. Never affects the
  // pass rate. Undefined for next_word and error trials.
  noCopyRaw?: CheckResult;
  // Present only when `model` is an OpenRouter decisions model — see
  // src/lib/ai.ts's "generate, then decide" pipeline.
  generator?: LyricsGeneratorStageMetrics;
  ranker?: LyricsRankerStageMetrics;
  candidates?: ScoredCandidate[];
  pickedIndex?: number;
}

export interface CaseResult {
  id: string;
  lang: EvalLang;
  mode: EvalMode;
  expect: EvalExpect;
  trials: TrialOutcome[];
  // Carried over from the fixture (see EvalFixture.notes) so the report
  // can flag a case whose fixture changed for reasons unrelated to the
  // model under test.
  notes?: string;
}

export interface EvalRunResult {
  meta: {
    model: string;
    provider: string;
    n: number;
    generatedAt: string;
    fixtureCount: number;
    // Set only when `model` was run as a decisions model (ranker); the
    // generator produced the actual candidate text it ranked.
    generatorModel?: string;
    // src/lib/lyrics-ai.ts's PROMPT_VERSION at run time, so a saved report
    // can be matched back to the prompt wording that produced it.
    promptVersion?: string;
    // R5: true when completion/next_line/alternative went through the new
    // multi-candidate path (--candidates) instead of the legacy
    // single-line stream. next_word is unaffected either way.
    candidatesMode?: boolean;
  };
  cases: CaseResult[];
}

interface CursorInfo {
  currentLine: string;
  textBeforeCursor: string;
  selectionStart: number;
  selectionEnd: number;
  referenceLine?: string;
}

// The lyric line a next_line candidate should match in length: the last
// *written* lyric line of the current section (cleaned, skipping
// headers/chords/remarks) — currentSection() already stops at the section
// boundary and drops anything that isn't a real lyric line, so the last
// entry is exactly that, whether the cursor sits right at the end of that
// line or on a fresh blank line after it.
//
// This is deliberately NOT "the last non-empty line before the cursor's
// line" (the old prevLine) — for almost every next_line fixture the cursor
// is at the end of the lyrics, so that would be the *second-to-last*
// written line, one too early.
function buildReferenceLine(
  lyrics: string,
  cursor: number,
): string | undefined {
  const lines = currentSection(lyrics, cursor);
  return lines[lines.length - 1];
}

// See the comment on EvalFixture in ./types.ts for the selection rule.
function deriveCursorInfo(fixture: EvalFixture): CursorInfo {
  const { lyrics, cursor, mode } = fixture;
  const lineStart = lyrics.lastIndexOf("\n", cursor - 1) + 1;
  const nextNewline = lyrics.indexOf("\n", cursor);
  const lineEnd = nextNewline === -1 ? lyrics.length : nextNewline;
  const currentLine = lyrics.slice(lineStart, lineEnd);
  const textBeforeCursor = lyrics.slice(lineStart, cursor);

  return {
    currentLine,
    textBeforeCursor,
    selectionStart: cursor,
    selectionEnd: mode === "alternative" ? lineEnd : cursor,
    referenceLine: buildReferenceLine(lyrics, cursor),
  };
}

function buildPromptInput(
  fixture: EvalFixture,
  cursor: CursorInfo,
): Omit<LyricsSuggestionInput, "mode"> {
  return {
    lyrics: fixture.lyrics,
    currentLine: cursor.currentLine,
    textBeforeCursor: cursor.textBeforeCursor,
    selectionStart: cursor.selectionStart,
    selectionEnd: cursor.selectionEnd,
    title: "Eval Song",
    bpm: fixture.bpm ?? null,
    key: fixture.key ?? null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    songContext: fixture.songContext ?? null,
  };
}

// format/language/cliché/no-copy apply to every option — the case only
// passes the check if every option does. If every option skips, the check
// skips; otherwise any single failure fails the whole check.
function aggregateOptionChecks(
  options: NextWordOption[],
  checkFn: (text: string) => CheckResult,
): CheckResult {
  if (options.length === 0) {
    return { status: "fail", detail: "no options returned" };
  }
  const results = options.map((o) => checkFn(o.text));
  const failed = results.find((r) => r.status === "fail");
  if (failed) return failed;
  if (results.every((r) => r.status === "skip")) return { status: "skip" };
  return { status: "pass" };
}

// Rhyme applies to the option marked kind="rhyme", or to at least one option
// if no option carries that tag.
function aggregateRhymeForNextWord(
  options: NextWordOption[],
  expect: EvalExpect,
  ctx: CheckContext,
): CheckResult {
  if (!expect.rhymeWith) return { status: "skip" };
  const tagged = options.filter((o) => o.kind === "rhyme");
  const candidates = tagged.length > 0 ? tagged : options;
  const anyPass = candidates.some(
    (o) => checkRhyme(o.text, expect, ctx).status === "pass",
  );
  return anyPass
    ? { status: "pass" }
    : { status: "fail", detail: "no option satisfies the rhyme" };
}

function scoreText(
  text: string,
  fixture: EvalFixture,
  ctx: CheckContext,
): Record<CheckName, CheckResult> {
  return {
    format: checkFormat(text, ctx, fixture.expect),
    syllables: checkSyllables(text, fixture.expect, ctx),
    rhyme: checkRhyme(text, fixture.expect, ctx),
    noCopy: checkNoCopy(text, fixture.lyrics, ctx),
    language: checkLanguage(text, fixture.lang),
    cliche: checkCliche(text, fixture.expect.rhymeWith),
  };
}

function scoreUnrankedCandidates(
  texts: string[] | undefined,
  pickedIndex: number | undefined,
  fixture: EvalFixture,
  ctx: CheckContext,
): { candidates: ScoredCandidate[]; pickedIndex: number } | undefined {
  if (!texts || texts.length === 0) return undefined;
  const pick = pickedIndex ?? 0;
  return {
    pickedIndex: pick,
    candidates: texts.map((raw, index) => {
      const text =
        fixture.mode === "next_word"
          ? normalizeNextWord(raw, ctx.linePrefix)
          : sanitizeLyricsOutput(raw, fixture.mode);
      return {
        text,
        index,
        isPick: index === pick,
        isFirst: index === 0,
        checks: scoreText(text, fixture, ctx),
      };
    }),
  };
}

// Reads the reasoning-token count the "empty output ran out on reasoning"
// detection needs. outputTokenDetails.reasoningTokens is the standard AI SDK
// shape; usage.reasoningTokens is a fallback for providers/mocks that report
// it flat instead.
function reasoningTokensFrom(usage: unknown): number | undefined {
  const u = usage as
    | {
        outputTokenDetails?: { reasoningTokens?: number };
        reasoningTokens?: number;
      }
    | undefined;
  if (typeof u?.outputTokenDetails?.reasoningTokens === "number") {
    return u.outputTokenDetails.reasoningTokens;
  }
  if (typeof u?.reasoningTokens === "number") return u.reasoningTokens;
  return undefined;
}

// True when a trial's error is attributable to the model running out of
// output tokens (often while "thinking") rather than a genuine failure —
// used by the report to split the error count by kind.
export function isLengthOrReasoningError(trial: TrialOutcome): boolean {
  if (!trial.error) return false;
  return trial.finishReason === "length" || (trial.reasoningTokens ?? 0) > 0;
}

function errorTrial(
  message: string,
  extra: Partial<TrialOutcome> = {},
): TrialOutcome {
  const skip: CheckResult = { status: "skip" };
  return {
    rawOutput: "",
    ttftMs: null,
    totalMs: 0,
    ...extra,
    error: message,
    checks: {
      format: skip,
      syllables: skip,
      rhyme: skip,
      noCopy: skip,
      language: skip,
      cliche: skip,
    },
  };
}

// Finds which raw (generator-order) candidate became the ranked top, by
// replaying the same sanitize/trim steps rankLineCandidates applies before
// scoring (S3, R5 review) — dedupe and the copy guard never change the
// text itself, so they don't need replaying here. Ties (two raw candidates
// that sanitize to the same text) resolve to the earliest index, matching
// rankLineCandidates' own stable sort. Falls back to 0 if nothing matches
// (shouldn't happen since `top` always comes from one of `rawTexts`).
function findPickedRawIndex(
  rawTexts: string[],
  top: string,
  input: LyricsSuggestionInput,
  textAfterCursor: string,
): number {
  for (let i = 0; i < rawTexts.length; i++) {
    let text = sanitizeSuggestion(rawTexts[i], {
      mode: input.mode,
      textBeforeCursor: input.textBeforeCursor,
    });
    if (input.mode === "completion" && textAfterCursor) {
      text = trimRepeatedTail(text, textAfterCursor);
    }
    if (text === top) return i;
  }
  return 0;
}

// R5 ("new") path for next_line/alternative (M4, R5 review: completion
// stays on the legacy streaming path — see runTrial below): one structured
// generateLyricsLineCandidates call, sanitized/validated/ranked locally the
// same way the app does (lyrics-ai.ts's rankLineCandidates). `checks` scores
// the TOP-RANKED candidate only (consistent with the eval's pre-R5 behavior
// of scoring the one thing a writer would actually see/accept) —
// `candidates`/`pickedIndex` still record every raw candidate the model
// returned, each scored independently, via the same ScoredCandidate shape
// the decisions picker-accuracy report already uses, so a --candidates run
// against a decisions model is reported the same way a legacy run is.
async function runLineCandidatesTrial(
  cfg: AIConfig,
  fixture: EvalFixture,
  promptInput: Omit<LyricsSuggestionInput, "mode">,
  ctx: CheckContext,
): Promise<TrialOutcome> {
  const input: LyricsSuggestionInput = { ...promptInput, mode: fixture.mode };
  const { system, prompt } = buildLyricsCandidatesPrompt(input);
  // M2 (R5 review): the decisions path's generator must never see the
  // structured prompt's "return JSON in the candidates array..."
  // instruction — mirrors LyricsAiOverlay.tsx exactly.
  const singleLine = buildLyricsSuggestionPrompt(input);
  let metrics: LyricsCallMetrics | undefined;
  const result = await generateLyricsLineCandidates(
    cfg,
    system,
    prompt,
    undefined,
    (m) => {
      metrics = m;
    },
    { singleLine },
  );
  const reasoningTokens = reasoningTokensFrom(metrics?.usage);
  const rawTexts = result.candidates.map((c) => c.text);

  const target = computeCandidateTarget(input);
  const allow = chorusMirrorLine(
    fixture.lyrics,
    fixture.cursor,
    fixture.mode === "next_line",
  );
  const textAfterCursor = promptInput.currentLine.slice(
    promptInput.textBeforeCursor.length,
  );
  const ranked = rankLineCandidates(rawTexts, {
    mode: fixture.mode,
    textBeforeCursor: ctx.linePrefix,
    // Mirrors the app's LyricsAiOverlay exactly, so a --candidates eval run
    // and the real app score completion candidates the same way (#125/R5
    // review blockers 1-2).
    textAfterCursor,
    lyrics: fixture.lyrics,
    allow,
    target,
  });
  const top = ranked.candidates[0]?.text ?? "";

  if (!top) {
    return errorTrial("no candidates survived local validation", {
      ttftMs: metrics?.ttftMs ?? null,
      totalMs: metrics?.totalMs ?? 0,
      usage: metrics?.usage,
      finishReason: metrics?.finishReason,
      reasoningTokens,
      rawOutput: JSON.stringify(rawTexts),
    });
  }

  // S3 (R5 review): the ranked top's actual raw index, not a hard-coded 0 —
  // report.ts labels this section by whether the run is --line-candidates
  // (picked by the local ranker) or a plain decisions run (picked by the
  // decisions model).
  const pickedIndex = findPickedRawIndex(rawTexts, top, input, textAfterCursor);
  const scored = scoreUnrankedCandidates(rawTexts, pickedIndex, fixture, ctx);
  // S3 (R5 review): the commentary/format diagnostics #130 added for the
  // legacy path otherwise show 0/0 (n/a) here — score the generator's own
  // first (unranked) candidate, the closest analog to the legacy path's
  // one raw stream output. Diagnostic only, same as the legacy path: never
  // affects `checks`/the pass rate.
  const firstRaw = rawTexts[0];
  const formatRaw =
    firstRaw !== undefined
      ? checkFormat(firstRaw, ctx, fixture.expect)
      : undefined;
  const noCopyRaw =
    firstRaw !== undefined
      ? checkNoCopy(
          sanitizeLyricsOutput(firstRaw, fixture.mode),
          fixture.lyrics,
          ctx,
          allow,
        )
      : undefined;
  return {
    rawOutput: JSON.stringify(rawTexts),
    ttftMs: metrics?.ttftMs ?? null,
    totalMs: metrics?.totalMs ?? 0,
    usage: metrics?.usage,
    finishReason: metrics?.finishReason,
    reasoningTokens,
    generator: metrics?.generator,
    ranker: metrics?.ranker,
    candidates: scored?.candidates,
    pickedIndex: scored?.pickedIndex,
    formatRaw,
    noCopyRaw,
    checks: scoreText(top, fixture, ctx),
  };
}

export interface RunTrialOptions {
  // R5: completion/next_line/alternative go through the one-shot
  // generateLyricsLineCandidates call (sanitized/validated/ranked locally)
  // instead of the legacy single-line streamLyricsSuggestion path. next_word
  // is unaffected either way (unchanged by R5). Default false, so an
  // existing `npm run ai -- eval` run is unaffected unless --candidates is
  // passed — see docs/ai-eval.md for how to compare the two on one commit.
  candidates?: boolean;
}

export async function runTrial(
  cfg: AIConfig,
  fixture: EvalFixture,
  options?: RunTrialOptions,
): Promise<TrialOutcome> {
  const cursor = deriveCursorInfo(fixture);
  const promptInput = buildPromptInput(fixture, cursor);
  const ctx: CheckContext = {
    mode: fixture.mode,
    lang: fixture.lang,
    linePrefix: cursor.textBeforeCursor,
    referenceLine: cursor.referenceLine,
  };

  try {
    if (fixture.mode === "next_word") {
      const { system, prompt } = buildNextWordOptionsPrompt(promptInput);
      let metrics: LyricsCallMetrics | undefined;
      const result = await generateNextWordOptions(
        cfg,
        system,
        prompt,
        undefined,
        (m) => {
          metrics = m;
        },
      );
      const options = normalizeNextWordOptions(
        result.options,
        cursor.textBeforeCursor,
      );
      const reasoningTokens = reasoningTokensFrom(metrics?.usage);
      if (options.length === 0) {
        return errorTrial("no options returned", {
          ttftMs: metrics?.ttftMs ?? null,
          totalMs: metrics?.totalMs ?? 0,
          usage: metrics?.usage,
          finishReason: metrics?.finishReason,
          reasoningTokens,
        });
      }
      // Score the generator-order texts (pre-ranking). Only present on
      // the decisions path, where the ranker actually chose a winner.
      const scored = scoreUnrankedCandidates(
        metrics?.unrankedCandidates,
        metrics?.pickedIndex,
        fixture,
        ctx,
      );
      return {
        rawOutput: JSON.stringify(options),
        ttftMs: metrics?.ttftMs ?? null,
        totalMs: metrics?.totalMs ?? 0,
        usage: metrics?.usage,
        finishReason: metrics?.finishReason,
        reasoningTokens,
        generator: metrics?.generator,
        ranker: metrics?.ranker,
        candidates: scored?.candidates,
        pickedIndex: scored?.pickedIndex,
        checks: {
          format: aggregateOptionChecks(options, (t) =>
            checkFormat(t, ctx, fixture.expect),
          ),
          syllables: aggregateOptionChecks(options, (t) =>
            checkSyllables(t, fixture.expect, ctx),
          ),
          rhyme: aggregateRhymeForNextWord(options, fixture.expect, ctx),
          noCopy: aggregateOptionChecks(options, (t) =>
            checkNoCopy(t, fixture.lyrics, ctx),
          ),
          language: aggregateOptionChecks(options, (t) =>
            checkLanguage(t, fixture.lang),
          ),
          cliche: aggregateOptionChecks(options, (t) =>
            checkCliche(t, fixture.expect.rhymeWith),
          ),
        },
      };
    }

    // M4 (R5 review, owner decision): completion stays on the legacy
    // streaming path below even under --line-candidates, so a before/after
    // run is apples-to-apples — only next_line/alternative switch.
    if (options?.candidates && usesLineCandidates(fixture.mode)) {
      return await runLineCandidatesTrial(cfg, fixture, promptInput, ctx);
    }

    const { system, prompt } = buildLyricsSuggestionPrompt({
      ...promptInput,
      mode: fixture.mode,
    });
    let metrics: LyricsCallMetrics | undefined;
    let output = "";
    for await (const chunk of streamLyricsSuggestion(
      cfg,
      system,
      prompt,
      undefined,
      (m) => {
        metrics = m;
      },
    )) {
      output += chunk;
    }
    const finishReason = metrics?.finishReason;
    const reasoningTokens = reasoningTokensFrom(metrics?.usage);
    if (
      output.trim().length === 0 &&
      (finishReason === "length" || (reasoningTokens ?? 0) > 0)
    ) {
      const outputTokens = metrics?.usage?.outputTokens ?? 0;
      return errorTrial(
        `empty output: finishReason=${finishReason ?? "unknown"}, reasoningTokens=${reasoningTokens ?? 0}/${outputTokens}`,
        {
          ttftMs: metrics?.ttftMs ?? null,
          totalMs: metrics?.totalMs ?? 0,
          usage: metrics?.usage,
          finishReason,
          reasoningTokens,
        },
      );
    }
    const scored = scoreUnrankedCandidates(
      metrics?.unrankedCandidates,
      metrics?.pickedIndex,
      fixture,
      ctx,
    );
    // Score the guarded text (sanitizeLyricsOutput + the client-side noCopy
    // guard, same as the app — see src/lib/lyrics-sanitize.ts) so the eval
    // measures what the writer would actually see, not raw labels/quotes/
    // header artifacts, and not a copy the guard would have dropped/
    // rescued. rawOutput and the #102 omittedLeadingSpace diagnostic stay
    // on the unsanitized stream; noCopyRaw below is pre-guard.
    const sanitized = sanitizeLyricsOutput(output, fixture.mode);
    // The chorus-mirror exemption (lyrics-ai.ts's chorusMirrorLine): the one
    // line the guard must NOT treat as a copy, matching the prompt's own
    // "mirror it" instruction (F1b).
    const allow = chorusMirrorLine(
      fixture.lyrics,
      fixture.cursor,
      fixture.mode === "next_line",
    );
    const guarded = applyCopyGuard(output, fixture.mode, {
      lyrics: fixture.lyrics,
      linePrefix: ctx.linePrefix,
      allow,
    });
    return {
      rawOutput: output,
      ttftMs: metrics?.ttftMs ?? null,
      totalMs: metrics?.totalMs ?? 0,
      usage: metrics?.usage,
      finishReason,
      reasoningTokens,
      generator: metrics?.generator,
      ranker: metrics?.ranker,
      candidates: scored?.candidates,
      pickedIndex: scored?.pickedIndex,
      omittedLeadingSpace: checkOmittedLeadingSpace(output, ctx),
      formatRaw: checkFormat(output, ctx, fixture.expect),
      noCopyRaw: checkNoCopy(sanitized, fixture.lyrics, ctx, allow),
      checks: {
        format: checkFormat(guarded, ctx, fixture.expect),
        syllables: checkSyllables(guarded, fixture.expect, ctx),
        rhyme: checkRhyme(guarded, fixture.expect, ctx),
        noCopy: checkNoCopy(guarded, fixture.lyrics, ctx, allow),
        language: checkLanguage(guarded, fixture.lang),
        cliche: checkCliche(guarded, fixture.expect.rhymeWith),
      },
    };
  } catch (e) {
    const typedErr = e as
      { finishReason?: string; usage?: LanguageModelUsage } | undefined;
    const trial = errorTrial(e instanceof Error ? e.message : String(e), {
      usage: typedErr?.usage,
      finishReason: typedErr?.finishReason,
      reasoningTokens: reasoningTokensFrom(typedErr?.usage),
    });
    const raw = rawTextFromObjectError(e);
    if (raw) trial.rawOutput = raw;
    return trial;
  }
}

export async function runEval(
  cfg: AIConfig,
  fixtures: EvalFixture[],
  n: number,
  onProgress?: (info: { caseId: string; done: number; total: number }) => void,
  options?: RunTrialOptions,
): Promise<EvalRunResult> {
  await loadEnglishDict(); // so English syllable/rhyme checks are dictionary-backed

  const cases: CaseResult[] = [];
  const total = fixtures.length * n;
  let done = 0;

  for (const fixture of fixtures) {
    const trials: TrialOutcome[] = [];
    for (let i = 0; i < n; i++) {
      trials.push(await runTrial(cfg, fixture, options));
      done++;
      onProgress?.({ caseId: fixture.id, done, total });
    }
    cases.push({
      id: fixture.id,
      lang: fixture.lang,
      mode: fixture.mode,
      expect: fixture.expect,
      trials,
      notes: fixture.notes,
    });
  }

  // Only label the run as "model + generator" when ranking is actually
  // active — isLyricsModelDecisions can still be true for a legacy jev
  // config even with RANKING_ENABLED off, and that must not show up here.
  const ranking = isRankingActive(cfg);
  return {
    meta: {
      model: cfg.model,
      provider: cfg.provider,
      n,
      generatedAt: new Date().toISOString(),
      fixtureCount: fixtures.length,
      generatorModel: ranking
        ? cfg.lyricsGeneratorModel || cfg.model
        : undefined,
      promptVersion: PROMPT_VERSION,
      candidatesMode: options?.candidates ?? false,
    },
    cases,
  };
}
