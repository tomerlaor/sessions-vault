// Overlay-level coverage for T3 (#91) without a React harness: the overlay's
// outcome wiring is the pure OutcomeSession, so these tests drive the same
// transitions (clear, present, accept, dismiss, tag, unmount) the component
// performs, and check what would reach recordAiOutcome and with which store
// handle.
import { describe, it, expect } from "vitest";
import { OutcomeSession } from "../src/lib/ai-trace/outcomes";
import { keydownAction } from "../src/lib/lyrics-ai";
import type { OutcomeRecord, TraceStore } from "../src/lib/ai-trace/types";

function setup() {
  const writes: { record: OutcomeRecord; store: TraceStore | undefined }[] = [];
  let now = 0;
  const session = new OutcomeSession(
    (record, store) => writes.push({ record, store }),
    () => now,
  );
  return {
    session,
    writes,
    advance: (ms: number) => {
      now += ms;
    },
    outcomes: () =>
      writes.map((w) => `${w.record.suggestionId}=${w.record.outcome}`),
  };
}

const store = (name: string) => ({ name }) as unknown as TraceStore;

describe("OutcomeSession (overlay wiring)", () => {
  it("stale-span repro: next_word span A, then next_line candidates (span B), then Tab accepts B:index — never A:0", () => {
    const { session, outcomes } = setup();
    session.present({
      spanId: "A",
      count: 3,
      surface: "next_word",
      feedbackMode: "minimal",
    });
    // next_line request starts: the overlay clears what it shows.
    session.clear();
    expect(session.activeSpanId).toBeNull();
    // ...and while loading, Tab finds no active span, so it records nothing.
    session.accept(session.activeSpanId, 0);
    expect(outcomes()).toEqual([
      "A:0=superseded",
      "A:1=superseded",
      "A:2=superseded",
    ]);

    session.present({
      spanId: "B",
      count: 3,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.accept(session.activeSpanId, 2); // cycled to the third candidate
    expect(outcomes().slice(3).sort()).toEqual([
      "B:0=not_chosen",
      "B:1=not_chosen",
      "B:2=accepted",
    ]);
    expect(outcomes()).not.toContain("A:0=accepted");
  });

  it("an empty/aborted follow-up clears the active span too, so a stale Tab cannot accept the old batch", () => {
    const { session, outcomes } = setup();
    session.present({
      spanId: "A",
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.clear(); // request start / empty result
    session.accept(session.activeSpanId, 0);
    expect(outcomes()).toEqual(["A:0=superseded"]);
  });

  it("line candidates: every ranked candidate is shown, accept uses the cycled index, siblings are not_chosen", () => {
    const { session, writes, advance } = setup();
    session.present({
      spanId: "L",
      store: store("s1"),
      count: 3,
      surface: "ghost",
      feedbackMode: "minimal",
      trigger: "debounce",
    });
    advance(700);
    session.accept(session.activeSpanId, 1);
    const byId = new Map(writes.map((w) => [w.record.suggestionId, w.record]));
    expect(byId.get("L:1")).toMatchObject({
      outcome: "accepted",
      latencyToDecisionMs: 700,
      surface: "ghost",
      trigger: "debounce",
      feedbackMode: "minimal",
    });
    expect(byId.get("L:0")).toMatchObject({
      outcome: "not_chosen",
      latencyToDecisionMs: null,
    });
    expect(byId.get("L:2")).toMatchObject({
      outcome: "not_chosen",
      latencyToDecisionMs: null,
    });
  });

  it("cycling does not log anything (no dismissal for Alt+] / Alt+[ / CapsLock): those keys never reach dismiss", () => {
    const base = {
      code: "",
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    };
    const { session, writes } = setup();
    session.present({
      spanId: "L",
      count: 3,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    const actions = [
      keydownAction(
        { ...base, key: "CapsLock" },
        { hasSuggestion: true, cycled: false },
      ),
      keydownAction(
        { ...base, key: "Alt", altKey: true },
        { hasSuggestion: true, cycled: false },
      ),
      keydownAction(
        { ...base, key: "]", code: "BracketRight", altKey: true },
        { hasSuggestion: true, cycled: true },
      ),
      keydownAction(
        { ...base, key: "[", code: "BracketLeft", altKey: true },
        { hasSuggestion: true, cycled: true },
      ),
      keydownAction(
        { ...base, key: "]", code: "BracketRight", altKey: true },
        { hasSuggestion: true, cycled: false },
      ),
    ];
    // LyricsTab only calls dismiss on "dismiss" (and clear on "clear").
    expect(actions.filter((a) => a === "dismiss" || a === "clear")).toEqual([]);
    expect(writes).toEqual([]);
    expect(session.activeSpanId).toBe("L");
  });

  it("Esc and any other non-Tab keystroke are 'dismissed' in BOTH feedback modes, with siblings not_chosen", () => {
    for (const feedbackMode of ["minimal", "tagged"] as const) {
      const { session, writes } = setup();
      session.present({
        spanId: "S",
        count: 2,
        surface: "ghost",
        feedbackMode,
      });
      const id = session.dismiss("S", 0);
      expect(id).toBe("S:0");
      expect(writes.map((w) => w.record.outcome)).toEqual([
        "dismissed",
        "not_chosen",
      ]);
      expect(writes[0].record.feedbackMode).toBe(feedbackMode);
    }
  });

  it("an explicit tag upgrades the dismissed row to rejected via a second write of the same suggestion id", () => {
    const { session, writes } = setup();
    session.present({
      spanId: "S",
      count: 1,
      surface: "ghost",
      feedbackMode: "tagged",
    });
    const id = session.dismiss("S", 0)!;
    session.tag(id, "too_cheesy");
    expect(
      writes.map((w) => [
        w.record.suggestionId,
        w.record.outcome,
        w.record.tag,
      ]),
    ).toEqual([
      ["S:0", "dismissed", null],
      ["S:0", "rejected", "too_cheesy"],
    ]);
    expect(writes[1].record.latencyToDecisionMs).toBe(
      writes[0].record.latencyToDecisionMs,
    );
    // Late/second tag clicks are no-ops.
    session.tag(id, "other");
    expect(writes).toHaveLength(2);
  });

  it("minimal-mode dismissals can never be upgraded by a tag", () => {
    const { session, writes } = setup();
    session.present({
      spanId: "S",
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    const id = session.dismiss("S", 0)!;
    session.tag(id, "too_cheesy");
    expect(writes.map((w) => w.record.outcome)).toEqual(["dismissed"]);
  });

  it("popup rows have no keyboard dismissal: the overlay's popup branch never decides, so rows stay open until superseded/expired", () => {
    const { session, outcomes } = setup();
    session.present({
      spanId: "P",
      count: 2,
      surface: "popup",
      feedbackMode: "minimal",
    });
    // (dismissSuggestion with no currentSuggestion only resets local UI state)
    expect(outcomes()).toEqual([]);
    session.expire();
    expect(outcomes().sort()).toEqual(["P:0=expired", "P:1=expired"]);
  });

  it("a click on one popup row accepts it by its own index and closes only that span's siblings", () => {
    const { session, outcomes } = setup();
    session.present({
      spanId: "P",
      count: 3,
      surface: "popup",
      feedbackMode: "minimal",
    });
    session.accept("P", 2);
    expect(outcomes().sort()).toEqual([
      "P:0=not_chosen",
      "P:1=not_chosen",
      "P:2=accepted",
    ]);
  });

  it("stores are captured per span at request time: every record of a span goes to that span's handle", () => {
    const { session, writes } = setup();
    const s1 = store("one");
    const s2 = store("two");
    session.present({
      spanId: "A",
      store: s1,
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.present({
      spanId: "B",
      store: s2,
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.accept("B", 0);
    const stores = new Map(writes.map((w) => [w.record.suggestionId, w.store]));
    expect(stores.get("A:0")).toBe(s1); // superseded by B's batch
    expect(stores.get("B:0")).toBe(s2);
  });

  it("tracing off (spanId null) tracks nothing and leaves no active span", () => {
    const { session, writes } = setup();
    session.present({
      spanId: null,
      count: 2,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    expect(session.activeSpanId).toBeNull();
    session.accept(null, 0);
    expect(session.dismiss(null, 0)).toBeNull();
    session.expire();
    expect(writes).toEqual([]);
  });

  it("a decided span is not reopened by a re-present of the same candidates", () => {
    const { session, outcomes } = setup();
    session.present({
      spanId: "A",
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.accept("A", 0);
    session.present({
      spanId: "A",
      count: 1,
      surface: "ghost",
      feedbackMode: "minimal",
    });
    session.expire();
    expect(outcomes()).toEqual(["A:0=accepted"]);
  });
});
