// R7 (#80): textarea-insertion helpers, factored out of LyricsTab.tsx so
// they're importable without the rest of that component's DB/Tauri
// dependency graph — this module touches nothing but the textarea object
// it's given, so it's safe to unit test directly against a fake textarea
// in this repo's jsdom-less vitest.

// R7 (#80) §4.5/review SF6: insert through the textarea's native undo
// stack — document.execCommand("insertText", ...) participates in the
// browser's own undo as one step, unlike a React value replace. Falls
// back to setRangeText + a manually dispatched "input" event (picked up
// by React's onChange the same way) whenever execCommand didn't actually
// insert anything — some embedders/older WebViews can return `true` from
// execCommand without mutating `value` at all, so the real signal is
// whether `value` changed, not the return value. Returns whether the text
// was actually inserted, so callers never report — and the overlay never
// logs — an "accepted" outcome for text that didn't land.
export function insertAtSelection(
  ta: HTMLTextAreaElement,
  text: string,
): boolean {
  const before = ta.value;
  if (
    typeof document !== "undefined" &&
    typeof document.execCommand === "function"
  ) {
    document.execCommand("insertText", false, text);
    if (ta.value !== before) return true;
  }
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  ta.setRangeText(text, start, end, "end");
  // InputEvent doesn't exist outside a real DOM (e.g. this repo's jsdom-
  // less vitest, exercising this helper against a fake textarea) — every
  // real browser/WebView has it, so skipping the dispatch there is a
  // no-op, not a behavior change.
  if (typeof InputEvent !== "undefined") {
    ta.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        data: text,
        inputType: "insertText",
      }),
    );
  }
  return ta.value !== before;
}

// R7 (#80) §4.4: what the textarea's onChange diffs against to decide
// consume vs. dismiss for ordinary typing/paste — the text inserted at
// the previous (collapsed) caret, or null when this edit wasn't a plain
// insertion there (a deletion, a replaced selection, a forward-delete, a
// cut, ...), which the caller (LyricsTab's onChange) treats as "nothing
// to consume" — review SF4: a null diff dismisses the ghost rather than
// leaving it stale.
export function insertedTextSinceLastEdit(
  prevValue: string,
  prevSelectionStart: number,
  nextValue: string,
  nextSelectionStart: number,
): string | null {
  const insertedLength = nextSelectionStart - prevSelectionStart;
  if (insertedLength <= 0) return null;
  if (nextValue.length - prevValue.length !== insertedLength) return null;
  if (
    nextValue.slice(0, prevSelectionStart) !==
    prevValue.slice(0, prevSelectionStart)
  ) {
    return null;
  }
  if (
    nextValue.slice(nextSelectionStart) !== prevValue.slice(prevSelectionStart)
  ) {
    return null;
  }
  return nextValue.slice(prevSelectionStart, nextSelectionStart);
}
