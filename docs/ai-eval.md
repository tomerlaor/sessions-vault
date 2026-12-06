# AI agent CLI & lyrics eval harness

`npm run ai -- <command>` drives the same code paths as the in-app AI
assistant (`src/lib/ai.ts`, `src/lib/lyrics-ai.ts`) from the terminal, outside
the Tauri app. Run `npm run ai -- help` for the full command/option list.
Commands: `ping`, `tab`, `tab-chat`, `lyrics`, `lyrics-popup`, `eval`.

`eval` runs every fixture in `tests/fixtures/lyrics-eval/` through the
production prompt builders and model calls, `n` times each, and writes
`eval-results/<date>-<model>.json` and `.md` (gitignored — never commit
results, only fixtures/code). Pass `--rubric` to also write a blind CSV for
human scoring.

## Reasoning (OpenRouter)

Some OpenRouter models (e.g. Anthropic's Claude Haiku 5.5) use adaptive
reasoning by default. The lyrics calls' token caps are small (80 tokens for
the inline stream, 120 for next_word, 300 for popup, 60 for the style
summary), and a reasoning model can spend the _entire_ cap thinking and
return no text — the stream ends empty, next_word's `generateObject` (and
its `generateText` fallback) both come back empty, and the call errors out
or silently fails. A diagnosis run confirmed reasoning can consume the
entire token cap and return no text.

By default this app now sends `reasoning:{effort:"none"}` on every lyrics
call (stream, next_word, popup, the decisions generators, and the style
summary) for any OpenRouter model whose catalog entry supports it —
`AIConfig.lyricsReasoning` defaults to `"off"` when unset. This is **not**
applied to the Tab Agent, tab structure generation, or `testAIConnection`,
which keep the provider's own default reasoning behavior. There's no
Settings UI for this yet; `"off"` is simply the default.

A model's catalog entry decides whether `effort:"none"` is safe to send:
`mandatory:true` models (OpenRouter docs: "do not send `effort: "none"` —
the model rejects it") get nothing, and reasoning is skipped (silently) for
any model with no reasoning metadata at all. The catalog fetch never blocks
a request — a small built-in seed covers `anthropic/claude-*-5.5` for the
window before the catalog resolves, and the fetch warms in the background.
A caller-supplied `reasoning` field (if one is ever threaded in) is never
overwritten.

Use `--reasoning` on the CLI to override this for experiments:

```
--reasoning off       turn reasoning off (the default) — reasoning:{effort:"none"}
--reasoning default   send nothing — the provider's own default reasoning behavior
--reasoning minimal|low|medium|high
                      send reasoning:{effort:<level>}, only when the model's
                      catalog entry lists that effort as supported
```

```bash
# Reproduce the empty/length errors Haiku 5.5 produces with reasoning on:
npm run ai -- eval --model anthropic/claude-haiku-5.5 --n 3 --rubric --reasoning default

# The fixed, default behavior:
npm run ai -- eval --model anthropic/claude-haiku-5.5 --n 3 --rubric
```

## R5: comparing the legacy single-line path against multi-candidate

`next_line`/`alternative` can run two ways:

- **Legacy (default):** one streamed single line (`streamLyricsSuggestion`).
- **`--line-candidates`** (or env `LYRICS_EVAL_LINE_CANDIDATES=1`): one
  structured `generateLyricsLineCandidates` call asking for several (usually 3) meaningfully different candidates, then sanitized/validated/ranked
  locally the same way the app does (`src/lib/lyrics-ai.ts`'s
  `rankLineCandidates`). `next_word` is unchanged either way — it already
  returned several options before R5.

`completion` always uses the legacy stream, with or without
`--line-candidates` (owner decision, post-review: the structured call made
completion ~2.5x slower for no measurable pass-rate gain — see
`src/lib/lyrics-ai.ts`'s `usesLineCandidates`). So a `--line-candidates` run
is: completion unchanged (1 stream call), next_line/alternative switched to
the structured call.

Both paths score **the top-ranked candidate** — the one thing a writer would
actually see first (ghost text) or get back (legacy stream) — so format/
syllable/rhyme/noCopy/language/cliché pass rates are directly comparable
between a legacy run and a `--line-candidates` run of the same fixtures. The
JSON report's `candidates`/`pickedIndex` fields additionally record every
raw candidate the model returned under `--line-candidates`, each scored
independently (same shape the decisions picker-accuracy section already
uses), in case you want to look at candidate diversity rather than just the
winner.

```bash
# Before (legacy single-line stream):
npm run ai -- eval --model anthropic/claude-haiku-5.5 --reasoning off --n 3

# After (R5 multi-candidate):
npm run ai -- eval --model anthropic/claude-haiku-5.5 --reasoning off --n 3 --line-candidates
```

The two runs write separate files (`--line-candidates` adds a
`-line-candidates` suffix to the result filename) so neither overwrites the
other; diff the two `.md` reports' per-check pass rates to see the before/
after delta.

## Decisions models

Some OpenRouter models (e.g. `typesafe/jev-1.14`, `typesafe/jev-router`,
`~typesafe/jev-latest`) are **decisions models**: instead of writing text,
they answer typed yes/no, multiple-choice, or ordered-score questions about
some input, via `POST /api/alpha/decisions` rather than
`/chat/completions`. They can't generate a lyric suggestion on their own.

Every command above still works with one configured as the model — the app
and the CLI both run a "generate, then decide" pipeline instead of a plain
chat call:

1. A **generator** model (a normal chat model, default
   `anthropic/claude-haiku-4.5`) writes several candidate suggestions using
   the exact same prompts as the regular path.
2. The decisions model ranks them with a single `choice` question and the
   best candidate is returned.

If the ranking call fails for any reason other than a cancellation, the
pipeline falls back to the generator's own (unranked) top candidate rather
than failing the whole request.

CLI flags (all optional):

```
--generator <id>   chat model that writes the candidates (default anthropic/claude-haiku-4.5)
--candidates <k>    candidates generated per suggestion, 2-8 (default 4)
--decisions <m>     auto (default) | on | off — force how --model is classified
```

```bash
OPENROUTER_API_KEY=sk-or-... npm run ai -- eval --model typesafe/jev-1.14 \
  --generator anthropic/claude-haiku-4.5 --n 3 --rubric
```

The JSON/MD reports record generator and ranker timing, tokens, and cost
(the ranker's `usage.cost`, in USD) alongside the usual pass-rate stats, and
the results filename includes both models (`<ranker>+<generator>`).

On a decisions-model run the JSON also stores every pre-ranking candidate
for each trial, with the same automatic checks applied to each one. The
markdown report adds a **Picker accuracy** section that compares the
ranker's pick to the generator's first candidate, to a uniformly random
candidate, and to an oracle that always chooses a passing candidate when
one exists. "Picker accuracy" is the share of trials where the pick was a
best-scoring candidate (fewest failed checks; ties count). This is the
direct measure of whether the ranker adds value over just taking the
generator's first suggestion.

In the app, the same pipeline is configured in **Settings → AI Assistant**:
pick a decisions model as the Lyrics AI model (the picker tags decisions
models in its dropdown) to reveal the generator model and candidate-count
fields. "Decisions model detection" (`auto`/`on`/`off`) overrides automatic
detection when a model isn't in OpenRouter's known decisions list or catalog.
