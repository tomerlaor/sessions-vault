import { describe, it, expect, beforeAll } from "vitest";
import {
  applyRankedCandidates,
  buildLyricsSuggestionPrompt,
  buildLyricsCandidatesPrompt,
  buildLyricsPopupPrompt,
  candidateAnnouncement,
  candidateIndicatorLabel,
  caretAnchorAction,
  computeCandidateTarget,
  computeLineFitHint,
  consumeGhostPrefix,
  currentCandidateHint,
  cycleCandidateIndex,
  cycleCandidateSet,
  cycleShortcutLabel,
  determineSuggestionMode,
  EMPTY_CANDIDATE_SET,
  formatFitHint,
  ghostBackdropParts,
  isAtLineEnd,
  isIdenticalRhymeWord,
  isModifierOnlyKey,
  keydownAction,
  type LineFitHint,
  lyricsCycleDirection,
  normalizeNextWord,
  buildNextWordOptionsPrompt,
  normalizeNextWordOptions,
  type RankLineCandidatesResult,
  rankLineCandidates,
  rhymeAccepted,
  sanitizePopupSuggestions,
  sanitizeSuggestion,
  singleCandidateSet,
  usesLineCandidates,
  verifyNextWordRhymes,
} from "../src/lib/lyrics-ai";
import { loadEnglishDict } from "../src/lib/prosody";
import { loadFixtures } from "../scripts/lyrics-eval/fixtures";
import type { EvalFixture } from "../scripts/lyrics-eval/types";

beforeAll(async () => {
  await loadEnglishDict();
});

const fixtures = loadFixtures();
function fixture(id: string): EvalFixture {
  const f = fixtures.find((x) => x.id === id);
  if (!f) throw new Error(`missing fixture ${id}`);
  return f;
}

describe("buildLyricsSuggestionPrompt", () => {
  const base = {
    lyrics: "verse one\n",
    currentLine: "verse one",
    textBeforeCursor: "verse one",
    selectionStart: 9,
    selectionEnd: 9,
    title: "My Song",
    bpm: 120,
    key: "C Major",
    timeSignature: "4/4",
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    mode: "completion" as const,
  };

  it("includes song metadata in system prompt", () => {
    const { system } = buildLyricsSuggestionPrompt(base);
    expect(system).toContain("My Song");
    expect(system).toContain("120");
    expect(system).toContain("C Major");
    expect(system).toContain("4/4");
  });

  it("includes style context when profiles are set", () => {
    const { system } = buildLyricsSuggestionPrompt({
      ...base,
      globalProfile: "ABAB rhyme, dark imagery",
      projectProfile: "introspective",
    });
    expect(system).toContain("ABAB rhyme, dark imagery");
    expect(system).toContain("introspective");
  });

  it("omits style context block when both profiles are null", () => {
    const { system } = buildLyricsSuggestionPrompt(base);
    expect(system).not.toContain("style context");
  });

  it("includes recent accepted examples", () => {
    const { system } = buildLyricsSuggestionPrompt({
      ...base,
      recentAccepted: ["burning like the sun", "cold as winter rain"],
    });
    expect(system).toContain("burning like the sun");
    expect(system).toContain("cold as winter rain");
  });

  it("puts full lyrics and the typed text in the user prompt", () => {
    const { prompt } = buildLyricsSuggestionPrompt(base);
    expect(prompt).toContain("verse one");
    expect(prompt).toContain("Writer typed");
  });

  it("asks next_line mode for a new line given the entire lyrics", () => {
    const lyrics = "verse one\nverse two\n";
    const { system, prompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics,
      currentLine: "verse two",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      mode: "next_line",
    });
    expect(system).toContain("write the next line");
    expect(system).not.toContain("Complete what the writer has started");
    expect(prompt).toContain("Entire lyrics");
    expect(prompt).toContain("verse one\nverse two");
    expect(prompt).toContain("Write the next line");
  });
});

describe("buildLyricsPopupPrompt", () => {
  it("lists all enabled modes in system prompt", () => {
    const { system } = buildLyricsPopupPrompt({
      lyrics: "",
      currentLine: "",
      selectionStart: 0,
      selectionEnd: 0,
      title: "Song",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      enabledModes: ["completion", "next_line"],
    });
    expect(system).toContain("completion");
    expect(system).toContain("next_line");
    expect(system).not.toContain("alternative");
  });
});

// M4 (R5 review, owner decision): the single source of truth for "which
// modes use the structured multi-candidate call" — used by both
// LyricsAiOverlay.tsx and scripts/lyrics-eval/runner.ts so they can never
// disagree about where completion goes.
describe("usesLineCandidates", () => {
  it("is true only for next_line and alternative", () => {
    expect(usesLineCandidates("next_line")).toBe(true);
    expect(usesLineCandidates("alternative")).toBe(true);
  });

  it("is false for completion and next_word", () => {
    expect(usesLineCandidates("completion")).toBe(false);
    expect(usesLineCandidates("next_word")).toBe(false);
  });
});

describe("determineSuggestionMode", () => {
  it("returns alternative when text is selected and mode is enabled", () => {
    expect(
      determineSuggestionMode("hello world", 0, 5, [
        "completion",
        "alternative",
        "next_line",
      ]),
    ).toBe("alternative");
  });

  it("returns completion when cursor is mid-line", () => {
    expect(
      determineSuggestionMode("hello wor", 9, 9, ["completion", "next_line"]),
    ).toBe("completion");
  });

  it("returns next_line when cursor is at end of a complete line", () => {
    // 'hello world\n' — cursor at index 11 (end of "hello world", before \n)
    expect(
      determineSuggestionMode("hello world\n", 11, 11, [
        "completion",
        "next_line",
      ]),
    ).toBe("next_line");
  });

  it("returns null when enabledModes is empty", () => {
    expect(determineSuggestionMode("hello", 5, 5, [])).toBeNull();
  });

  it("falls back to completion when alternative is disabled but text is selected", () => {
    expect(determineSuggestionMode("hello world", 0, 5, ["completion"])).toBe(
      "completion",
    );
  });

  it("returns first enabled mode as last resort", () => {
    expect(determineSuggestionMode("", 0, 0, ["next_line"])).toBe("next_line");
  });
});

describe("next_word mode", () => {
  it("is chosen right after a finished word when completion is also on", () => {
    expect(
      determineSuggestionMode("hello ", 6, 6, ["completion", "next_word"]),
    ).toBe("next_word");
  });

  it("falls back to completion mid-word when both are on", () => {
    expect(
      determineSuggestionMode("hello wor", 9, 9, ["completion", "next_word"]),
    ).toBe("completion");
  });

  it("is used mid-word when it is the only inline mode", () => {
    expect(determineSuggestionMode("hello wor", 9, 9, ["next_word"])).toBe(
      "next_word",
    );
  });
});

describe("normalizeNextWord", () => {
  it("keeps at most two words", () => {
    expect(normalizeNextWord("the quiet night sky", "hello ")).toBe(
      "the quiet",
    );
  });

  it("adds a space when the cursor follows a letter", () => {
    expect(normalizeNextWord("world", "hello")).toBe(" world");
  });

  it("adds no space after whitespace or at line start", () => {
    expect(normalizeNextWord(" world\n", "hello ")).toBe("world");
    expect(normalizeNextWord("world", "")).toBe("world");
  });

  it("returns empty for an empty reply", () => {
    expect(normalizeNextWord("  ", "hello")).toBe("");
  });
});

describe("song context", () => {
  const base = {
    lyrics: "verse one\nverse two\n",
    currentLine: "verse two",
    textBeforeCursor: "verse two",
    selectionStart: 19,
    selectionEnd: 19,
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    mode: "next_line" as const,
  };

  it("adds the writer's context to the system prompt for every inline mode", () => {
    for (const mode of ["completion", "next_line", "alternative"] as const) {
      const { system } = buildLyricsSuggestionPrompt({
        ...base,
        mode,
        songContext: "A breakup song. Bittersweet and nostalgic.",
      });
      expect(system).toContain("A breakup song. Bittersweet and nostalgic.");
    }
  });

  it("is included in the popup prompt", () => {
    const { system } = buildLyricsPopupPrompt({
      ...base,
      enabledModes: ["next_line"],
      songContext: "About leaving home",
    });
    expect(system).toContain("About leaving home");
  });

  it("changes nothing when empty or blank", () => {
    const without = buildLyricsSuggestionPrompt(base);
    expect(buildLyricsSuggestionPrompt({ ...base, songContext: "  " })).toEqual(
      without,
    );
    expect(buildLyricsSuggestionPrompt({ ...base, songContext: null })).toEqual(
      without,
    );
  });
});

describe("next_line must yield a complete line", () => {
  // Three lines so nextLineTargets() has enough signal to produce a rhyme
  // hint for the 4th: rain/lane (lines 1-2) rhyme and close a couplet, so
  // "cold" (line 3) is the odd-one-out awaiting its own partner — the
  // couplet-parity rule (R6 §2.3) still names it as a hard target for the
  // line being written. Unlike the old extractRhymeContext, the real
  // engine only hints a rhyme when the existing lines actually show a
  // scheme.
  const lyricsWithRhyme =
    "I walk through the rain\nAlone down the lane\nNow the night is cold\n";
  const input = {
    lyrics: lyricsWithRhyme,
    currentLine: "Now the night is cold",
    textBeforeCursor: "Now the night is cold",
    selectionStart: lyricsWithRhyme.length,
    selectionEnd: lyricsWithRhyme.length,
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
  };

  it("inline: asks for a full line and treats the rhyme as a hint only", () => {
    const { system, prompt } = buildLyricsSuggestionPrompt({
      ...input,
      mode: "next_line",
    });
    expect(system).toContain("complete, singable line");
    expect(prompt).toContain("Write a full line whose last word rhymes with");
  });

  it("popup: forbids returning a rhyme word or advice instead of a line", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      enabledModes: ["next_line"],
    });
    expect(system).toContain("complete new lyric line");
    expect(system).toContain("never a rhyme word");
    expect(system).toContain("must still be a complete line");
  });
});

describe("popup rhyming alternative for next_line", () => {
  const input = {
    lyrics: "I walk alone\nthrough the empty street.\n",
    currentLine: "through the empty street.",
    textBeforeCursor: "through the empty street.",
    selectionStart: 38,
    selectionEnd: 38,
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
  };

  it("always asks for an extra next_line that rhymes with the last line's final word", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      enabledModes: ["next_line"],
    });
    expect(system).toContain("ALWAYS return one extra next_line");
    expect(system).toContain('rhymes with "street"');
  });

  it("is omitted when next_line is not enabled", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      enabledModes: ["completion"],
    });
    expect(system).not.toContain("extra next_line");
  });

  it("is omitted when there is no last line yet", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      lyrics: "",
      currentLine: "",
      enabledModes: ["next_line"],
    });
    expect(system).not.toContain("extra next_line");
  });

  it("has a Hebrew version", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      lyrics: "אני הולך לבד\nברחוב הריק.\n",
      currentLine: "ברחוב הריק.",
      enabledModes: ["next_line"],
    });
    expect(system).toContain('מתחרזת עם "הריק"');
  });
});

describe("songwriting craft guidance", () => {
  const input = {
    lyrics: "[Verse]\nI walk alone\n",
    currentLine: "I walk alone",
    textBeforeCursor: "I walk alone",
    selectionStart: 21,
    selectionEnd: 21,
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
  };

  it("is included for line-level inline modes", () => {
    for (const mode of ["completion", "next_line", "alternative"] as const) {
      const { system } = buildLyricsSuggestionPrompt({ ...input, mode });
      expect(system).toContain("Songwriting craft to apply");
      expect(system).toContain("Show, don't tell");
      expect(system).toContain("slant rhymes");
    }
  });

  it("is included in the popup prompt", () => {
    const { system } = buildLyricsPopupPrompt({
      ...input,
      enabledModes: ["next_line"],
    });
    expect(system).toContain("Songwriting craft to apply");
  });

  it("has a Hebrew version", () => {
    const { system } = buildLyricsSuggestionPrompt({
      ...input,
      lyrics: "אני הולך לבד",
      currentLine: "אני הולך לבד",
      mode: "next_line",
    });
    expect(system).toContain("עקרונות כתיבת שירים");
  });
});

describe("next_word options", () => {
  const input = {
    lyrics: "[Verse]\nI walk alone\nthrough the empty ",
    currentLine: "through the empty ",
    textBeforeCursor: "through the empty ",
    selectionStart: 40,
    selectionEnd: 40,
    title: "My Song",
    bpm: 90,
    key: "A minor",
    timeSignature: "4/4",
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    songContext: "A breakup song, bittersweet.",
  };

  it("sends the entire song and the typed text", () => {
    const { prompt } = buildNextWordOptionsPrompt(input);
    expect(prompt).toContain("Entire lyrics");
    expect(prompt).toContain("I walk alone\nthrough the empty");
    expect(prompt).toContain("Current line up to the cursor");
  });

  it("asks for at least three options, with a soft, position-based rhyme target from the single prior line", () => {
    // Only one complete lyric line exists before the in-progress one — not
    // enough for nextLineTargets to infer an actual scheme (AABB needs two
    // lines to show a rhyme at all) — but the line directly above is still
    // a reasonable position-based guess for the line being typed. With no
    // rhyme evidence yet this is a soft suggestion, not a hard requirement
    // (#79 / R6 §2.3 fix — the old version forced this as a hard target).
    const { system } = buildNextWordOptionsPrompt(input);
    expect(system).toContain("never fewer than 3");
    expect(system).toContain('ideally rhyme with "alone"');
    expect(system).not.toContain("must rhyme with");
    expect(system).toContain('kind="rhyme"');
  });

  it("asks for a hard rhyme with the line above once a scheme is established", () => {
    // road/code (lines 1-2) rhyme and close a couplet; "wide" (line 3) is
    // the odd-one-out awaiting its own partner — the couplet-parity rule
    // (§2.3) targets it as a hard requirement for the word being typed on
    // line 4, not "code" (closing an already-closed couplet would push
    // the verse toward AAA).
    const lyrics =
      "[Verse]\nI walk down the road\nsearching for a code\nunder a sky so wide\nthrough the empty ";
    const { system } = buildNextWordOptionsPrompt({
      ...input,
      lyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(system).toContain('must rhyme with "wide"');
    expect(system).toContain("the line above");
    expect(system).not.toContain("two lines up");
    expect(system).toContain('kind="rhyme"');
  });

  it("names the target as two lines up, not the line above, for an ABAB scheme", () => {
    // "rain" (line 1) rhymes with "lane" (line 3); "tree" (line 2) rhymes
    // with neither — an alternating scheme. The word being typed on line
    // 4 should target line 2's end word ("tree"), two lines back, and the
    // instruction must say so instead of always saying "the line above".
    const lyrics =
      "I walk through the rain\nLost beneath a tree\nAlone down the lane\nI ";
    const { system } = buildNextWordOptionsPrompt({
      ...input,
      lyrics,
      currentLine: "I ",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(system).toContain('must rhyme with "tree"');
    expect(system).toContain("two lines up");
    expect(system).not.toContain("the line above");
    expect(system).toContain('kind="rhyme"');
  });

  it("includes the songwriting craft block and the song context", () => {
    const { system } = buildNextWordOptionsPrompt(input);
    expect(system).toContain("Songwriting craft to apply");
    expect(system).toContain("A breakup song, bittersweet.");
    expect(system).toContain("My Song");
  });

  it("still asks for a rhyme-marked option when there is no line above", () => {
    const lyrics = "I walk ";
    const { system } = buildNextWordOptionsPrompt({
      ...input,
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(system).not.toContain("must rhyme with");
    expect(system).toContain('kind="rhyme"');
  });

  it("has a Hebrew version", () => {
    // תפילה/הלילה (lines 1-2) rhyme and close a couplet; כחולים (line 3) is
    // the odd-one-out awaiting its own partner, so the hard target for the
    // word being typed on line 4 is "כחולים", not "הלילה".
    const lyrics = "אני שר תפילה\nלבד בתוך הלילה\nמתחת לשמיים כחולים\nברחוב ה";
    const { system } = buildNextWordOptionsPrompt({
      ...input,
      lyrics,
      currentLine: "ברחוב ה",
      textBeforeCursor: "ברחוב ה",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(system).toContain('לפחות אפשרות אחת חייבת להתחרז עם "כחולים"');
    expect(system).toContain("עקרונות כתיבת שירים");
  });

  it("normalizes options: trims, dedupes, spaces, and puts the rhyme last", () => {
    const out = normalizeNextWordOptions(
      [
        { text: "stone", kind: "rhyme" },
        { text: "road ahead", kind: "continuation" },
        { text: " Road Ahead ", kind: "continuation" },
        { text: "   ", kind: "continuation" },
        { text: "night", kind: "continuation" },
      ],
      "through the empty",
    );
    expect(out).toEqual([
      { text: " road ahead", kind: "continuation" },
      { text: " night", kind: "continuation" },
      { text: " stone", kind: "rhyme" },
    ]);
  });

  it("caps the list at five options", () => {
    const many = Array.from({ length: 9 }, (_, i) => ({
      text: `w${i}`,
      kind: "continuation" as const,
    }));
    expect(normalizeNextWordOptions(many, "x ")).toHaveLength(5);
  });
});

// M5 (R5 review): the one place deciding what counts as "rhymes enough" —
// shared by verifyNextWordRhymes and rankLineCandidates so the badge and
// the candidate validator/ranker can never drift apart.
describe("rhymeAccepted", () => {
  it("English accepts perfect and slant, rejects none", () => {
    expect(rhymeAccepted("perfect", "en")).toBe(true);
    expect(rhymeAccepted("slant", "en")).toBe(true);
    expect(rhymeAccepted("none", "en")).toBe(false);
  });

  it("Hebrew accepts only perfect — a slant is a rhyme MISS", () => {
    expect(rhymeAccepted("perfect", "he")).toBe(true);
    expect(rhymeAccepted("slant", "he")).toBe(false);
    expect(rhymeAccepted("none", "he")).toBe(false);
  });
});

// M5 (R5 review): a candidate whose end word IS the rhyme target word is a
// rime identique, not a rhyme — rhymes() calls it "perfect" by
// construction, so callers must guard against it themselves.
describe("isIdenticalRhymeWord", () => {
  it("is true for the same word regardless of case", () => {
    expect(isIdenticalRhymeWord("Door", "door")).toBe(true);
  });

  it("ignores wrapping punctuation", () => {
    expect(isIdenticalRhymeWord("“door”", "door.")).toBe(true);
  });

  it("ignores niqqud on either side", () => {
    expect(isIdenticalRhymeWord("לַיְלָה", "לילה")).toBe(true);
  });

  it("is false for genuinely different words, even if they rhyme", () => {
    expect(isIdenticalRhymeWord("door", "more")).toBe(false);
  });
});

describe("verifyNextWordRhymes", () => {
  // Builds an Omit<LyricsSuggestionInput, "mode"> from a fixture the same
  // way scripts/lyrics-eval/runner.ts's deriveCursorInfo does: every
  // next_word fixture's cursor sits at the end of the lyrics, so
  // currentLine/textBeforeCursor are just the text after the last newline.
  function inputFromFixture(
    id: string,
  ): Parameters<typeof verifyNextWordRhymes>[1] {
    const f = fixture(id);
    const lineStart = f.lyrics.lastIndexOf("\n") + 1;
    const currentLine = f.lyrics.slice(lineStart);
    return {
      lyrics: f.lyrics,
      currentLine,
      textBeforeCursor: currentLine,
      selectionStart: f.cursor,
      selectionEnd: f.cursor,
      title: "Eval Song",
      bpm: f.bpm ?? null,
      key: f.key ?? null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: f.songContext ?? null,
    };
  }

  it("English: keeps the badge only for options that actually rhyme with the soft, position-based target (woke)", () => {
    // en-next-word-rhyme: a single finished line ending in "woke" — a soft,
    // position-based target (see impliedRhymeTarget). "spoke"/"smoke" are
    // real rhymes; "deep"/"dark" are the kind of unrelated word the model
    // tags "rhyme" in practice despite no actual rhyme (the bug this fixes).
    const out = verifyNextWordRhymes(
      [
        { text: " spoke", kind: "rhyme" },
        { text: " smoke", kind: "rhyme" },
        { text: " deep", kind: "rhyme" },
        { text: " dark", kind: "rhyme" },
        { text: " tears", kind: "continuation" },
      ],
      inputFromFixture("en-next-word-rhyme"),
    );
    expect(out).toEqual([
      { text: " spoke", kind: "rhyme" },
      { text: " smoke", kind: "rhyme" },
      { text: " deep", kind: "continuation" },
      { text: " dark", kind: "continuation" },
      { text: " tears", kind: "continuation" },
    ]);
  });

  it("English: keeps the badge for real rhymes and drops it for a non-rhyme against a different target (goodbyes)", () => {
    // en-next-word-context: single finished line ending in "goodbyes".
    // "skies"/"cries" are real rhymes; "coat" (a candidate actually seen
    // tagged kind="rhyme" against this kind of target in recorded evals)
    // isn't.
    const out = verifyNextWordRhymes(
      [
        { text: " skies", kind: "rhyme" },
        { text: " cries", kind: "rhyme" },
        { text: " coat", kind: "rhyme" },
      ],
      inputFromFixture("en-next-word-context"),
    );
    expect(out).toEqual([
      { text: " skies", kind: "rhyme" },
      { text: " cries", kind: "rhyme" },
      { text: " coat", kind: "continuation" },
    ]);
  });

  it("keeps the badge for either candidate when the rhyme scheme isn't settled yet (altWord)", () => {
    // Two finished lines ending in "road" and "sky", neither rhyming with
    // the other — freeVerseRhymeCandidates' k=2 case, which gives
    // impliedRhymeTarget both a primary word and an altWord. An option
    // tagged "rhyme" should keep the badge whichever of the two it matches.
    const lyrics = "I walk along the road\nThinking of the sky\nUnder the ";
    const input: Parameters<typeof verifyNextWordRhymes>[1] = {
      lyrics,
      currentLine: "Under the ",
      textBeforeCursor: "Under the ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: null,
    };
    const out = verifyNextWordRhymes(
      [
        { text: " code", kind: "rhyme" }, // rhymes with "road" (target.word)
        { text: " fly", kind: "rhyme" }, // rhymes with "sky" (target.altWord)
        { text: " cat", kind: "rhyme" }, // rhymes with neither
      ],
      input,
    );
    expect(out).toEqual([
      { text: " code", kind: "rhyme" },
      { text: " fly", kind: "rhyme" },
      { text: " cat", kind: "continuation" },
    ]);
  });

  it("downgrades every rhyme-tagged option when there is no rhyme target at all", () => {
    // No finished lines anywhere yet (the cursor is on the very first,
    // still-in-progress line) — impliedRhymeTarget returns undefined, so
    // nothing can be verified and every kind="rhyme" tag is downgraded.
    const lyrics = "I walk ";
    const input: Parameters<typeof verifyNextWordRhymes>[1] = {
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: null,
    };
    const out = verifyNextWordRhymes(
      [
        { text: " slowly", kind: "rhyme" },
        { text: " quietly", kind: "continuation" },
      ],
      input,
    );
    expect(out).toEqual([
      { text: " slowly", kind: "continuation" },
      { text: " quietly", kind: "continuation" },
    ]);
  });

  it("leaves non-rhyme-kind options untouched even when their last word would actually rhyme", () => {
    const out = verifyNextWordRhymes(
      [{ text: " spoke", kind: "continuation" }],
      inputFromFixture("en-next-word-rhyme"),
    );
    expect(out).toEqual([{ text: " spoke", kind: "continuation" }]);
  });

  it("Hebrew: keeps the badge for a real rhyme and drops it for a non-rhyme against the same target (פרידות)", () => {
    // he-next-word-context: single finished line ending in "פרידות".
    // "תמונות" shares the -ות suffix (a real rhyme per prosody/he.ts);
    // "ארון" is the kind of unrelated word recorded evals show the model
    // tagging kind="rhyme" despite no actual rhyme.
    const out = verifyNextWordRhymes(
      [
        { text: " תמונות", kind: "rhyme" },
        { text: " ארון", kind: "rhyme" },
      ],
      inputFromFixture("he-next-word-context"),
    );
    expect(out).toEqual([
      { text: " תמונות", kind: "rhyme" },
      { text: " ארון", kind: "continuation" },
    ]);
  });

  it("Hebrew: downgrades a last-letter-only slant even though the engine tags it, but keeps a perfect shared-suffix rhyme (פרידות)", () => {
    // he-next-word-context target: פרידות (rhymeKey "ות"). "הדלת"/"הבית"
    // share only a final ת with פרידות — he.ts's rhymes() calls that
    // "slant", but the badge is stricter than the eval checker and requires
    // "perfect". "תמונות" shares the -ות suffix (rhymeKey match) and is
    // "perfect", so it keeps the badge — this is the behavior change.
    const out = verifyNextWordRhymes(
      [
        { text: " הדלת", kind: "rhyme" },
        { text: " הבית", kind: "rhyme" },
        { text: " תמונות", kind: "rhyme" },
      ],
      inputFromFixture("he-next-word-context"),
    );
    expect(out).toEqual([
      { text: " הדלת", kind: "continuation" },
      { text: " הבית", kind: "continuation" },
      { text: " תמונות", kind: "rhyme" },
    ]);
  });

  it("English: keeps the badge for a two-word option whose last word rhymes (goodbyes)", () => {
    const out = verifyNextWordRhymes(
      [{ text: " tired eyes", kind: "rhyme" }],
      inputFromFixture("en-next-word-context"),
    );
    expect(out).toEqual([{ text: " tired eyes", kind: "rhyme" }]);
  });

  it("downgrades an empty or whitespace-only rhyme-tagged option without throwing", () => {
    const out = verifyNextWordRhymes(
      [
        { text: "", kind: "rhyme" },
        { text: "   ", kind: "rhyme" },
      ],
      inputFromFixture("he-next-word-context"),
    );
    expect(out).toEqual([
      { text: "", kind: "continuation" },
      { text: "   ", kind: "continuation" },
    ]);
  });

  it("Hebrew with niqqud: keeps the badge for a pointed perfect rhyme, downgrades a pointed last-letter slant (פרידות)", () => {
    const out = verifyNextWordRhymes(
      [
        { text: " תְּמוּנוֹת", kind: "rhyme" },
        { text: " הַדֶּלֶת", kind: "rhyme" },
      ],
      inputFromFixture("he-next-word-context"),
    );
    expect(out).toEqual([
      { text: " תְּמוּנוֹת", kind: "rhyme" },
      { text: " הַדֶּלֶת", kind: "continuation" },
    ]);
  });

  it("English: still keeps the badge for a slant rhyme (cold/woke), unaffected by the Hebrew tightening", () => {
    const out = verifyNextWordRhymes(
      [{ text: " cold", kind: "rhyme" }],
      inputFromFixture("en-next-word-rhyme"),
    );
    expect(out).toEqual([{ text: " cold", kind: "rhyme" }]);
  });
});

// ─── R6 (#79): cursor marker, section context, explicit targets ───────────

describe("R6: cursor marker is present in the lyrics sent to the model", () => {
  const lyrics =
    "I walk alone through the empty street\nThinking of all the things I could not";
  const inputBase = {
    lyrics,
    currentLine: "Thinking of all the things I could not",
    textBeforeCursor: "Thinking of all the things I could not",
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
  };

  it("completion", () => {
    const { prompt } = buildLyricsSuggestionPrompt({
      ...inputBase,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      mode: "completion",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
  });

  it("next_line", () => {
    const { prompt } = buildLyricsSuggestionPrompt({
      ...inputBase,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      mode: "next_line",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
  });

  it("alternative", () => {
    const lineEnd = lyrics.indexOf("\n");
    const { prompt } = buildLyricsSuggestionPrompt({
      ...inputBase,
      selectionStart: 0,
      selectionEnd: lineEnd,
      mode: "alternative",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
  });

  it("next_word", () => {
    const wordLyrics = "I walk alone\nthrough the empty ";
    const { prompt } = buildNextWordOptionsPrompt({
      ...inputBase,
      lyrics: wordLyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: wordLyrics.length,
      selectionEnd: wordLyrics.length,
    });
    expect(prompt).toContain("⟨CURSOR⟩");
  });

  it("includes the text after the cursor too", () => {
    const full =
      "[Verse]\nI walk alone\nthrough the empty street\n[Chorus]\nWe rise again\n";
    const cursor = full.indexOf("through the empty street");
    const { prompt } = buildLyricsSuggestionPrompt({
      ...inputBase,
      lyrics: full,
      currentLine: "through the empty street",
      textBeforeCursor: "",
      selectionStart: cursor,
      selectionEnd: cursor,
      mode: "completion",
    });
    expect(prompt).toContain("We rise again");
  });
});

describe("R6: lyrics sent to the model strip chords/remarks but keep section headers", () => {
  it("strips a bare chord line and inline chord/remark tokens", () => {
    const lyrics =
      "[Verse]\nC G Am\nI walk [C]alone (whisper) down the street\n";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I walk [C]alone (whisper) down the street",
      textBeforeCursor: "I walk [C]alone (whisper) down the street",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    expect(prompt).toContain("[Verse]");
    expect(prompt).not.toContain("C G Am");
    expect(prompt).not.toContain("[C]");
    expect(prompt).not.toContain("(whisper)");
    expect(prompt).toContain("I walk alone down the street");
  });
});

describe("fix: cursor marker survives a cursor sitting inside a (remark) or [chord]", () => {
  it("cursor inside a parenthetical ad-lib keeps the marker and drops the whole remark, not half-fragments", () => {
    // Splitting "(ooh yeah)" naively at the cursor used to leave "(ooh"
    // and "yeah)" in the lyrics block — neither half is a complete
    // remark token, so cleanLine couldn't strip either. The whole token
    // must be dropped, with the marker left where it used to be.
    const lyrics = "I walk alone (ooh yeah) tonight";
    const cursor = lyrics.indexOf("yeah");
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics.slice(0, cursor),
      selectionStart: cursor,
      selectionEnd: cursor,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
    expect(prompt).toContain("I walk alone ⟨CURSOR⟩ tonight");
  });

  it("cursor inside an inline [chord] token keeps the marker", () => {
    const lyrics = "I walk [C]alone tonight";
    const cursor = lyrics.indexOf("alone");
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics.slice(0, cursor),
      selectionStart: cursor,
      selectionEnd: cursor,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
    expect(prompt).toContain("I walk⟨CURSOR⟩alone tonight");
  });

  it("cursor strictly inside a [chord] token drops the whole bracket instead of leaking a half-fragment", () => {
    // Splitting "[Am]" naively at the cursor (between A and m) leaves "[A"
    // and "m]" — neither half is a complete bracket token, so cleanLine
    // can't strip either and both fragments would leak into the prompt.
    const lyrics = "I walk [Am]alone tonight";
    const cursor = lyrics.indexOf("m]");
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics.slice(0, cursor),
      selectionStart: cursor,
      selectionEnd: cursor,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("⟨CURSOR⟩");
    // The lyrics block passed to the model must drop the whole chord
    // bracket, not leak the "[A" / "m]" half-fragments splitting it at the
    // cursor would otherwise produce (the raw "Writer typed"/"Already
    // written" lines elsewhere in the prompt still quote what was
    // literally typed, chords included — that's unrelated and unchanged).
    expect(prompt).toContain("I walk ⟨CURSOR⟩alone tonight");
  });

  it("removes a user-typed cursor marker before inserting the real one", () => {
    const lyrics = "I typed ⟨CURSOR⟩ by mistake\nI walk alone";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I walk alone",
      textBeforeCursor: "I walk alone",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    // The prompt always contains exactly one other literal "⟨CURSOR⟩" as
    // part of the static "(⟨CURSOR⟩ marks the cursor):" instruction, so a
    // correctly-deduped prompt has exactly 2 occurrences total — not 3,
    // which is what an un-stripped, user-typed marker would add.
    const markerCount = prompt.split("⟨CURSOR⟩").length - 1;
    expect(markerCount).toBe(2);
    expect(prompt).toContain("I typed by mistake");
  });
});

describe("fix: a [Section] name is sanitized before it enters the prompt", () => {
  function promptWithSection(headerInner: string): string {
    const lyrics = `[${headerInner}]\nI walk alone\nI `;
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    return prompt;
  }

  it("caps the section name length to about 40 characters in the 'Current section' line", () => {
    // The raw header is still echoed verbatim in the lyrics block itself
    // (the model needs to see the writer's actual structure) — only the
    // name interpolated into the "Current section: ..." sentence is capped.
    const longName = "Verse " + "x".repeat(60);
    const prompt = promptWithSection(longName);
    const match = /Current section: (.*?) \(line/.exec(prompt);
    expect(match).not.toBeNull();
    expect((match?.[1] ?? "").length).toBeLessThanOrEqual(40);
  });

  it("strips control characters and stray brackets from the name", () => {
    expect(promptWithSection("Verse\x07")).toContain(
      "Current section: Verse (line",
    );
    expect(promptWithSection("[Verse")).toContain(
      "Current section: Verse (line",
    );
  });
});

describe("R6: no contradictory explain/question instructions in any lyrics system prompt", () => {
  const baseEn = {
    lyrics: "I walk alone\nthrough the city lights\n",
    currentLine: "through the city lights",
    textBeforeCursor: "through the city lights",
    selectionStart: 10,
    selectionEnd: 10,
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: "x",
    projectProfile: "y",
    recentAccepted: ["walking down the empty road"],
  };
  const baseHe = {
    ...baseEn,
    lyrics: "אני הולך לבד\nברחוב האורות\n",
    currentLine: "ברחוב האורות",
  };

  function assertClean(system: string) {
    const lower = system.toLowerCase();
    expect(lower).not.toContain("explain");
    expect(lower).not.toContain("question");
  }

  it("inline prompts, every mode, EN+HE", () => {
    for (const mode of ["completion", "next_line", "alternative"] as const) {
      assertClean(buildLyricsSuggestionPrompt({ ...baseEn, mode }).system);
      assertClean(buildLyricsSuggestionPrompt({ ...baseHe, mode }).system);
    }
  });

  it("popup prompt, EN+HE", () => {
    const modes = [
      "completion",
      "next_line",
      "alternative",
      "next_word",
    ] as const;
    assertClean(
      buildLyricsPopupPrompt({ ...baseEn, enabledModes: [...modes] }).system,
    );
    assertClean(
      buildLyricsPopupPrompt({ ...baseHe, enabledModes: [...modes] }).system,
    );
  });

  it("next_word prompt, EN+HE", () => {
    assertClean(buildNextWordOptionsPrompt(baseEn).system);
    assertClean(buildNextWordOptionsPrompt(baseHe).system);
  });
});

describe("R6: empty-draft language rule follows songContext/title when the draft itself is empty", () => {
  const emptyBase = {
    lyrics: "",
    currentLine: "",
    textBeforeCursor: "",
    selectionStart: 0,
    selectionEnd: 0,
    title: "Eval Song",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    mode: "next_line" as const,
  };

  it("picks the Hebrew prompt and opening-line rule when songContext is Hebrew", () => {
    const { system } = buildLyricsSuggestionPrompt({
      ...emptyBase,
      songContext: "שיר פתיחה על התחלה חדשה.",
    });
    expect(system).toContain("כתוב שורת פתיחה אחת חזקה בעברית");
  });

  it("stays English when nothing in lyrics/currentLine/songContext/title is Hebrew", () => {
    const { system } = buildLyricsSuggestionPrompt({
      ...emptyBase,
      songContext: "An opening song about a new beginning.",
    });
    expect(system).toContain("write one striking opening line in English");
  });
});

describe("R6: completion gets a remaining-syllable target, not the full line length", () => {
  it("EN: states a shorter remaining budget than the full line target", () => {
    // Not the en-completion-long eval fixture — its remaining budget is
    // small enough (<=3 syllables) to trigger the F2 short-finish wording
    // instead (see the dedicated describe block below); this fixture has
    // more room left on the line so it still gets the generic wording.
    const lyrics =
      "The city lights flicker like a dying flame\nEvery corner holds a memory I can't reclaim\nAnd still I find myself walking back to";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "And still I find myself walking back to",
      textBeforeCursor: "And still I find myself walking back to",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toMatch(
      /Add about \d+-\d+ more syllables to finish the line\./,
    );
  });

  it("HE version", () => {
    const lyrics = "ועדיין אני מוצא את עצמי חוזר\nלאותו מקום שאהבתי\nאני ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "אני ",
      textBeforeCursor: "אני ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toMatch(/השלם בעוד \d+-\d+ הברות בערך כדי לסיים את השורה\./);
  });
});

describe("R6 review F2: short-finish wording when almost nothing is left", () => {
  function promptForFixture(id: string) {
    const f = fixture(id);
    const lineStart = f.lyrics.lastIndexOf("\n", f.cursor - 1) + 1;
    const currentLine = f.lyrics.slice(lineStart, f.cursor);
    return buildLyricsSuggestionPrompt({
      lyrics: f.lyrics,
      currentLine,
      textBeforeCursor: currentLine,
      selectionStart: f.cursor,
      selectionEnd: f.cursor,
      title: "T",
      bpm: f.bpm ?? null,
      key: f.key ?? null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: f.songContext ?? null,
      mode: "completion",
    });
  }

  it("en-completion-long: finish-in-a-word-or-two wording, and no forced rhyme target (flame/reclaim is a genuine closed couplet)", () => {
    const { prompt } = promptForFixture("en-completion-long");
    expect(prompt).toMatch(
      /The line is almost complete: finish it in one or two words \(about \d+-\d+ syllables\) — don't start a new clause\./,
    );
    // "reclaim" is in the lyrics block itself (it's a real line of the
    // fixture) — the thing that must be absent is a forced rhyme target.
    expect(prompt).not.toMatch(/rhyme with: "reclaim"/);
  });

  it("a short Hebrew remaining budget gets the Hebrew finish-in-a-word-or-two wording", () => {
    const lyrics =
      "אורות העיר מרצדים כמו להבה גוועת\nכל פינה מחזיקה זיכרון שאיני יכול לשכוח\nועדיין אני מוצא את עצמי חוזר לאותו מקום הישן והחם";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "ועדיין אני מוצא את עצמי חוזר לאותו מקום הישן והחם",
      textBeforeCursor: "ועדיין אני מוצא את עצמי חוזר לאותו מקום הישן והחם",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toMatch(
      /השורה כמעט שלמה: סיים אותה במילה אחת או שתיים \(בערך \d+-\d+ הברות\) — אל תתחיל משפט חדש\./,
    );
  });
});

describe("R6: explicit rhyme target in the task text when a scheme is established", () => {
  it("completion", () => {
    // "rain"/"pain" close the first couplet; "door" doesn't rhyme with
    // "pain", so it opens a fresh, still-unpaired one — the line being
    // completed should target "door".
    const lyrics =
      "[Chorus]\nI walked down a street in the rain\nTrying to shake off the pain\nI found an old coat by the door\nOf every";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "Of every",
      textBeforeCursor: "Of every",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('must rhyme with: "door"');
  });

  it("next_line", () => {
    const lyrics =
      "I walked down a street in the rain\nTrying to shake off the pain\nI found an old coat by the door";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I found an old coat by the door",
      textBeforeCursor: "I found an old coat by the door",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    expect(prompt).toContain('rhymes with: "door"');
  });
});

describe("fix: completion falls back to the line above when no scheme is established", () => {
  it("single prior line — not enough for a scheme, but still an obvious target", () => {
    const lyrics = "Under the bridge where the shadows stay\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('rhyme with: "stay"');
  });

  it("Hebrew: genuine free verse (4+ prior lines, none of which rhyme) gets no forced rhyme target", () => {
    // Fixed bug: the old fallback always targeted the immediately preceding
    // line even when the prior lines show no AABB/ABAB pattern at all —
    // wrong for genuine free verse. R6 §2.3 still infers a soft, position-
    // based target for a 2nd/3rd/4th line with no scheme yet (see the
    // "respects the AABB/ABAB/free-verse scheme" describe block below), so
    // this needs 4+ non-rhyming prior lines to really have no target.
    const lyrics =
      "[פזמון]\nהיית האור היחיד בעיר שכבתה\nואני הייתי רק ילד רודף ניצוץ\nעכשיו הרחובות שקטים ואני נושא את הסימן\nמחפש משהו שכבר אינו קיים\nשל כל";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "של כל",
      textBeforeCursor: "של כל",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).not.toContain("להתחרז עם");
  });
});

describe("fix: impliedRhymeTarget respects the AABB/ABAB/free-verse scheme (R6 §2.3)", () => {
  it("AABB closed couplet: a fresh 3rd line gets NO forced rhyme (last-line bias fix)", () => {
    // "rain"/"pain" (lines 1-2) rhyme and close a couplet. The 3rd line
    // starts a fresh pair, so forcing it to rhyme with "pain" would push
    // the verse toward an unintended AAA run — this is the exact bug the
    // review flagged (en-completion-long: "flame"/"reclaim").
    const lyrics =
      "I walked down a street in the rain\nTrying to shake off the pain\nI found an old coat by the";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I found an old coat by the",
      textBeforeCursor: "I found an old coat by the",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).not.toContain("rhyme with:");
  });

  it("monorhyme (AAA run): three lines that all actually rhyme still target the last line", () => {
    // "dark"/"spark"/"mark" all rhyme with each other, not just the last
    // two — a monorhyme run, not a closed AABB couplet. The naive "last two
    // lines rhyme -> couplet closed -> no target" rule would wrongly drop
    // the rhyme instruction here (en-completion-chorus-rhyme eval fixture).
    const lyrics =
      "[Chorus]\nYou were the only light in a town gone dark\nAnd I was just a boy chasing a spark\nNow the streets are quiet, and I carry the mark\nOf every";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "Of every",
      textBeforeCursor: "Of every",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('must rhyme with: "mark"');
  });

  it("Hebrew monorhyme (AAA run): three lines that all actually rhyme still target the last line", () => {
    // Mirrors the English monorhyme case above, and the
    // he-completion-chorus-rhyme eval fixture: הזמן/ישן/הסימן all rhyme
    // with each other (shared -ן ending), so the run continues instead of
    // closing a couplet.
    const lyrics =
      "[פזמון]\nהיית האור היחיד בעיר שאיבדה את הזמן\nואני הייתי רק ילד שרדף אחרי חלום ישן\nעכשיו הרחובות שקטים ואני נושא את הסימן\nשל כל";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "של כל",
      textBeforeCursor: "של כל",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('חייבת להתחרז עם: "הסימן"');
  });

  it("AABB with an unpaired intro line: a closed couplet gets NO target (parity would misfire here)", () => {
    // "sky" is an unpaired intro line; "door"/"floor" actually rhyme and
    // close the couplet. 3 finished lines is an odd count, so the old
    // line-count-parity rule would have wrongly forced a target onto the
    // line starting the next pair — the real check (do lines[n-1] and
    // lines[n-2] actually rhyme?) correctly reports no target.
    const lyrics =
      "Alone beneath a quiet sky\nI found an old coat by the door\nEvery lonely step led to the floor\nOf every";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "Of every",
      textBeforeCursor: "Of every",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).not.toContain("rhyme with:");
  });

  it("AABB with an unpaired intro line: an open couplet DOES get a target (parity would misfire here too)", () => {
    // Same intro + closed "door"/"floor" couplet, plus "holds" which
    // doesn't rhyme with "floor" and so opens a fresh, still-unpaired
    // couplet. 4 finished lines is an even count, so the old parity rule
    // would have wrongly reported no target; the real rhyme check
    // correctly targets "holds" for the line being completed.
    const lyrics =
      "Alone beneath a quiet sky\nI found an old coat by the door\nEvery lonely step led to the floor\nNow I wonder what tomorrow holds\nOf every";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "Of every",
      textBeforeCursor: "Of every",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('must rhyme with: "holds"');
  });

  it("ABAB: line n-1 rhymes with n-3, so the completion targets line n-2 (not n-1)", () => {
    // "rain" (line 1) rhymes with "lane" (line 3); "tree" (line 2) rhymes
    // with neither — an alternating scheme, not a couplet. The line being
    // completed (line 4) should target line 2's end word ("tree"), two
    // lines back, not line 3's ("lane").
    const lyrics =
      "I walk through the rain\nLost beneath a tree\nAlone down the lane\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('must rhyme with: "tree"');
  });

  it("no scheme, line 3 (k=2): soft target is the 1st prior line", () => {
    const lyrics = "I walk through the city\nUnder the bridge at noon\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('ideally rhyme with: "city"');
    expect(prompt).not.toContain("must rhyme with:");
  });

  it("no scheme, line 4 (k=3): soft target is the 2nd prior line, not the 3rd", () => {
    const lyrics =
      "I walk through the city\nUnder the bridge at noon\nThinking of nothing at all\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain('ideally rhyme with: "noon"');
    expect(prompt).not.toContain("must rhyme with:");
  });

  it("free verse: 4+ prior lines with no rhyme anywhere get no forced target at all", () => {
    const lyrics =
      "I walk through the city\nUnder the bridge at noon\nThinking of nothing at all\nJust watching the traffic go by\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).not.toContain("rhyme with:");
  });

  it("single prior line still gets a soft, position-based target (next_word)", () => {
    const lyrics = "I walk alone\nthrough the empty ";
    const { system } = buildNextWordOptionsPrompt({
      lyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
    });
    expect(system).toContain('ideally rhyme with "alone"');
    expect(system).not.toContain("must rhyme with");
  });

  it("no scheme, line 3 (k=2, next_word): offers two rhyme-tagged options, one per candidate line", () => {
    const lyrics =
      "I walk through the city\nUnder the bridge at noon\nthrough the empty ";
    const { system } = buildNextWordOptionsPrompt({
      lyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
    });
    expect(system).toContain('ideally rhymes with "city"');
    expect(system).toContain('ideally rhymes with "noon"');
    expect(system).not.toContain("must rhyme with");
  });

  it("no scheme, line 4 (k=3, next_word): offers two rhyme-tagged options for the 2nd and 3rd lines", () => {
    const lyrics =
      "I walk through the city\nUnder the bridge at noon\nThinking of nothing at all\nthrough the empty ";
    const { system } = buildNextWordOptionsPrompt({
      lyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
    });
    expect(system).toContain('ideally rhymes with "noon"');
    expect(system).toContain('ideally rhymes with "all"');
  });

  it("free verse: 4+ prior lines with no rhyme anywhere get no target at all (next_word)", () => {
    const lyrics =
      "I walk through the city\nUnder the bridge at noon\nThinking of nothing at all\nJust watching the traffic go by\nthrough the empty ";
    const { system } = buildNextWordOptionsPrompt({
      lyrics,
      currentLine: "through the empty ",
      textBeforeCursor: "through the empty ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
    });
    expect(system).not.toContain("rhyme with");
    expect(system).toContain(
      'Mark kind="rhyme" only for an option that rhymes with the end of an earlier line',
    );
  });
});

describe("R6: current section and line position", () => {
  it("names the section and flags a repeated chorus", () => {
    const lyrics =
      "[Verse]\nI packed my bags before the sun came up\n[Chorus]\nWe are the fire that never burns out\n[Chorus]\nWe are the fire that never burns out\nWe are";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "We are",
      textBeforeCursor: "We are",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("Current section: Chorus");
    expect(prompt).toContain("repeated chorus");
  });

  it("infers a line position from blank-line-separated stanzas when there's no [Section] header", () => {
    // #79: a headerless draft still has stanzas — blank lines bound them —
    // so the prompt can still say "line N of it" instead of saying nothing.
    const lyrics =
      "I packed my bags before the sun came up\nI left a note behind\n\nNow the city hums a different tune\nI ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "I",
      textBeforeCursor: "I ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    // The cursor's stanza is the 2nd block, not the whole song — "line 2
    // of it" (one finished line — "Now the city hums a different tune" —
    // plus the in-progress "I " being completed right now, which in
    // completion mode doesn't yet count as its own finished line; see the
    // R6 line-position fix below), not some line number counting from the
    // very first stanza.
    expect(prompt).toContain("Current section: this verse (line 2 of it)");
    expect(prompt).not.toContain("line 3 of it");
    expect(prompt).not.toContain("line 4 of it");
  });

  it("says nothing about section/line position for a genuinely empty draft", () => {
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics: "",
      currentLine: "",
      textBeforeCursor: "",
      selectionStart: 0,
      selectionEnd: 0,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    expect(prompt).not.toContain("Current section");
  });

  it("does not count the cursor's own in-progress line as finished in completion mode", () => {
    // Three finished lines, then "And so are " is still being completed —
    // it's the 4th line of the section, not the 5th. The old code counted
    // the cursor's line as finished just because the cursor sits at its
    // end (true even mid-completion, since there's nothing typed after
    // it), double-counting it.
    const lyrics =
      "Line one here today\nLine two also fine\nLine three keeps going\nAnd so are ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "And so are ",
      textBeforeCursor: "And so are ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("Current section: this verse (line 4 of it)");
    expect(prompt).not.toContain("line 5 of it");
  });

  it("the first line of a freshly-headered chorus is line 1, not line 2, in completion mode", () => {
    const lyrics = "[Chorus]\nla la ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "la la ",
      textBeforeCursor: "la la ",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("Current section: Chorus (line 1 of it)");
    expect(prompt).not.toContain("line 2 of it");
  });

  it("DOES count the cursor's finished line in next_line mode, since the next line comes after it", () => {
    const lyrics = "Line one\nLine two\nLine three";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "Line three",
      textBeforeCursor: "Line three",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    expect(prompt).toContain("Current section: this verse (line 4 of it)");
  });

  it("a headerless draft with the cursor on a blank line treats it as continuing the stanza above, not starting a new one", () => {
    // The old stanzaStartAt matched the cursor's OWN blank line as the
    // separator, forcing sectionStart just past the cursor and always
    // reporting line 1 no matter how much of the stanza above was
    // already written.
    const lyrics = "Line one\nLine two\nLine three\n";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "",
      textBeforeCursor: "",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain("Current section: this verse (line 4 of it)");
    expect(prompt).not.toContain("line 1 of it");
  });
});

describe("R6 review fix 1: a repeated chorus line is a refrain, not something to copy", () => {
  function promptForFixture(id: string) {
    const f = fixture(id);
    const lineStart = f.lyrics.lastIndexOf("\n", f.cursor - 1) + 1;
    const currentLine = f.lyrics.slice(lineStart);
    return buildLyricsSuggestionPrompt({
      lyrics: f.lyrics,
      currentLine,
      textBeforeCursor: currentLine,
      selectionStart: f.cursor,
      selectionEnd: f.cursor,
      title: "T",
      bpm: f.bpm ?? null,
      key: f.key ?? null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: f.songContext ?? null,
      mode: "next_line",
    });
  }

  it('en-edge-chords-chorus: targets "comes" and tells the model to extend, not repeat', () => {
    const { prompt } = promptForFixture("en-edge-chords-chorus");
    expect(prompt).toContain('rhymes with: "comes"');
    expect(prompt).toContain(
      "This repeated chorus is already as long as the earlier one; write a new line that extends it. Don't repeat an existing line.",
    );
  });

  it('he-edge-chords-chorus: targets "מגיע" and tells the model (in Hebrew) to extend, not repeat', () => {
    const { prompt } = promptForFixture("he-edge-chords-chorus");
    expect(prompt).toContain('מתחרזת עם: "מגיע"');
    expect(prompt).toContain(
      "הפזמון החוזר כבר באורך של הפזמון הקודם; כתוב שורה חדשה שמרחיבה אותו. אל תחזור על שורה קיימת.",
    );
  });

  it("mirrors the earlier chorus's line when it HAS a line at this position", () => {
    const lyrics =
      "[Chorus]\nWe rise again\nWhen the night is long\n[Chorus]\nWe rise again\n";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: "",
      textBeforeCursor: "",
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "next_line",
    });
    expect(prompt).toContain(
      'The earlier chorus has this line here: "When the night is long" — mirror it.',
    );
    expect(prompt).not.toContain("already as long as the earlier one");
  });
});

describe("#79: punctuation awareness for completion", () => {
  const base = {
    title: "T",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    mode: "completion" as const,
  };

  it("tells the model to continue mid-clause after a comma", () => {
    const lyrics = "I walked away, ";
    const { prompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(prompt).toContain("ends mid-clause");
    expect(prompt).not.toContain("ends a full sentence");
  });

  it("tells the model to start a fresh clause after a period", () => {
    const lyrics = "I walked away. ";
    const { prompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(prompt).toContain("ends a full sentence");
    expect(prompt).not.toContain("ends mid-clause");
  });

  it("says the same for ! and ? as for a period", () => {
    for (const mark of ["!", "?"]) {
      const lyrics = `I walked away${mark} `;
      const { prompt } = buildLyricsSuggestionPrompt({
        ...base,
        lyrics,
        currentLine: lyrics,
        textBeforeCursor: lyrics,
        selectionStart: lyrics.length,
        selectionEnd: lyrics.length,
      });
      expect(prompt).toContain("ends a full sentence");
    }
  });

  it("treats an ellipsis as mid-clause (trailing off), not a sentence end", () => {
    for (const ellipsis of ["...", "…"]) {
      const lyrics = `I walked away${ellipsis} `;
      const { prompt } = buildLyricsSuggestionPrompt({
        ...base,
        lyrics,
        currentLine: lyrics,
        textBeforeCursor: lyrics,
        selectionStart: lyrics.length,
        selectionEnd: lyrics.length,
      });
      expect(prompt).toContain("ends mid-clause");
      expect(prompt).not.toContain("ends a full sentence");
    }
  });

  it("says nothing when the text doesn't end in clause-boundary punctuation", () => {
    const lyrics = "I walked away";
    const { prompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
    });
    expect(prompt).not.toContain("ends mid-clause");
    expect(prompt).not.toContain("ends a full sentence");
  });

  it("has a Hebrew version for both postures", () => {
    const midClause = "הלכתי משם, ";
    const { prompt: midPrompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics: midClause,
      currentLine: midClause,
      textBeforeCursor: midClause,
      selectionStart: midClause.length,
      selectionEnd: midClause.length,
    });
    expect(midPrompt).toContain("אמצע משפט");

    const newClause = "הלכתי משם. ";
    const { prompt: newPrompt } = buildLyricsSuggestionPrompt({
      ...base,
      lyrics: newClause,
      currentLine: newClause,
      textBeforeCursor: newClause,
      selectionStart: newClause.length,
      selectionEnd: newClause.length,
    });
    expect(newPrompt).toContain("סוף משפט");
  });
});

describe("#79: completion doesn't repeat text already after the cursor", () => {
  it("tells the model what's already written after the cursor", () => {
    const lyrics = "I walk alone tonight";
    const cursor = "I walk ".length;
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics.slice(0, cursor),
      selectionStart: cursor,
      selectionEnd: cursor,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).toContain(
      'Already written after the cursor: "alone tonight"',
    );
  });

  it("says nothing about after-cursor text when the cursor is at the end of the line", () => {
    const lyrics = "I walk ";
    const { prompt } = buildLyricsSuggestionPrompt({
      lyrics,
      currentLine: lyrics,
      textBeforeCursor: lyrics,
      selectionStart: lyrics.length,
      selectionEnd: lyrics.length,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      mode: "completion",
    });
    expect(prompt).not.toContain("Already written after the cursor");
  });
});

describe("R6: recentAccepted drops single-word examples", () => {
  it("keeps only accepted lines with 3+ words, capped at 5", () => {
    const { system } = buildLyricsSuggestionPrompt({
      lyrics: "verse one\n",
      currentLine: "verse one",
      textBeforeCursor: "verse one",
      selectionStart: 9,
      selectionEnd: 9,
      title: "T",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: ["fire", "the quiet night", "burning like the sun above"],
      mode: "completion",
    });
    expect(system).not.toContain("- fire\n");
    expect(system).toContain("the quiet night");
    expect(system).toContain("burning like the sun above");
  });
});

describe("fix: sanitizePopupSuggestions cleans popup items the same way ghost text is cleaned", () => {
  it("sanitizes completion/next_line/alternative items via the shared sanitizer", () => {
    const out = sanitizePopupSuggestions(
      [
        { mode: "completion" as const, text: 'Completion: "away"' },
        { mode: "next_line" as const, text: "Next line: a quiet leaving" },
        { mode: "alternative" as const, text: "'a quiet leaving'" },
      ],
      "",
      "",
    );
    expect(out).toEqual([
      { mode: "completion", text: "away" },
      { mode: "next_line", text: "a quiet leaving" },
      // Single quotes are never stripped (see lyrics-sanitize.ts) — the
      // alternative item's wrapping single quotes stay as-is.
      { mode: "alternative", text: "'a quiet leaving'" },
    ]);
  });

  it("normalizes next_word items via normalizeNextWord", () => {
    const out = sanitizePopupSuggestions(
      [{ mode: "next_word" as const, text: "  world  " }],
      "hello",
      "",
    );
    expect(out).toEqual([{ mode: "next_word", text: " world" }]);
  });

  it("drops items that sanitize down to nothing", () => {
    const out = sanitizePopupSuggestions(
      [
        { mode: "next_line" as const, text: "```" },
        { mode: "completion" as const, text: "away" },
      ],
      "",
      "",
    );
    expect(out).toEqual([{ mode: "completion", text: "away" }]);
  });

  it("preserves extra fields (e.g. a display label) through the mapping", () => {
    const out = sanitizePopupSuggestions(
      [
        {
          mode: "next_line" as const,
          text: "Next line: a line",
          label: "rhyme",
        },
      ],
      "",
      "",
    );
    expect(out).toEqual([
      { mode: "next_line", text: "a line", label: "rhyme" },
    ]);
  });

  it("drops a next_line/completion/alternative item that's a verbatim copy of an existing lyric line", () => {
    const lyrics = "[Chorus]\nWe rise again when the morning comes\n";
    const out = sanitizePopupSuggestions(
      [
        {
          mode: "next_line" as const,
          text: "We rise again when the morning comes",
        },
        { mode: "next_line" as const, text: "A brand new thought" },
      ],
      "",
      lyrics,
    );
    expect(out).toEqual([{ mode: "next_line", text: "A brand new thought" }]);
  });

  it("does not drop a next_word item even if it happens to match a whole existing line", () => {
    const lyrics = "comes\n";
    const out = sanitizePopupSuggestions(
      [{ mode: "next_word" as const, text: "comes" }],
      "",
      lyrics,
    );
    expect(out).toEqual([{ mode: "next_word", text: "comes" }]);
  });

  it("the chorus-mirror allow exemption keeps the mirrored line", () => {
    const lyrics = "[Chorus]\nWe rise again when the morning comes\n";
    const out = sanitizePopupSuggestions(
      [
        {
          mode: "next_line" as const,
          text: "We rise again when the morning comes",
        },
      ],
      "",
      lyrics,
      "We rise again when the morning comes",
    );
    expect(out).toEqual([
      { mode: "next_line", text: "We rise again when the morning comes" },
    ]);
  });
});

// ─── R5: multi-candidate suggestions ───────────────────────────────────────

describe("sanitizeSuggestion", () => {
  it("strips wrapping quotes, backticks and labels, keeping only the first line", () => {
    expect(
      sanitizeSuggestion('Next line: "Walking into tomorrow"\nextra', {
        mode: "next_line",
      }),
    ).toBe("Walking into tomorrow");
    expect(
      sanitizeSuggestion("`a quiet kind of leaving`", { mode: "alternative" }),
    ).toBe("a quiet kind of leaving");
  });

  it("drops a commentary preamble before the real line", () => {
    expect(
      sanitizeSuggestion("Sure, here's a line:\na quiet kind of leaving", {
        mode: "next_line",
      }),
    ).toBe("a quiet kind of leaving");
  });

  it("never treats Hebrew gershayim/geresh as wrapping quotes", () => {
    expect(sanitizeSuggestion("ח״כ בדרך לבית", { mode: "next_line" })).toBe(
      "ח״כ בדרך לבית",
    );
    expect(
      sanitizeSuggestion("ברחוב רח׳ הרצל אנחנו הולכים", { mode: "next_line" }),
    ).toBe("ברחוב רח׳ הרצל אנחנו הולכים");
  });

  it("strips a completion's echoed typed prefix at a word boundary", () => {
    expect(
      sanitizeSuggestion("I walk alone tonight", {
        mode: "completion",
        textBeforeCursor: "I walk",
      }),
    ).toBe("alone tonight");
  });

  it("does not strip a prefix echo that would split a word in half", () => {
    // The model ignored "don't repeat the prefix" and wrote the whole
    // reconstructed line ("I wander off"), which happens to start with the
    // same 5 characters as the typed prefix ("I wan") without actually
    // being an echo of it — "I wander" and "I wan" + "der" are different
    // tokens, so blindly slicing off "I wan" would corrupt "wander" into
    // "der off".
    expect(
      sanitizeSuggestion("I wander off", {
        mode: "completion",
        textBeforeCursor: "I wan",
      }),
    ).toBe("I wander off");
  });

  it("only strips the echoed-prefix for completion mode", () => {
    expect(
      sanitizeSuggestion("I walk alone tonight", {
        mode: "next_line",
        textBeforeCursor: "I walk",
      }),
    ).toBe("I walk alone tonight");
  });

  it("never inserts more than one line or a wrapping quote", () => {
    const cases: {
      raw: string;
      mode: "completion" | "next_line" | "alternative";
    }[] = [
      { raw: '"away"\nand gone', mode: "next_line" },
      { raw: "**Next line:** `a quiet leaving`", mode: "next_line" },
      { raw: "1. away into the night", mode: "completion" },
    ];
    for (const { raw, mode } of cases) {
      const out = sanitizeSuggestion(raw, { mode });
      expect(out.includes("\n")).toBe(false);
      expect(/^["'“”‘’`].*["'“”‘’`]$/.test(out)).toBe(false);
    }
  });
});

describe("candidateIndicatorLabel", () => {
  it("returns null when there's nothing to cycle through", () => {
    expect(candidateIndicatorLabel(0, 0)).toBeNull();
    expect(candidateIndicatorLabel(0, 1)).toBeNull();
  });

  it("returns a 1-indexed label out of the total", () => {
    expect(candidateIndicatorLabel(0, 3)).toBe("1/3");
    expect(candidateIndicatorLabel(1, 3)).toBe("2/3");
    expect(candidateIndicatorLabel(2, 3)).toBe("3/3");
  });
});

describe("cycleCandidateIndex", () => {
  it("advances/retreats normally mid-list", () => {
    expect(cycleCandidateIndex(0, 3, 1)).toBe(1);
    expect(cycleCandidateIndex(1, 3, -1)).toBe(0);
  });

  it("wraps forward past the last candidate back to the first", () => {
    expect(cycleCandidateIndex(2, 3, 1)).toBe(0);
  });

  it("wraps backward past the first candidate to the last", () => {
    expect(cycleCandidateIndex(0, 3, -1)).toBe(2);
  });
});

// R5 review: LyricsAiOverlay's candidate-set state transitions, extracted
// as a pure reducer so they're testable without a React harness (this repo
// has none — vitest runs in plain node, no jsdom).
describe("candidate-set reducer (applyRankedCandidates / cycleCandidateSet / currentCandidateHint)", () => {
  function rankedResult(
    entries: { text: string; fitHint: LineFitHint | null }[],
  ): RankLineCandidatesResult {
    return {
      candidates: entries.map((e) => ({
        text: e.text,
        rhyme: "none",
        syllables: 0,
        passes: e.fitHint === null,
        fitHint: e.fitHint,
      })),
      fitHint: entries[0]?.fitHint ?? null,
    };
  }

  it("applyRankedCandidates sets index 0 and queues the shortcut only for 2+ candidates", () => {
    const multi = applyRankedCandidates(
      rankedResult([
        { text: "a", fitHint: null },
        { text: "b", fitHint: null },
      ]),
    );
    expect(multi).toEqual({
      candidates: ["a", "b"],
      fitHints: [null, null],
      index: 0,
      announceShortcut: true,
    });

    const single = applyRankedCandidates(
      rankedResult([{ text: "a", fitHint: null }]),
    );
    expect(single.announceShortcut).toBe(false);
  });

  it("a new set resets the index and shortcut flag even mid-cycle", () => {
    const first = applyRankedCandidates(
      rankedResult([
        { text: "a", fitHint: null },
        { text: "b", fitHint: null },
      ]),
    );
    const cycled = cycleCandidateSet(first, 1);
    expect(cycled.index).toBe(1);
    expect(cycled.announceShortcut).toBe(false);

    const second = applyRankedCandidates(
      rankedResult([
        { text: "c", fitHint: null },
        { text: "d", fitHint: null },
      ]),
    );
    expect(second.index).toBe(0);
    expect(second.announceShortcut).toBe(true);
  });

  it("cycleCandidateSet wraps and is a no-op for 0/1 candidates", () => {
    const set = applyRankedCandidates(
      rankedResult([
        { text: "a", fitHint: null },
        { text: "b", fitHint: null },
        { text: "c", fitHint: null },
      ]),
    );
    expect(cycleCandidateSet(set, 1).index).toBe(1);
    expect(cycleCandidateSet({ ...set, index: 2 }, 1).index).toBe(0); // wraps

    const lone = applyRankedCandidates(
      rankedResult([{ text: "a", fitHint: null }]),
    );
    expect(cycleCandidateSet(lone, 1)).toBe(lone); // same reference, no-op
    expect(cycleCandidateSet(EMPTY_CANDIDATE_SET, 1)).toBe(EMPTY_CANDIDATE_SET);
  });

  it("currentCandidateHint follows the index as the writer cycles", () => {
    const set = applyRankedCandidates(
      rankedResult([
        { text: "a", fitHint: { rhymeWord: "door" } },
        { text: "b", fitHint: { length: "long" } },
      ]),
    );
    expect(currentCandidateHint(set)).toEqual({ rhymeWord: "door" });
    expect(currentCandidateHint(cycleCandidateSet(set, 1))).toEqual({
      length: "long",
    });
  });

  it("dismiss clears to EMPTY_CANDIDATE_SET", () => {
    expect(EMPTY_CANDIDATE_SET).toEqual({
      candidates: [],
      fitHints: [],
      index: 0,
      announceShortcut: false,
    });
  });

  it("singleCandidateSet never queues the shortcut", () => {
    expect(singleCandidateSet("hello")).toEqual({
      candidates: ["hello"],
      fitHints: [null],
      index: 0,
      announceShortcut: false,
    });
  });
});

describe("isModifierOnlyKey", () => {
  it("is true for every modifier key by itself", () => {
    expect(isModifierOnlyKey("Alt")).toBe(true);
    expect(isModifierOnlyKey("AltGraph")).toBe(true);
    expect(isModifierOnlyKey("Shift")).toBe(true);
    expect(isModifierOnlyKey("Control")).toBe(true);
    expect(isModifierOnlyKey("Meta")).toBe(true);
  });

  // S8 (M1 leftover, R5 review): CapsLock fires its own keydown too, and
  // like the other bare modifiers must not fall through to
  // dismissSuggestion() in LyricsTab's onKeyDown.
  it("is true for CapsLock", () => {
    expect(isModifierOnlyKey("CapsLock")).toBe(true);
  });

  it("is false for ordinary keys", () => {
    expect(isModifierOnlyKey("]")).toBe(false);
    expect(isModifierOnlyKey("a")).toBe(false);
    expect(isModifierOnlyKey("Tab")).toBe(false);
  });
});

// S8 (M1 leftover, R5 review); extended R7 (#80): the pure decision
// LyricsTab's onKeyDown delegates to — bare modifiers (including CapsLock)
// are ignored, Tab accepts only when there's a suggestion, a real cycle
// (2+ candidates) swallows the key, and a no-op cycle attempt (single
// candidate/next_word) is also ignored rather than falling through to a
// dismiss. R7 adds: IME composition, the →/← end-of-line accept, undo/redo
// clearing instead of dismissing, and typed-prefix consume vs. mismatch
// dismiss.
describe("keydownAction", () => {
  const bracketRight = {
    key: "]",
    code: "BracketRight",
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  };

  // Shared base ctx — individual tests only override what they're
  // exercising, same pattern as the base keydown event below.
  const baseCtx = {
    hasSuggestion: true,
    cycled: false,
    ghost: "",
    atLineEnd: false,
    collapsed: true,
    rtl: false,
  };

  const baseKey = {
    code: "",
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
  };

  it("ignores a bare modifier keydown, including CapsLock", () => {
    expect(keydownAction({ ...baseKey, key: "Alt" }, baseCtx)).toBe("ignore");
    expect(keydownAction({ ...baseKey, key: "CapsLock" }, baseCtx)).toBe(
      "ignore",
    );
  });

  it("ignores IME composition keydowns (isComposing, 'Process', or keyCode 229)", () => {
    expect(
      keydownAction(
        { ...baseKey, key: "a", isComposing: true },
        { ...baseCtx, ghost: "away" },
      ),
    ).toBe("ignore");
    expect(keydownAction({ ...baseKey, key: "Process" }, baseCtx)).toBe(
      "ignore",
    );
    expect(keydownAction({ ...baseKey, key: "a", keyCode: 229 }, baseCtx)).toBe(
      "ignore",
    );
  });

  it("accepts on Tab only when there's a suggestion", () => {
    const tab = { ...baseKey, key: "Tab" };
    expect(keydownAction(tab, { ...baseCtx, hasSuggestion: true })).toBe(
      "accept",
    );
    expect(keydownAction(tab, { ...baseCtx, hasSuggestion: false })).toBe(
      "ignore",
    );
  });

  // R7 (#80) review SF5: Shift+Tab is reverse focus traversal, not accept
  // — it must not preventDefault either, so returning "ignore" (not
  // "accept") here is what lets native reverse tabbing run.
  it("ignores Shift+Tab even with a suggestion showing — it does not accept", () => {
    const shiftTab = { ...baseKey, key: "Tab", shiftKey: true };
    expect(keydownAction(shiftTab, { ...baseCtx, hasSuggestion: true })).toBe(
      "ignore",
    );
    expect(keydownAction(shiftTab, { ...baseCtx, hasSuggestion: false })).toBe(
      "ignore",
    );
  });

  it("cycles (and swallows the key) when a real cycle happened (2+ candidates)", () => {
    expect(keydownAction(bracketRight, { ...baseCtx, cycled: true })).toBe(
      "cycle",
    );
  });

  // The bug this fixes: a single-candidate (or next_word) Alt+] used to
  // fall through to dismissSuggestion() and reject a real suggestion with
  // no character typed on Windows/Linux.
  it("ignores (does not dismiss) a no-op cycle attempt — single candidate or next_word", () => {
    expect(keydownAction(bracketRight, { ...baseCtx, cycled: false })).toBe(
      "ignore",
    );
    expect(
      keydownAction(bracketRight, {
        ...baseCtx,
        hasSuggestion: false,
        cycled: false,
      }),
    ).toBe("ignore");
  });

  it("accepts on → at end of line in LTR with a collapsed caret and a ghost showing", () => {
    const arrowRight = { ...baseKey, key: "ArrowRight" };
    expect(
      keydownAction(arrowRight, {
        ...baseCtx,
        ghost: "and roses",
        atLineEnd: true,
      }),
    ).toBe("accept");
  });

  it("→ mid-line (not at end of line) clears instead of accepting", () => {
    const arrowRight = { ...baseKey, key: "ArrowRight" };
    expect(
      keydownAction(arrowRight, {
        ...baseCtx,
        ghost: "and roses",
        atLineEnd: false,
      }),
    ).toBe("clear");
  });

  it("accepts on ← at end of line in RTL", () => {
    const arrowLeft = { ...baseKey, key: "ArrowLeft" };
    expect(
      keydownAction(arrowLeft, {
        ...baseCtx,
        ghost: "שלום",
        atLineEnd: true,
        rtl: true,
      }),
    ).toBe("accept");
    // The LTR accept key, mid-document RTL: still just a caret move.
    expect(
      keydownAction(
        { ...baseKey, key: "ArrowRight" },
        { ...baseCtx, ghost: "שלום", atLineEnd: true, rtl: true },
      ),
    ).toBe("clear");
  });

  it("does not hijack → at end of line when a modifier is held, or the selection is a range", () => {
    const ctx = { ...baseCtx, ghost: "and roses", atLineEnd: true };
    expect(
      keydownAction({ ...baseKey, key: "ArrowRight", shiftKey: true }, ctx),
    ).toBe("clear");
    expect(
      keydownAction(
        { ...baseKey, key: "ArrowRight" },
        { ...ctx, collapsed: false },
      ),
    ).toBe("clear");
  });

  it("a letter that is a prefix of the ghost consumes; a mismatch dismisses", () => {
    const ctx = { ...baseCtx, ghost: "away" };
    expect(keydownAction({ ...baseKey, key: "a" }, ctx)).toBe("consume");
    expect(keydownAction({ ...baseKey, key: "x" }, ctx)).toBe("dismiss");
  });

  it("dismisses on Backspace, Delete, and Enter regardless of the ghost", () => {
    const ctx = { ...baseCtx, ghost: "away" };
    expect(keydownAction({ ...baseKey, key: "Backspace" }, ctx)).toBe(
      "dismiss",
    );
    expect(keydownAction({ ...baseKey, key: "Delete" }, ctx)).toBe("dismiss");
    expect(keydownAction({ ...baseKey, key: "Enter" }, ctx)).toBe("dismiss");
  });

  it("dismisses on Escape", () => {
    expect(
      keydownAction(
        { ...baseKey, key: "Escape" },
        { ...baseCtx, ghost: "away" },
      ),
    ).toBe("dismiss");
  });

  it("navigation keys and non-editing Ctrl/Cmd chords 'clear' without counting as a dismissal (T3 review)", () => {
    const ctx = baseCtx;
    for (const key of [
      "ArrowLeft",
      "ArrowUp",
      "ArrowDown",
      "Home",
      "End",
      "PageUp",
      "PageDown",
    ]) {
      expect(keydownAction({ ...baseKey, key }, ctx)).toBe("clear");
    }
    expect(keydownAction({ ...baseKey, key: "c", metaKey: true }, ctx)).toBe(
      "clear",
    );
    expect(keydownAction({ ...baseKey, key: "a", ctrlKey: true }, ctx)).toBe(
      "clear",
    );
    expect(keydownAction({ ...baseKey, key: "1", metaKey: true }, ctx)).toBe(
      "clear",
    );
  });

  // R7 (#80): ⌘Z/Ctrl+Z/redo used to be classified as a dismiss (fighting
  // the browser's own undo stack); it must now clear the stale suggestion
  // and let undo/redo run natively.
  it("undo/redo (Ctrl/Cmd+Z or +Y) clears instead of dismissing", () => {
    const ctx = { ...baseCtx, ghost: "away" };
    expect(keydownAction({ ...baseKey, key: "z", ctrlKey: true }, ctx)).toBe(
      "clear",
    );
    expect(keydownAction({ ...baseKey, key: "z", metaKey: true }, ctx)).toBe(
      "clear",
    );
    expect(
      keydownAction(
        { ...baseKey, key: "z", metaKey: true, shiftKey: true },
        ctx,
      ),
    ).toBe("clear");
    expect(keydownAction({ ...baseKey, key: "y", ctrlKey: true }, ctx)).toBe(
      "clear",
    );
  });

  // R7 (#80): paste/cut's actual content isn't known from the keydown
  // alone — let the native edit happen and decide consume vs. dismiss on
  // the resulting onChange instead of dismissing blind.
  it("paste and cut (Ctrl/Cmd+V / +X) are not swallowed or dismissed on keydown", () => {
    const ctx = { ...baseCtx, ghost: "away" };
    expect(keydownAction({ ...baseKey, key: "v", metaKey: true }, ctx)).toBe(
      "ignore",
    );
    expect(keydownAction({ ...baseKey, key: "x", ctrlKey: true }, ctx)).toBe(
      "ignore",
    );
  });
});

describe("isAtLineEnd", () => {
  it("is true at the end of the document", () => {
    expect(isAtLineEnd("hello", 5)).toBe(true);
  });

  it("is true right before a newline", () => {
    expect(isAtLineEnd("line one\nline two", 8)).toBe(true);
  });

  it("is false mid-line", () => {
    expect(isAtLineEnd("line one\nline two", 4)).toBe(false);
  });

  // R7 (#80) review nit 9: a CRLF-saved lyric must treat the position
  // right before the "\r" of a "\r\n" pair as end-of-line too, not just
  // right before a bare "\n" — previously draft[selectionStart] === "\r"
  // fell through to false here.
  it("is true right before a CRLF pair", () => {
    expect(isAtLineEnd("line one\r\nline two", 8)).toBe(true);
  });

  it("is false mid-line with a CRLF pair later in the draft", () => {
    expect(isAtLineEnd("ab\r\ncd", 1)).toBe(false);
  });
});

describe("ghostBackdropParts", () => {
  function assertRoundTrip(
    draft: string,
    selectionStart: number,
    ghost: string,
  ) {
    const parts = ghostBackdropParts(draft, selectionStart, ghost);
    expect(parts.before + parts.ghost + parts.after).toBe(
      draft.slice(0, selectionStart) + ghost + draft.slice(selectionStart),
    );
    return parts;
  }

  it("splits mid-document", () => {
    const parts = assertRoundTrip("verse one\nverse two", 15, "GHOST");
    expect(parts).toEqual({
      before: "verse one\nverse",
      ghost: "GHOST",
      after: " two",
    });
  });

  it("splits mid-line", () => {
    assertRoundTrip("the quick brown fox", 9, "silver");
  });

  it("splits at the start of the draft", () => {
    assertRoundTrip("hello world", 0, "why ");
  });

  it("splits at the end of the draft", () => {
    assertRoundTrip("hello world", 11, "!");
  });

  it("handles an empty draft", () => {
    assertRoundTrip("", 0, "first line");
  });

  it("handles a multi-line ghost", () => {
    assertRoundTrip("verse one", 9, "\nverse two\nverse three");
  });
});

describe("consumeGhostPrefix", () => {
  it("consumes a matching prefix, shrinking the ghost", () => {
    expect(consumeGhostPrefix("row", "r")).toEqual({
      outcome: "consume",
      remaining: "ow",
    });
    expect(consumeGhostPrefix(" away", " ")).toEqual({
      outcome: "consume",
      remaining: "away",
    });
  });

  it("dismisses on a mismatch", () => {
    expect(consumeGhostPrefix("away", "x")).toEqual({ outcome: "dismiss" });
  });

  it("accepts when the inserted text fully consumes the ghost", () => {
    expect(consumeGhostPrefix("a", "a")).toEqual({ outcome: "accept" });
    expect(consumeGhostPrefix("row", "row")).toEqual({ outcome: "accept" });
  });

  it("dismisses on empty input", () => {
    expect(consumeGhostPrefix("away", "")).toEqual({ outcome: "dismiss" });
  });

  // R7 (#80) review nit 10: a precomposed vs. decomposed form of the same
  // character (e.g. a Hebrew niqqud sequence an IME can commit either way)
  // must still match instead of spuriously dismissing. Built from explicit
  // code points (not a literal accented character in the source) so the
  // two forms stay genuinely different regardless of file normalization.
  it("matches across NFC-equivalent forms instead of dismissing", () => {
    const precomposedE = "\u00e9"; // single precomposed code point
    const decomposedE = "e\u0301"; // "e" + combining acute accent
    expect(consumeGhostPrefix(`${precomposedE}clair`, decomposedE)).toEqual({
      outcome: "consume",
      remaining: "clair",
    });
    expect(consumeGhostPrefix(decomposedE, precomposedE)).toEqual({
      outcome: "accept",
    });
  });
});

describe("caretAnchorAction", () => {
  const base = { anchorStart: 10, newStart: 10, newEnd: 10, suppressed: false };

  it("keeps the ghost when the collapsed caret hasn't moved", () => {
    expect(caretAnchorAction(base)).toBe("keep");
  });

  // R7 (#80) review M3: the bug this fixes — a mouse click (or anything
  // else that moves the collapsed caret without going through a
  // prefix-consume edit or the accept itself) must clear, not keep, so
  // Tab can't later insert the stale suggestion at the wrong place.
  it("clears when the collapsed caret moved to a different offset", () => {
    expect(caretAnchorAction({ ...base, newStart: 0, newEnd: 0 })).toBe(
      "clear",
    );
  });

  it("clears when the selection becomes a range, even at the anchor", () => {
    expect(caretAnchorAction({ ...base, newStart: 10, newEnd: 15 })).toBe(
      "clear",
    );
  });

  // Suppressed for the duration of a prefix-consume edit or the accept
  // itself — their own selection changes must not be mistaken for the
  // writer moving the caret away.
  it("keeps regardless of movement while suppressed", () => {
    expect(
      caretAnchorAction({
        ...base,
        newStart: 11,
        newEnd: 11,
        suppressed: true,
      }),
    ).toBe("keep");
    expect(
      caretAnchorAction({
        ...base,
        newStart: 10,
        newEnd: 20,
        suppressed: true,
      }),
    ).toBe("keep");
  });
});

describe("lyricsCycleDirection", () => {
  const base = {
    altKey: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    code: "",
  };

  it("returns 1 for Alt+BracketRight and -1 for Alt+BracketLeft", () => {
    expect(
      lyricsCycleDirection({ ...base, altKey: true, code: "BracketRight" }),
    ).toBe(1);
    expect(
      lyricsCycleDirection({ ...base, altKey: true, code: "BracketLeft" }),
    ).toBe(-1);
  });

  it("matches on e.code even when e.key is a Mac-US typographic quote", () => {
    // Option+] / Option+[ on a US Mac layout report e.key as a typographic
    // quote, but e.code is still the physical bracket key.
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        code: "BracketRight",
        key: "‘",
      }),
    ).toBe(1);
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        code: "BracketLeft",
        key: "“",
      }),
    ).toBe(-1);
  });

  it("matches on e.code for other layouts producing other characters (e.g. Hebrew)", () => {
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        code: "BracketRight",
        key: "ם",
      }),
    ).toBe(1);
  });

  it("does not trigger for AltGr (ctrlKey + altKey)", () => {
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        ctrlKey: true,
        code: "BracketRight",
      }),
    ).toBe(0);
  });

  it("does not trigger with Shift held", () => {
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        shiftKey: true,
        code: "BracketRight",
      }),
    ).toBe(0);
  });

  it("does not trigger with Meta held", () => {
    expect(
      lyricsCycleDirection({
        ...base,
        altKey: true,
        metaKey: true,
        code: "BracketRight",
      }),
    ).toBe(0);
  });

  it("returns 0 for a non-bracket key even with a bare Alt", () => {
    expect(lyricsCycleDirection({ ...base, altKey: true, code: "KeyA" })).toBe(
      0,
    );
  });

  it("returns 0 without altKey at all", () => {
    expect(lyricsCycleDirection({ ...base, code: "BracketRight" })).toBe(0);
  });
});

describe("cycleShortcutLabel", () => {
  it("shows the Option glyph on Mac and Alt+] elsewhere", () => {
    expect(cycleShortcutLabel(true)).toBe("⌥]");
    expect(cycleShortcutLabel(false)).toBe("Alt+]");
  });
});

describe("candidateAnnouncement", () => {
  it("announces 'N of total' (not the visible slash) plus the shortcut, with a period before it, when there's something to cycle", () => {
    const msg = candidateAnnouncement({
      index: 1,
      total: 3,
      text: "I made my way back home",
      fitHint: null,
      isMac: false,
    });
    expect(msg).toBe(
      "Suggestion 2 of 3: I made my way back home. Alt+] for the next suggestion.",
    );
  });

  it("uses the Mac-spoken shortcut and appends the fit hint sentence", () => {
    const msg = candidateAnnouncement({
      index: 1,
      total: 3,
      text: "I made my way back home",
      fitHint: { rhymeWord: "door", length: "long" },
      isMac: true,
    });
    expect(msg).toBe(
      "Suggestion 2 of 3: I made my way back home. May not rhyme with “door” and may be too long. Option+] for the next suggestion.",
    );
  });

  it("omits the index and the shortcut when there's nothing to cycle (single candidate)", () => {
    const msg = candidateAnnouncement({
      index: 0,
      total: 1,
      text: "I made my way back home",
      fitHint: { rhymeWord: "door" },
      isMac: false,
    });
    expect(msg).toBe(
      "Suggestion: I made my way back home. May not rhyme with “door”.",
    );
  });

  // R5 review nit: never a double period when the text itself already ends
  // with one.
  it("doesn't double the period when the text already ends with one", () => {
    const msg = candidateAnnouncement({
      index: 1,
      total: 3,
      text: "I made my way back home.",
      fitHint: null,
      isMac: false,
    });
    expect(msg).toBe(
      "Suggestion 2 of 3: I made my way back home. Alt+] for the next suggestion.",
    );
  });

  // R5 review nit: the shortcut sentence is only worth announcing the
  // first time a candidate set is shown.
  it("omits the shortcut sentence when includeShortcut is false, even with 2+ candidates", () => {
    const msg = candidateAnnouncement({
      index: 1,
      total: 3,
      text: "I made my way back home",
      fitHint: null,
      isMac: false,
      includeShortcut: false,
    });
    expect(msg).toBe("Suggestion 2 of 3: I made my way back home");
  });
});

describe("rankLineCandidates", () => {
  // M2 (R5 review): the decisions path returns plain-text lines, never
  // JSON, once ai.ts stops leaking the structured "candidates"/"endWord"
  // instruction to its plain-text generator — rankLineCandidates must
  // accept that output exactly like any other candidate list (3-4 plain
  // lines survive unchanged, not sanitized down to "{" or a JSON fragment).
  it("accepts a decisions-path result of 3-4 plain-text lines unchanged (M2)", () => {
    const result = rankLineCandidates(
      [
        "I made my way and chose to roam",
        "I walk these streets alone",
        "Nothing left but a feeling known",
        "I carry a heavy stone",
      ],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "en", rhymeWith: "home" },
      },
    );
    expect(result.candidates.length).toBeGreaterThan(0);
    for (const c of result.candidates) {
      expect(c.text.startsWith("{")).toBe(false);
      expect(c.text).not.toContain('"candidates"');
    }
  });

  it("ranks perfect > slant > none, drops failures, and caps at 3 (English)", () => {
    const result = rankLineCandidates(
      [
        "I turned away into the light", // none (light/home)
        "I walk these streets alone", // slant (alone/home)
        "I made my way and chose to roam", // perfect (roam/home) -- not identical, see M5
        "Nothing left but a feeling known", // slant (known/home)
        "I carry a heavy stone", // slant (stone/home) -- capped out
      ],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "en", rhymeWith: "home" },
      },
    );

    expect(result.fitHint).toBeNull();
    expect(result.candidates.map((c) => c.text)).toEqual([
      "I made my way and chose to roam",
      "I walk these streets alone",
      "Nothing left but a feeling known",
    ]);
    expect(result.candidates.map((c) => c.rhyme)).toEqual([
      "perfect",
      "slant",
      "slant",
    ]);
  });

  // M5 (R5 review): align with #131's Hebrew rhyme rule — a last-letter-only
  // slant no longer passes for Hebrew (only "perfect" does), and a candidate
  // ending in the rhyme target word itself (a rime identique) never counts
  // as rhyming, in EN or HE. Both "אני הולך הביתה" (slant) and "הלילה הזה הוא
  // לילה" (identical to the target) used to pass/rank here and no longer do.
  it("ranks perfect (shared-suffix) rhymes for Hebrew, excluding a now-stricter slant and a rime identique", () => {
    const result = rankLineCandidates(
      [
        "אני אומר תפילה", // perfect (תפילה/לילה, shared -לה suffix)
        "אני הולך הביתה", // was "slant" -- no longer passes for Hebrew (M5)
        "הלילה הזה הוא לילה", // rime identique (לילה/לילה) -- never passes (M5)
        "אני כותב מילה", // perfect (מילה/לילה, shared -לה suffix)
        "אני אומר שלום", // none (שלום/לילה) -- dropped
      ],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "he", rhymeWith: "לילה" },
      },
    );

    expect(result.fitHint).toBeNull();
    expect(result.candidates.map((c) => c.text)).toEqual([
      "אני אומר תפילה",
      "אני כותב מילה",
    ]);
    expect(result.candidates.map((c) => c.rhyme)).toEqual([
      "perfect",
      "perfect",
    ]);
  });

  it("keeps up to 3 best-ranked candidates (not just 1) when every one fails, best-ranked first", () => {
    const result = rankLineCandidates(
      [
        "I turned away into the light", // none, 8 syllables (farther from target)
        "Nothing stays the same at night", // none, 7 syllables (closest to target)
        "I wandered off into the dark", // none, 8 syllables
      ],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "en", rhymeWith: "home", syllables: [6, 6] },
      },
    );

    expect(result.candidates).toHaveLength(3);
    expect(result.candidates[0].text).toBe("Nothing stays the same at night");
    expect(result.candidates[0].rhyme).toBe("none");
    expect(result.fitHint).toEqual({ rhymeWord: "home", length: "long" });
    // Every one of the three also missed both rhyme and length here, so
    // they all share the same hint — the mixed-hints case right below
    // covers candidates that each fail for a DIFFERENT reason.
    expect(
      result.candidates.every((c) =>
        c.fitHint && "rhymeWord" in c.fitHint && "length" in c.fitHint
          ? c.fitHint.rhymeWord === "home" && c.fitHint.length === "long"
          : false,
      ),
    ).toBe(true);
    expect(result.candidates.every((c) => c.passes === false)).toBe(true);
  });

  it("gives each kept-but-failing candidate its OWN fitHint, not the top candidate's", () => {
    const result = rankLineCandidates(
      [
        "Nothing left but a feeling known", // slant rhyme (known/home), 8 syllables -> length-only miss
        "I turned away tonight", // no rhyme (tonight/home), 6 syllables -> rhyme-only miss
        "I wandered off into the dark", // no rhyme, 8 syllables -> both miss
      ],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "en", rhymeWith: "home", syllables: [6, 6] },
      },
    );

    expect(result.candidates.map((c) => c.text)).toEqual([
      "Nothing left but a feeling known",
      "I turned away tonight",
      "I wandered off into the dark",
    ]);
    expect(result.candidates.map((c) => c.fitHint)).toEqual([
      { length: "long" },
      { rhymeWord: "home" },
      { rhymeWord: "home", length: "long" },
    ]);
    // The top-level fitHint mirrors the BEST candidate's, for callers that
    // only care about candidates[0] (e.g. the eval runner).
    expect(result.fitHint).toEqual({ length: "long" });
  });

  it("flags fitHint 'may not rhyme' when only the rhyme target is missed (length ok / unset)", () => {
    const result = rankLineCandidates(["Nothing stays the same at night"], {
      mode: "next_line",
      lyrics: "",
      target: { lang: "en", rhymeWith: "home" },
    });

    expect(result.fitHint).toEqual({ rhymeWord: "home" });
  });

  it("flags fitHint 'may not match the length' when only the syllable target is missed and no rhyme was asked (e.g. alternative)", () => {
    const result = rankLineCandidates(["Nothing stays the same at night"], {
      mode: "alternative",
      lyrics: "",
      target: { lang: "en", syllables: [6, 6] },
    });

    expect(result.fitHint).toEqual({ length: "long" });
  });

  it("flags fitHint 'may not rhyme' for Hebrew too when only the rhyme target is missed", () => {
    const result = rankLineCandidates(["אני אומר שלום"], {
      mode: "next_line",
      lyrics: "",
      target: { lang: "he", rhymeWith: "לילה" },
    });

    expect(result.fitHint).toEqual({ rhymeWord: "לילה" });
  });

  it("dedupes candidates that differ only in case or whitespace", () => {
    const result = rankLineCandidates(
      ["I made my way back home", "I MADE MY WAY   BACK home"],
      {
        mode: "next_line",
        lyrics: "",
        target: { lang: "en", rhymeWith: "home" },
      },
    );
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0].text).toBe("I made my way back home");
  });

  // R5 review nit: the dedupe key also ignores punctuation now.
  it("dedupes candidates that differ only in punctuation", () => {
    const result = rankLineCandidates(["Alone.", "alone", "ALONE!"], {
      mode: "alternative",
      lyrics: "",
      target: { lang: "en" },
    });
    expect(result.candidates).toHaveLength(1);
  });

  // S2 (R5 review): a second punctuation/case probe with a multi-word line,
  // since "Alone."/"alone"/"ALONE!" above is only one word.
  it("dedupes 'Hold on.' / 'hold on!' (multi-word, trailing punctuation + case)", () => {
    const result = rankLineCandidates(["Hold on.", "hold on!"], {
      mode: "alternative",
      lyrics: "",
      target: { lang: "en" },
    });
    expect(result.candidates).toHaveLength(1);
  });

  // S2 (R5 review): the same punctuation-insensitive dedupe for Hebrew —
  // DEDUPE_PUNCTUATION_RE is \p{P}, which strips a trailing period (Po)
  // the same way it strips English punctuation.
  it("dedupes a Hebrew line with and without a trailing period", () => {
    const result = rankLineCandidates(["אני הולך לאט.", "אני הולך לאט"], {
      mode: "alternative",
      lyrics: "",
      target: { lang: "he" },
    });
    expect(result.candidates).toHaveLength(1);
  });

  // R5 review blocker 1 (#125 regression): a completion candidate that
  // echoes text the writer already has after the cursor must be trimmed
  // before ranking, not inserted verbatim as a duplicate.
  describe("completion: trims an echoed after-cursor tail before ranking", () => {
    it("trims the exact repro — cursor before ' tonight', reply echoes it back", () => {
      const result = rankLineCandidates([" home alone tonight"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: " tonight",
        lyrics: "",
        target: { lang: "en" },
      });
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0].text).toBe(" home alone");
    });

    it("drops a candidate that becomes empty once the echoed tail is trimmed", () => {
      const result = rankLineCandidates([" tonight", " home alone"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: " tonight",
        lyrics: "",
        target: { lang: "en" },
      });
      expect(result.candidates.map((c) => c.text)).toEqual([" home alone"]);
    });

    it("leaves a candidate untouched when there's no after-cursor text", () => {
      const result = rankLineCandidates([" home alone"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: "",
        lyrics: "",
        target: { lang: "en" },
      });
      expect(result.candidates[0].text).toBe(" home alone");
    });

    it("only applies to completion mode, not next_line/alternative", () => {
      const result = rankLineCandidates(["I walked home tonight"], {
        mode: "next_line",
        textAfterCursor: " tonight",
        lyrics: "",
        target: { lang: "en" },
      });
      // A whole-line mode's candidate is never trimmed against
      // textAfterCursor — it isn't a continuation of anything.
      expect(result.candidates[0].text).toBe("I walked home tonight");
    });
  });

  // R5 review blocker 2: completion candidates are scored (rhyme/end word)
  // on the resulting WHOLE line, not the bare fragment — the real end word
  // can live in the after-cursor text.
  describe("completion: rhyme is judged on the joined whole line", () => {
    it("mid-word completion rhymes on the reconstructed word, not the fragment", () => {
      // prev line ends "...phone"; current line before cursor: "I sat there all alo"
      const result = rankLineCandidates(
        ["ne", "ne by the door", " and floor"],
        {
          mode: "completion",
          textBeforeCursor: "I sat there all alo",
          textAfterCursor: "",
          lyrics: "",
          target: { lang: "en", rhymeWith: "phone" },
        },
      );
      // 'ne' -> "...all alone" perfectly rhymes with "phone" and must win;
      // ' and floor' -> "...all alo and floor" (ends "floor") must not.
      expect(result.candidates[0].text).toBe("ne");
      expect(result.candidates[0].rhyme).toBe("perfect");
      expect(result.candidates.map((c) => c.text)).not.toContain(" and floor");
    });

    it("after-cursor text fixes the line's end word, so rhyme is skipped rather than scored against it (R5 review nit 1)", () => {
      // Cursor sits before " tonight". The line's real end word is
      // "tonight", not the candidate's own last word ("alone") — but
      // "tonight" was never something THIS candidate produced, so it gets
      // no rhyme credit (or blame) either way: rhyme is "none" and
      // rhymeOk is vacuously true, even though "tonight" would in fact
      // perfectly rhyme with "night".
      const result = rankLineCandidates([" home alone"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: " tonight",
        lyrics: "",
        target: { lang: "en", rhymeWith: "night" },
      });
      expect(result.candidates[0].rhyme).toBe("none");
      expect(result.candidates[0].passes).toBe(true);
      expect(result.candidates[0].fitHint).toBeNull();
    });

    it("a plain word-boundary join (no mid-word glue) still scores the joined line", () => {
      // M5 (R5 review): the rhyme target is "dome", not "home" — a candidate
      // ending in the target word itself (a rime identique) never counts as
      // rhyming, so this has to be a genuinely different word to test the
      // join itself rather than that guard.
      const result = rankLineCandidates(["home"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: "",
        lyrics: "",
        target: { lang: "en", rhymeWith: "dome" },
      });
      expect(result.candidates[0].rhyme).toBe("perfect");
    });

    it("Hebrew: the real end word after a mid-word Hebrew completion is scored", () => {
      // "שלו" + "ם" (a final-form letter) glues into "שלום" — rhymes with
      // "חלום", but only once joined; the bare fragment "ם" alone doesn't.
      const result = rankLineCandidates(["ם"], {
        mode: "completion",
        textBeforeCursor: "הלכתי לישון וחלמתי שלו",
        textAfterCursor: "",
        lyrics: "",
        target: { lang: "he", rhymeWith: "חלום" },
      });
      expect(result.candidates[0].text).toBe("ם");
      expect(result.candidates[0].rhyme).toBe("perfect");
      // R5 review should-fix 2: syllables are counted on the joined whole
      // line ("הלכתי לישון וחלמתי שלום", 11) too, not the bare fragment
      // "ם" alone (1) — the same fragment-vs-joined-line gap as English.
      expect(result.candidates[0].syllables).toBe(11);
    });
  });

  // R5 review should-fix 1+2: computeCandidateTarget now hands completion
  // the FULL-LINE syllable range (not a remaining budget), and
  // rankLineCandidates scores candidates' syllables on the joined whole
  // line to match — before this fix the two were comparing different
  // units (a remaining budget vs. a bare-fragment count), which both
  // over- and under-counted depending on where the cursor sat.
  describe("completion: syllables are scored on the joined whole line, not the bare fragment", () => {
    it("mid-word: 'ne' completing 'alo' is scored on the whole line (6), not the fragment (1)", () => {
      // prev line ends "...phone" (AABB), current line before cursor:
      // "I sat there all alo". Full-line target [4,7] brackets the
      // 6-syllable finished line "I sat there all alone".
      const result = rankLineCandidates(["ne", "ne by the door", " and cold"], {
        mode: "completion",
        textBeforeCursor: "I sat there all alo",
        textAfterCursor: "",
        lyrics: "",
        target: { lang: "en", rhymeWith: "phone", syllables: [4, 7] },
      });
      // 'ne' -> "I sat there all alone": perfect rhyme (phone/alone) and
      // in range, so it's the only passing candidate.
      expect(result.candidates.map((c) => c.text)).toEqual(["ne"]);
      expect(result.candidates[0].rhyme).toBe("perfect");
      // The fragment "ne" alone is 1 syllable; the prefix "I sat there
      // all alo" is 5 by a naive per-piece count. Neither of those (nor
      // any sum of them) is what gets compared to the target — only the
      // whole joined line's count (6) is.
      expect(result.candidates[0].syllables).toBe(6);
      // 'ne by the door' -> "...all alone by the door" (door/phone: no
      // rhyme) and ' and cold' -> "...all alo and cold" (a dangling,
      // unfinished "alo" ahead of "cold" — see the mid-word dangling-
      // fragment describe block below) must not win.
      expect(result.candidates.map((c) => c.text)).not.toContain(
        "ne by the door",
      );
      expect(result.candidates.map((c) => c.text)).not.toContain(" and cold");
    });

    it("after-cursor: budgets against the FULL line, catching an over-length candidate the fragment-only budget let through", () => {
      // Line "I walked | alone" — cursor sits before " alone". A
      // full-line target of [5,8] is what nextLineTargets would give a
      // ~6-syllable reference line a couple syllables either side of.
      const result = rankLineCandidates([" home", " along the dusty road"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: " alone",
        lyrics: "",
        target: { lang: "en", syllables: [5, 8] },
      });
      // " home" -> "I walked home alone" = 5 syllables, in range.
      // " along the dusty road" -> "I walked along the dusty road alone"
      // = 10 syllables, over the full-line max of 8 — the fragment
      // " along the dusty road" alone is only 6 syllables, which the old
      // fragment-only count would have let through against a remaining
      // budget that ignored the already-typed " alone".
      expect(result.candidates.map((c) => c.text)).toEqual([" home"]);
      expect(result.candidates[0].syllables).toBe(5);
    });

    it("word boundary, nothing after the cursor: unchanged regression case", () => {
      // M5 (R5 review): "dome", not "home" — a candidate ending in the
      // rhyme target word itself must not count as rhyming.
      const result = rankLineCandidates(["home"], {
        mode: "completion",
        textBeforeCursor: "I walked",
        textAfterCursor: "",
        lyrics: "",
        target: { lang: "en", rhymeWith: "dome", syllables: [2, 4] },
      });
      expect(result.candidates[0].rhyme).toBe("perfect");
      // "I walked" + "home" joins as "I walked home" (3 syllables) —
      // still correct now that the completion target is a full-line
      // range instead of a remaining budget: with nothing typed after
      // the cursor and the join starting at a word boundary, the full
      // line IS exactly prefix + candidate, so this case never actually
      // depended on the old remaining-budget math either.
      expect(result.candidates[0].syllables).toBe(3);
      expect(result.candidates[0].passes).toBe(true);
    });
  });

  // R5 review nit 1: the line's end word is already fixed by typed text
  // after the cursor — the model had no say in it, so rhyme isn't a fair
  // criterion for THIS candidate and shouldn't be ranked on either.
  describe("completion: rhyme is skipped when the end word is already typed after the cursor", () => {
    it("every candidate is spared 'may not rhyme'; a too-long one only gets 'may not match the length'", () => {
      const result = rankLineCandidates(
        [" along the dusty road", " down the winding road"],
        {
          mode: "completion",
          textBeforeCursor: "I walked",
          textAfterCursor: " alone",
          lyrics: "",
          // Neither candidate's real end word ("road") rhymes with
          // "pizza" at all — without the skip, both would ALSO fail
          // rhyme and get "may not fit the line" instead.
          target: { lang: "en", rhymeWith: "pizza", syllables: [5, 8] },
        },
      );
      expect(result.candidates.length).toBeGreaterThan(0);
      for (const c of result.candidates) {
        expect(c.fitHint?.rhymeWord).toBeUndefined();
        expect(c.fitHint).toEqual({ length: "long" });
      }
    });
  });

  // R5 review nit 2: mid-word cursor where the candidate starts a NEW word
  // instead of completing the one the cursor split — the line is left with
  // a truncated, dangling fragment ("alo") ahead of the candidate's word,
  // so crediting that word's rhyme as if "alo" flowed into it is wrong.
  describe("completion: a mid-word candidate that doesn't complete the split word gets no rhyme credit", () => {
    it("' and cold' after 'alo' no longer slant-rhymes with 'phone'", () => {
      const result = rankLineCandidates([" and cold"], {
        mode: "completion",
        textBeforeCursor: "I sat there all alo",
        textAfterCursor: "",
        lyrics: "",
        // "cold" slant-rhymes with "phone" on its own — the bug this nit
        // fixes is crediting that match even though "alo and cold" never
        // forms a coherent line (compare to the "ne"/"alone" candidate in
        // the describe block above, which DOES complete "alo" and is
        // scored normally).
        target: { lang: "en", rhymeWith: "phone" },
      });
      expect(result.candidates[0].rhyme).toBe("none");
      expect(result.candidates[0].fitHint).toEqual({ rhymeWord: "phone" });
    });
  });

  it("drops a candidate that's a verbatim copy of an existing lyric line", () => {
    const lyrics = "I made my way back home\n";
    const result = rankLineCandidates(
      ["I made my way back home", "I walk these streets alone"],
      {
        mode: "next_line",
        lyrics,
        target: { lang: "en", rhymeWith: "home" },
      },
    );
    expect(result.candidates.map((c) => c.text)).toEqual([
      "I walk these streets alone",
    ]);
  });

  it("returns no candidates when every raw candidate sanitizes to nothing", () => {
    const result = rankLineCandidates(["```", "   "], {
      mode: "next_line",
      lyrics: "",
      target: { lang: "en" },
    });
    expect(result.candidates).toEqual([]);
    expect(result.fitHint).toBeNull();
  });
});

// S7 (R5 review): the structured hint plus its pure plain-text formatter —
// long vs short, naming the target word, and combining both sensibly.
describe("computeLineFitHint", () => {
  it("rhyme-only: sets rhymeWord, no length", () => {
    expect(
      computeLineFitHint({
        rhymeOk: false,
        syllableOk: true,
        rhymeWith: "door",
        syllables: 6,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ rhymeWord: "door" });
  });

  it("long-only: sets length 'long', no rhymeWord (rhyme ok or not asked)", () => {
    expect(
      computeLineFitHint({
        rhymeOk: true,
        syllableOk: false,
        rhymeWith: "door",
        syllables: 9,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ length: "long" });
    // alternative: no rhyme target at all — never a rhymeWord.
    expect(
      computeLineFitHint({
        rhymeOk: true,
        syllableOk: false,
        syllables: 9,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ length: "long" });
  });

  it("short-only: sets length 'short'", () => {
    expect(
      computeLineFitHint({
        rhymeOk: true,
        syllableOk: false,
        syllables: 3,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ length: "short" });
  });

  it("both, long: rhymeWord and length 'long' together", () => {
    expect(
      computeLineFitHint({
        rhymeOk: false,
        syllableOk: false,
        rhymeWith: "door",
        syllables: 9,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ rhymeWord: "door", length: "long" });
  });

  it("both, short: rhymeWord and length 'short' together", () => {
    expect(
      computeLineFitHint({
        rhymeOk: false,
        syllableOk: false,
        rhymeWith: "door",
        syllables: 3,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ rhymeWord: "door", length: "short" });
  });

  it("alternative mode (no rhyme target): never sets rhymeWord even when rhymeOk is false", () => {
    // Can't actually happen (rhymeOk is vacuously true with no target), but
    // the hint must still never name a rhyme word that wasn't given.
    expect(
      computeLineFitHint({
        rhymeOk: false,
        syllableOk: false,
        syllables: 9,
        syllableTarget: [5, 7],
      }),
    ).toEqual({ length: "long" });
  });

  it("returns null when nothing was actually missed", () => {
    expect(
      computeLineFitHint({
        rhymeOk: true,
        syllableOk: true,
        rhymeWith: "door",
        syllables: 6,
        syllableTarget: [5, 7],
      }),
    ).toBeNull();
  });
});

describe("formatFitHint", () => {
  it("formats rhyme-only with the target word in curly quotes", () => {
    expect(formatFitHint({ rhymeWord: "door" })).toBe(
      "may not rhyme with “door”",
    );
  });

  it("formats long/short on their own", () => {
    expect(formatFitHint({ length: "long" })).toBe("may be too long");
    expect(formatFitHint({ length: "short" })).toBe("may be too short");
  });

  it("combines rhyme and length into one sentence", () => {
    expect(formatFitHint({ rhymeWord: "door", length: "long" })).toBe(
      "may not rhyme with “door” and may be too long",
    );
    expect(formatFitHint({ rhymeWord: "door", length: "short" })).toBe(
      "may not rhyme with “door” and may be too short",
    );
  });

  it("a Hebrew target word produces a plain string with no <bdi> markup (the overlay adds that itself)", () => {
    const out = formatFitHint({ rhymeWord: "לילה" });
    expect(out).toBe("may not rhyme with “לילה”");
    expect(out).not.toContain("<bdi>");
  });
});

describe("computeCandidateTarget", () => {
  const baseInput = {
    lyrics: "",
    currentLine: "",
    textBeforeCursor: "",
    selectionStart: 0,
    selectionEnd: 0,
    title: "Song",
    bpm: null,
    key: null,
    timeSignature: null,
    globalProfile: null,
    projectProfile: null,
    recentAccepted: [],
    songContext: null,
  };

  it("next_line: uses nextLineTargets' rhyme and syllable range directly", () => {
    const lyrics =
      "[Verse]\nI walked down the empty road\nSearching for a sign";
    const target = computeCandidateTarget({
      ...baseInput,
      mode: "next_line",
      lyrics,
      currentLine: "Searching for a sign",
      selectionStart: lyrics.length,
    });
    expect(target.lang).toBe("en");
    // AABB hasn't closed yet with only 2 lines and no rhyme between them —
    // free verse so far, so no hard rhyme target; just confirm the shape.
    expect(target.syllables).toBeDefined();
  });

  it("alternative: syllable range is the cleaned line's count ± 2, no rhyme target", () => {
    const target = computeCandidateTarget({
      ...baseInput,
      mode: "alternative",
      currentLine: "I walk alone tonight",
      selectionStart: 0,
      selectionEnd: "I walk alone tonight".length,
    });
    expect(target.rhymeWith).toBeUndefined();
    expect(target.syllables).toBeDefined();
  });

  it("completion: uses the FULL-LINE syllable range, not a remaining budget (R5 review should-fix 1)", () => {
    // A finished previous line gives nextLineTargets a full-line syllable
    // range; completion's candidate target is now that SAME range — it no
    // longer shrinks by what's already typed ("I walk"), since
    // rankLineCandidates scores the joined whole line against it, not the
    // bare fragment.
    const lyrics = "I walked a long and winding road\nI walk";
    const target = computeCandidateTarget({
      ...baseInput,
      mode: "completion",
      lyrics,
      currentLine: "I walk",
      textBeforeCursor: "I walk",
      selectionStart: lyrics.length,
    });
    expect(target.lang).toBe("en");
    // Reference line "I walked a long and winding road" is 8 syllables ->
    // the same [6,10] range next_line would get for this draft, untouched
    // by the 2-syllable prefix "I walk".
    expect(target.syllables).toEqual([6, 10]);
  });
});

describe("buildLyricsCandidatesPrompt", () => {
  it("appends a candidates instruction (count + endWord/intendedRhyme) to the system prompt", () => {
    const { system, prompt } = buildLyricsCandidatesPrompt(
      {
        lyrics: "",
        currentLine: "",
        textBeforeCursor: "",
        selectionStart: 0,
        selectionEnd: 0,
        title: "Song",
        bpm: null,
        key: null,
        timeSignature: null,
        globalProfile: null,
        projectProfile: null,
        recentAccepted: [],
        songContext: null,
        mode: "next_line",
      },
      3,
    );
    expect(system).toContain("exactly 3");
    expect(system).toContain("endWord");
    expect(system).toContain("intendedRhyme");
    // The underlying single-line prompt is unchanged/reused, not duplicated.
    expect(prompt.length).toBeGreaterThan(0);
  });

  it("uses the Hebrew instruction when the input is Hebrew", () => {
    const { system } = buildLyricsCandidatesPrompt({
      lyrics: "אני הולך לבד",
      currentLine: "",
      textBeforeCursor: "",
      selectionStart: 0,
      selectionEnd: 0,
      title: "שיר",
      bpm: null,
      key: null,
      timeSignature: null,
      globalProfile: null,
      projectProfile: null,
      recentAccepted: [],
      songContext: null,
      mode: "next_line",
    });
    expect(system).toContain("endWord");
    expect(system).toContain("מועמדות");
  });
});

// R7 (#80): the ghost must be a SOLID colour at >= 4.5:1 (WCAG AA, 12.5px)
// on both --bg-0 and --bg-1 — the shipped `var(--accent)` at opacity 0.4
// (~2.08:1 / ~2.10:1) failed this. WCAG relative-luminance/contrast math is
// self-contained here: it's a one-off check of a design token, not
// something any runtime code needs to compute.
// Deviation from the spec's literal #c25e36 (75% accent/bg-0 mix): that
// hex is 4.66:1 on --bg-0 as the spec states, but only 4.44:1 on --bg-1 —
// short of the spec's own "floor: >= 4.5:1 on both" (§4.7). Bumped to a
// 76% mix (#c45f37), which clears 4.5:1 on both backgrounds.
describe("ghost text contrast (--ghost-text token)", () => {
  const GHOST_TEXT = "#c45f37";
  const BG_0 = "#0a0a0b";
  const BG_1 = "#111114";

  function srgbChannelToLinear(channel: number): number {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function relativeLuminance(hex: string): number {
    const n = parseInt(hex.slice(1), 16);
    const r = srgbChannelToLinear((n >> 16) & 0xff);
    const g = srgbChannelToLinear((n >> 8) & 0xff);
    const b = srgbChannelToLinear(n & 0xff);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  function contrastRatio(hexA: string, hexB: string): number {
    const lA = relativeLuminance(hexA);
    const lB = relativeLuminance(hexB);
    const lighter = Math.max(lA, lB);
    const darker = Math.min(lA, lB);
    return (lighter + 0.05) / (darker + 0.05);
  }

  it("meets the >= 4.5:1 floor on --bg-0", () => {
    expect(contrastRatio(GHOST_TEXT, BG_0)).toBeGreaterThanOrEqual(4.5);
  });

  it("meets the >= 4.5:1 floor on --bg-1", () => {
    expect(contrastRatio(GHOST_TEXT, BG_1)).toBeGreaterThanOrEqual(4.5);
  });

  it("is well clear of the old accent-at-0.4-opacity colour (~2.08:1)", () => {
    expect(contrastRatio(GHOST_TEXT, BG_0)).toBeGreaterThan(2.08);
  });
});

describe("caretAnchorAction — caret moves caused by edits", () => {
  it("keeps the ghost when the caret moved because the value changed (prefix consume / paste / IME)", () => {
    expect(
      caretAnchorAction({
        anchorStart: 10,
        newStart: 11,
        newEnd: 11,
        suppressed: false,
        valueChanged: true,
      }),
    ).toBe("keep");
  });

  it("still clears a collapsed caret move on an unchanged value", () => {
    expect(
      caretAnchorAction({
        anchorStart: 10,
        newStart: 4,
        newEnd: 4,
        suppressed: false,
        valueChanged: false,
      }),
    ).toBe("clear");
  });
});
