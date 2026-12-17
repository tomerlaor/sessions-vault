import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// R7 (#80) review nit 2 / M2: LyricsAiOverlay is gated behind async state
// (AI config, consent, provider) that only ever resolves inside effects,
// which don't run under react-dom/server's renderToStaticMarkup — a
// default-state SSR render of the real component never reaches the inline
// backdrop at all. Reading the source (the same technique
// tests/brand-icons.test.ts uses for the titlebar markup) exercises the
// actual JSX attributes directly instead.
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const overlaySource = readFileSync(
  join(repoRoot, "src/components/detail/tabs/LyricsAiOverlay.tsx"),
  "utf-8",
);
const appCss = readFileSync(join(repoRoot, "src/styles/app.css"), "utf-8");

// Grabs the inline-mode backdrop container — the outer absolutely
// positioned, zero-inset div that wraps the before/ghost/after runs and
// the loading mark (LyricsAiOverlay.tsx, just after
// `{cfg.mode === "inline" && (`).
function extractBackdropContainer(source: string): string {
  const marker = 'cfg.mode === "inline" && (';
  const start = source.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const divStart = source.indexOf("<div", start);
  const divEnd = source.indexOf(">", divStart) + 1;
  return source.slice(divStart, divEnd);
}

describe("LyricsAiOverlay backdrop markup", () => {
  it("the inline backdrop container is aria-hidden", () => {
    const container = extractBackdropContainer(overlaySource);
    expect(container).toContain('aria-hidden="true"');
  });

  // R7 (#80) review M1: the backdrop became the visible lyric-text layer
  // (the textarea's own text goes transparent) — before/after must paint
  // in the normal text colour, not transparent, or the following text
  // would be invisible instead of merely not pushed aside.
  it("paints the backdrop's own text in the normal lyric colour, not transparent", () => {
    const start = overlaySource.indexOf("...mirrorStyle,");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = overlaySource.slice(start, start + 700);
    expect(block).toMatch(
      /color: (composing \? "transparent" : )?"var\(--text-0\)"/,
    );
    expect(block).not.toContain('color: "transparent"');
  });

  // R7 (#80) review M2: the loading anchor needs a real line box (a
  // zero-width child with lineHeight: "inherit") and insetInlineStart
  // instead of left, so the mark sits on the caret's line in both LTR and
  // RTL instead of one line below it.
  it("the loading anchor has a line box and uses insetInlineStart, not left", () => {
    const start = overlaySource.indexOf("lyrics-ghost-loading");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = overlaySource.slice(start - 400, start + 200);
    expect(block).toContain('lineHeight: "inherit"');
    expect(block).toContain("insetInlineStart: 0");
    expect(block).not.toMatch(/[^A-Za-z]left:\s*0/);
  });

  // R7 (#80) review nit 3: fullGhostText keeps the join space for a
  // leading-space suggestion — trimmed for the live announcement only, so
  // it doesn't read as a double space ("Suggestion:  in...").
  it("trims the live announcement's suggestion text", () => {
    expect(overlaySource).toContain("text: fullGhostText.trim()");
  });
});

describe("lyrics ghost-loading CSS (app.css)", () => {
  it("the loading mark animation does not loop", () => {
    const start = appCss.indexOf(".lyrics-ghost-loading {");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = appCss.slice(start, start + 200);
    expect(block).not.toMatch(/infinite/);
  });

  // R7 (#80) review M1: a native range selection must keep the lyrics
  // readable even though the textarea's own text is transparent.
  it("gives the lyrics textarea a readable ::selection", () => {
    const start = appCss.indexOf(".lyrics-caret-textarea::selection");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = appCss.slice(start, start + 150);
    expect(block).toContain("color: var(--text-0)");
  });
});
