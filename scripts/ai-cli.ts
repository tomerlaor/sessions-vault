// Dev CLI for exercising the AI agents outside the app, using the same code
// paths as the UI (src/lib/ai.ts, src/lib/lyrics-ai.ts).
//
//   npm run ai -- help
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  chatWithTabAgent,
  generateNextWordOptions,
  generatePopupSuggestions,
  generateTabStructure,
  isLyricsModelDecisions,
  streamLyricsSuggestion,
  testAIConnection,
} from "../src/lib/ai";
import { isRankingOnlyModel } from "../src/lib/openrouter-decisions";
import {
  RANKING_ENABLED,
  DEFAULT_OPENROUTER_MODEL_ID,
} from "../src/lib/ai-settings";
import {
  buildLyricsPopupPrompt,
  buildLyricsSuggestionPrompt,
  buildNextWordOptionsPrompt,
  normalizeNextWordOptions,
} from "../src/lib/lyrics-ai";
import type {
  AIConfig,
  AIProvider,
  Instrument,
  LyricSuggestionMode,
  LyricsDecisionsMode,
  LyricsReasoningSetting,
} from "../src/types";
import { loadFixtures, summarizeFixtures } from "./lyrics-eval/fixtures";
import { buildMarkdownReport } from "./lyrics-eval/report";
import { buildRubricCsv } from "./lyrics-eval/rubric";
import { runEval } from "./lyrics-eval/runner";

const KEY_ENV: Record<string, string> = {
  openrouter: "OPENROUTER_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
};

const HELP = `DAW File Manager — AI agent CLI

Usage: npm run ai -- <command> [options]

Commands
  ping                     Check the provider/model/key work
  tab                      Tab Agent: generate a tab structure (JSON)
  tab-chat <message>       Tab Agent: free-form chat reply
  lyrics                   Lyrics helper: stream an inline suggestion
  lyrics-popup             Lyrics helper: structured popup suggestions
  eval                     Run the lyrics-eval fixture suite against a live model
                           --model <id> [--provider p] [--n 3] [--rubric]

Connection (all commands)
  --provider <p>           openrouter (default) | openai | anthropic | ollama | lmstudio
  --model <id>             e.g. typesafe/jev-router   (or env AI_MODEL)
  --base-url <url>         for ollama / lmstudio
  API key is read from OPENROUTER_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY.
  (Keys are taken from the environment only, so they don't end up in shell history.)

Reasoning (OpenRouter, lyrics calls only — stream, next_word, popup,
decisions generators, style summary; never the Tab Agent or ping)
  --reasoning <r>          off (default) | default | minimal | low | medium | high
                           "off" sends reasoning:{effort:"none"} (when the model's
                           catalog entry supports it — never sent to a mandatory-
                           reasoning model). "default" sends nothing, leaving the
                           provider's own default reasoning behavior in place. The
                           named efforts are for experiments and are sent only when
                           the catalog lists them as supported.

Decisions models (OpenRouter only — e.g. typesafe/jev-1.14, see docs/ai-eval.md)
  A decisions model answers typed questions instead of writing text, so every
  command below generates candidates with a separate chat model and has the
  decisions model rank them ("generate, then decide"). This path is gated by
  RANKING_ENABLED in src/lib/ai-settings.ts (off by default, #143) — flip it
  to true locally to exercise --decisions with this CLI.
  --generator <id>         chat model that generates candidates (default ${DEFAULT_OPENROUTER_MODEL_ID})
  --candidates <k>         candidates generated per suggestion, 2-3 (default 3)
  --decisions <m>          auto (default) | on | off — force --model's classification

tab options
  --section <name>         default "Verse"
  --chords "<chords>"      default "Am F C G"
  --bars <n>               default 4
  --time <sig>             default 4/4
  --instruments <list>     comma list of guitar,bass,drums (default guitar)
  --style <text>           optional style note

lyrics / lyrics-popup options
  --lyrics <text>          lyrics so far ("\\n" for line breaks)
  --line <text>            the line being written (default: last line of --lyrics;
                           also what next_word/completion continue from)
  --mode <m>               completion | next_word (3+ options, one a rhyme) | alternative | next_line
  --context <text>         what the song is about: meaning, mood (the "Song context" field)
  --title / --bpm / --key / --time   song metadata

eval options
  --n <count>              trials per fixture, default 3
  --rubric                 also write a blind CSV for human scoring
  --line-candidates        R5: completion/next_line/alternative use the new
                           one-shot multi-candidate path (generateLyricsLineCandidates,
                           then sanitize/validate/rank locally) instead of the
                           legacy single-line stream. Scores the TOP-RANKED
                           candidate (same thing the app would show first).
                           Same effect as env LYRICS_EVAL_LINE_CANDIDATES=1.
                           next_word is unaffected either way. Omit to run the
                           legacy path — run the suite once with and once
                           without this flag to compare before/after.
  Runs every fixture in tests/fixtures/lyrics-eval/ through the production
  prompt builders and model calls. Writes eval-results/<date>-<model>.json
  and .md (gitignored — never commit results, only fixtures/code).

Examples
  OPENROUTER_API_KEY=sk-or-... npm run ai -- ping --model typesafe/jev-router
  npm run ai -- tab --section Chorus --chords "C G Am F" --instruments guitar,bass --model <id>
  npm run ai -- lyrics --lyrics "I walk alone\\nthrough the empty street" --mode next_line --model <id>
  npm run ai -- eval --model anthropic/claude-haiku-5.5 --n 3 --rubric
  OPENROUTER_API_KEY=sk-or-... npm run ai -- eval --model typesafe/jev-1.14 --generator anthropic/claude-haiku-5.5 --n 3 --rubric
  npm run ai -- eval --model anthropic/claude-haiku-5.5 --n 3 --rubric --reasoning default
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    provider: { type: "string", default: "openrouter" },
    model: { type: "string" },
    "base-url": { type: "string" },
    section: { type: "string", default: "Verse" },
    chords: { type: "string", default: "Am F C G" },
    bars: { type: "string", default: "4" },
    time: { type: "string", default: "4/4" },
    instruments: { type: "string", default: "guitar" },
    style: { type: "string", default: "" },
    lyrics: { type: "string", default: "" },
    line: { type: "string" },
    mode: { type: "string", default: "completion" },
    context: { type: "string" },
    title: { type: "string", default: "Untitled" },
    bpm: { type: "string" },
    key: { type: "string" },
    n: { type: "string", default: "3" },
    rubric: { type: "boolean", default: false },
    "line-candidates": { type: "boolean", default: false },
    generator: { type: "string", default: DEFAULT_OPENROUTER_MODEL_ID },
    candidates: { type: "string", default: "3" },
    decisions: { type: "string", default: "auto" },
    reasoning: { type: "string", default: "off" },
    help: { type: "boolean", short: "h" },
  },
});

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// --reasoning on the CLI uses "default" (readable on a command line) for
// what AIConfig.lyricsReasoning calls "provider-default"; everything else
// maps straight through.
const REASONING_FLAG_VALUES = [
  "off",
  "default",
  "minimal",
  "low",
  "medium",
  "high",
] as const;

export function resolveLyricsReasoning(flag: string): LyricsReasoningSetting {
  if (!(REASONING_FLAG_VALUES as readonly string[]).includes(flag)) {
    fail(`--reasoning must be one of: ${REASONING_FLAG_VALUES.join(", ")}`);
  }
  return flag === "default"
    ? "provider-default"
    : (flag as LyricsReasoningSetting);
}

export const DECISIONS_ON_NOOP_WARNING =
  "--decisions on has no effect while RANKING_ENABLED is false in src/lib/ai-settings.ts; flip that flag to exercise the ranking path.";

export function parseCandidatesOption(raw: string): number {
  const candidates = Number(raw);
  if (!Number.isInteger(candidates) || candidates < 2 || candidates > 3) {
    throw new Error("--candidates must be an integer between 2 and 3");
  }
  return candidates;
}

export type CliConfigOptions = {
  provider?: string;
  model?: string;
  "base-url"?: string;
  generator?: string;
  candidates?: string;
  decisions?: string;
  reasoning?: string;
};

export function buildConfigFrom(opts: CliConfigOptions): AIConfig {
  const provider = (opts.provider ?? "openrouter") as AIProvider;
  const local = provider === "ollama" || provider === "lmstudio";
  const keyVar = KEY_ENV[provider];
  const apiKey = keyVar ? (process.env[keyVar] ?? "") : "";
  if (!local && !apiKey) fail(`set ${keyVar} in your environment`);
  const decisions = opts.decisions ?? "auto";
  if (!["auto", "on", "off"].includes(decisions)) {
    fail('--decisions must be "auto", "on", or "off"');
  }
  let candidates: number;
  try {
    candidates = parseCandidatesOption(opts.candidates ?? "3");
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  const model = opts.model ?? process.env.AI_MODEL ?? "";
  // #143: the actual ranking call sites in src/lib/ai.ts gate on
  // lyricsRankingEnabled/lyricsRankingModel (plus RANKING_ENABLED) rather
  // than lyricsDecisionsMode — mirror --decisions into those fields so this
  // CLI's existing flags keep driving the pipeline once that flag is on.
  const looksLikeRanking =
    decisions === "on" || (decisions !== "off" && isRankingOnlyModel(model));
  if (decisions === "on" && !RANKING_ENABLED) {
    console.warn(DECISIONS_ON_NOOP_WARNING);
  }
  return {
    provider,
    apiKey,
    baseUrl: opts["base-url"] ?? "",
    model,
    lyricsGeneratorModel: opts.generator ?? DEFAULT_OPENROUTER_MODEL_ID,
    lyricsCandidateCount: candidates,
    lyricsDecisionsMode: decisions as LyricsDecisionsMode,
    lyricsReasoning: resolveLyricsReasoning(opts.reasoning ?? "off"),
    lyricsRankingEnabled: looksLikeRanking,
    lyricsRankingModel: looksLikeRanking ? model : undefined,
  };
}

export function buildConfig(): AIConfig {
  return buildConfigFrom(values);
}

function slugify(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]+/g, "-");
}

function lyricsInput() {
  const lyrics = values.lyrics.replace(/\\n/g, "\n");
  const lines = lyrics.split("\n");
  const currentLine = values.line ?? lines[lines.length - 1] ?? "";
  return {
    lyrics,
    currentLine,
    textBeforeCursor: currentLine,
    selectionStart: lyrics.length,
    selectionEnd: lyrics.length,
    title: values.title,
    bpm: values.bpm ? Number(values.bpm) : null,
    key: values.key ?? null,
    timeSignature: values.time,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    songContext: values.context ?? null,
  };
}

async function timed<T>(label: string, run: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await run();
  } finally {
    console.error(`\n[${label}] ${Date.now() - t0}ms`);
  }
}

async function main() {
  const [command, ...rest] = positionals;
  if (!command || command === "help" || values.help) {
    console.log(HELP);
    return;
  }
  const cfg = buildConfig();
  console.error(`provider=${cfg.provider} model=${cfg.model || "(default)"}`);

  switch (command) {
    case "ping": {
      await timed("ping", () => testAIConnection(cfg));
      console.log("ok");
      break;
    }
    case "tab": {
      const instruments = values.instruments
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as Instrument[];
      const result = await timed("tab", () =>
        generateTabStructure(cfg, {
          sectionName: values.section,
          instruments,
          chords: values.chords,
          bars: Number(values.bars),
          timeSignature: values.time,
          styleNote: values.style,
        }),
      );
      for (const p of result.parts) {
        console.log(`\n--- ${p.name} (${p.instrument}) ---\n${p.content}`);
      }
      break;
    }
    case "tab-chat": {
      const message = rest.join(" ");
      if (!message) fail('usage: tab-chat "<message>"');
      const system =
        "You are a music tab structure assistant embedded in a DAW project manager. " +
        "If the user asks a question rather than requesting generation, answer concisely.";
      const reply = await timed("tab-chat", () =>
        chatWithTabAgent(cfg, system, [{ role: "user", content: message }]),
      );
      console.log(reply);
      break;
    }
    case "lyrics": {
      const mode = values.mode as LyricSuggestionMode;
      if (mode === "next_word") {
        // Several options, one rhyming — same flow and cleanup as the app.
        const input = lyricsInput();
        const { system, prompt } = buildNextWordOptionsPrompt(input);
        const result = await timed("lyrics next_word", () =>
          generateNextWordOptions(cfg, system, prompt),
        );
        const options = normalizeNextWordOptions(
          result.options,
          input.textBeforeCursor,
        );
        if (options.length < 3) {
          console.error(`warning: only ${options.length} option(s) returned`);
        }
        for (const o of options) {
          const tag = o.kind === "rhyme" ? "[rhyme]" : "       ";
          console.log(
            `${tag} ${JSON.stringify(o.text)}  →  ${input.textBeforeCursor}${o.text}`,
          );
        }
        break;
      }
      const { system, prompt } = buildLyricsSuggestionPrompt({
        ...lyricsInput(),
        mode,
      });
      await timed("lyrics", async () => {
        let received = 0;
        for await (const chunk of streamLyricsSuggestion(cfg, system, prompt)) {
          received += chunk.length;
          process.stdout.write(chunk);
        }
        process.stdout.write("\n");
        // streamText reports API errors to the console instead of throwing.
        if (received === 0)
          fail("the model returned no text (see error above)");
      });
      break;
    }
    case "lyrics-popup": {
      const enabledModes: LyricSuggestionMode[] = [
        "completion",
        "alternative",
        "next_line",
      ];
      const { system, prompt } = buildLyricsPopupPrompt({
        ...lyricsInput(),
        enabledModes,
      });
      const result = await timed("lyrics-popup", () =>
        generatePopupSuggestions(cfg, system, prompt, enabledModes),
      );
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case "eval": {
      if (!cfg.model) fail("eval requires --model <id>");
      const n = Number(values.n);
      if (!Number.isInteger(n) || n < 1) fail("--n must be a positive integer");
      // R5: --line-candidates (or LYRICS_EVAL_LINE_CANDIDATES=1) switches
      // completion/next_line/alternative to the new one-shot multi-candidate
      // path (sanitized/validated/ranked locally) instead of the legacy
      // single-line stream, so the same fixture suite can be run before and
      // after on one commit — see docs/ai-eval.md.
      const useLineCandidates =
        values["line-candidates"] ||
        process.env.LYRICS_EVAL_LINE_CANDIDATES === "1";

      const decisions = await isLyricsModelDecisions(cfg);
      const fixtures = loadFixtures();
      const summary = summarizeFixtures(fixtures);
      console.error(
        `fixtures=${summary.total} (en=${summary.byLang.en} he=${summary.byLang.he}) model=${cfg.model}${decisions ? ` (decisions, generator=${cfg.lyricsGeneratorModel})` : ""} n=${n}${useLineCandidates ? " (line-candidates)" : ""}`,
      );

      const run = await timed("eval", () =>
        runEval(
          cfg,
          fixtures,
          n,
          ({ caseId, done, total }) => {
            console.error(`[eval] ${done}/${total} ${caseId}`);
          },
          { candidates: useLineCandidates },
        ),
      );

      mkdirSync("eval-results", { recursive: true });
      const date = new Date().toISOString().slice(0, 10);
      // The ranker is always first in the slug so results for the same
      // decisions model sort together regardless of which generator ran.
      // --line-candidates gets its own suffix so a before/after pair never
      // overwrites each other's files.
      const slug =
        (decisions && cfg.lyricsGeneratorModel
          ? `${slugify(cfg.model)}+${slugify(cfg.lyricsGeneratorModel)}`
          : slugify(cfg.model)) + (useLineCandidates ? "-line-candidates" : "");
      const base = join("eval-results", `${date}-${slug}`);

      writeFileSync(`${base}.json`, JSON.stringify(run, null, 2));
      writeFileSync(`${base}.md`, buildMarkdownReport(run));
      console.log(`wrote ${base}.json`);
      console.log(`wrote ${base}.md`);

      if (values.rubric) {
        writeFileSync(`${base}-rubric.csv`, buildRubricCsv(run));
        console.log(`wrote ${base}-rubric.csv`);
      }
      break;
    }
    default:
      fail(`unknown command "${command}" — run: npm run ai -- help`);
  }
}

main().catch((e) => {
  console.error(`\nfailed: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
