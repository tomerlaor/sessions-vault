import { describe, it, expect, afterEach } from "vitest";
import {
  insertAtSelection,
  insertedTextSinceLastEdit,
} from "../src/lib/lyrics-insert";

// A minimal stand-in for HTMLTextAreaElement — this repo's vitest runs in
// a plain node environment (no jsdom/happy-dom), so insertAtSelection is
// exercised against a fake object implementing just the bits it touches.
function makeFakeTextarea(
  value: string,
  selectionStart: number,
  selectionEnd = selectionStart,
) {
  const ta = {
    value,
    selectionStart,
    selectionEnd,
    setRangeText(
      text: string,
      start: number,
      end: number,
      mode?: "end" | "start" | "select" | "preserve",
    ) {
      ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
      if (mode === "end") {
        ta.selectionStart = ta.selectionEnd = start + text.length;
      }
    },
    dispatchEvent() {
      return true;
    },
  };
  return ta as unknown as HTMLTextAreaElement;
}

describe("insertAtSelection", () => {
  afterEach(() => {
    delete (globalThis as { document?: unknown }).document;
  });

  // No `document` global at all in this test environment — the same path
  // a real browser takes whenever execCommand is unavailable.
  it("falls back to setRangeText when there's no document.execCommand, and reports success", () => {
    const ta = makeFakeTextarea("hello world", 5, 5);
    expect(insertAtSelection(ta, " there")).toBe(true);
    expect(ta.value).toBe("hello there world");
  });

  // R7 (#80) review SF6: the bug this fixes — some embedders/older
  // WebViews can return `true` from execCommand("insertText", ...)
  // without actually mutating the textarea's value. insertAtSelection
  // must not trust that return value; it must fall through to the
  // setRangeText fallback and still get the text in.
  it("does not trust execCommand's return value — falls through to setRangeText if the value didn't actually change", () => {
    const ta = makeFakeTextarea("hello world", 5, 5);
    (globalThis as { document?: unknown }).document = {
      execCommand: () => true, // claims success, never touches ta.value
    };
    expect(insertAtSelection(ta, " there")).toBe(true);
    expect(ta.value).toBe("hello there world");
  });

  it("trusts execCommand when it actually changes the value, and does not also run the fallback", () => {
    const ta = makeFakeTextarea("hello world", 5, 5);
    let fallbackCalls = 0;
    const realSetRangeText = (
      ta as unknown as { setRangeText: typeof ta.setRangeText }
    ).setRangeText.bind(ta);
    (ta as unknown as { setRangeText: typeof ta.setRangeText }).setRangeText = (
      ...args: Parameters<typeof ta.setRangeText>
    ) => {
      fallbackCalls++;
      return realSetRangeText(...args);
    };
    (globalThis as { document?: unknown }).document = {
      execCommand: () => {
        realSetRangeText(" there", 5, 5, "end");
        return true;
      },
    };
    expect(insertAtSelection(ta, " there")).toBe(true);
    expect(ta.value).toBe("hello there world");
    expect(fallbackCalls).toBe(0);
  });

  // Nothing landed by either path — e.g. an empty insert — must report
  // false so the caller (the overlay's accept) never logs an "accepted"
  // outcome for text that didn't actually get inserted.
  it("reports false when nothing was actually inserted", () => {
    const ta = makeFakeTextarea("hello world", 5, 5);
    expect(insertAtSelection(ta, "")).toBe(false);
    expect(ta.value).toBe("hello world");
  });
});

describe("insertedTextSinceLastEdit", () => {
  it("returns the inserted text for a plain insertion at the prior caret", () => {
    expect(
      insertedTextSinceLastEdit("hello world", 5, "hello there world", 11),
    ).toBe(" there");
  });

  // R7 (#80) review SF4: a forward-delete leaves the caret where it was —
  // insertedLength <= 0, so there is nothing to consume against.
  it("returns null for a forward-delete", () => {
    expect(insertedTextSinceLastEdit("hello world", 5, "hello orld", 5)).toBe(
      null,
    );
  });

  // A cut removing a selected range: the caret collapses to the range's
  // start, so insertedLength is 0 or negative, same as a forward-delete.
  it("returns null for a cut that removes a selected range", () => {
    expect(insertedTextSinceLastEdit("hello world", 0, "world", 0)).toBe(null);
  });

  // Typing over an existing selection: the caret DOES advance (by the
  // typed character's length), but the value shrank by more than that —
  // the length-delta check catches this subtler non-insertion case.
  it("returns null when typing replaces an existing selection", () => {
    expect(insertedTextSinceLastEdit("hello world", 6, "hello X", 7)).toBe(
      null,
    );
  });
});
