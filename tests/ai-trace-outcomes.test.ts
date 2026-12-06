import { describe, it, expect } from "vitest";
import {
  SuggestionOutcomeTracker,
  suggestionId,
  beginPendingOutcome,
  applyTagAndRelease,
} from "../src/lib/ai-trace/outcomes";

describe("suggestionId", () => {
  it("formats as `${spanId}:${candidateIndex}`", () => {
    expect(suggestionId("span-abc", 2)).toBe("span-abc:2");
    expect(suggestionId("span-abc", 0)).toBe("span-abc:0");
  });
});

const TAGGED = { feedbackMode: "tagged" } as const;

describe("SuggestionOutcomeTracker", () => {
  it("shown -> accepted, with latency computed from an injected clock", () => {
    let now = 1000;
    const tracker = new SuggestionOutcomeTracker(() => now);
    const id = tracker.show("span-1", 0);
    now = 1500;
    const record = tracker.decide(id, "accepted");

    expect(record).toEqual({
      suggestionId: "span-1:0",
      spanId: "span-1",
      candidateIndex: 0,
      outcome: "accepted",
      tag: null,
      decidedAt: 1500,
      latencyToDecisionMs: 500,
      feedbackMode: null,
      surface: null,
      trigger: null,
      candidateKind: null,
    });
  });

  it("latency computation also works with explicit show()/decide() `now` args, ignoring the clock", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 100);
    const record = tracker.decide(id, "accepted", 350);
    expect(record?.decidedAt).toBe(350);
    expect(record?.latencyToDecisionMs).toBe(250);
  });

  it("carries the show-time context (surface, trigger, feedback mode, candidate kind) onto every record", () => {
    const tracker = new SuggestionOutcomeTracker(() => 0);
    const id = tracker.show("span-1", 1, 0, {
      surface: "next_word",
      candidateKind: "rhyme",
      feedbackMode: "tagged",
      trigger: "debounce",
    });
    expect(tracker.decide(id, "accepted", 5)).toMatchObject({
      surface: "next_word",
      candidateKind: "rhyme",
      feedbackMode: "tagged",
      trigger: "debounce",
    });
  });

  it("shown -> dismissed, then a tag (tagged mode) upgrades the SAME row to rejected without disturbing decidedAt/latency", () => {
    let now = 0;
    const tracker = new SuggestionOutcomeTracker(() => now);
    const id = tracker.show("span-1", 0, now, TAGGED);
    now = 200;
    const dismissed = tracker.decide(id, "dismissed");
    expect(dismissed?.outcome).toBe("dismissed");
    expect(dismissed?.tag).toBeNull();
    expect(dismissed?.decidedAt).toBe(200);

    now = 9999; // a tag update arriving much later must not shift latency
    const tagged = tracker.updateTag(id, "too_cheesy");

    expect(tagged).toEqual({
      suggestionId: "span-1:0",
      spanId: "span-1",
      candidateIndex: 0,
      outcome: "rejected",
      tag: "too_cheesy",
      decidedAt: 200,
      latencyToDecisionMs: 200,
      feedbackMode: "tagged",
      surface: null,
      trigger: null,
      candidateKind: null,
    });
  });

  it("dismissed is its own independent kind, not an alias for rejected", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 0);
    const record = tracker.decide(id, "dismissed", 50);
    expect(record?.outcome).toBe("dismissed");
  });

  it("dismiss (decide) with nothing ever shown returns null, and writes nothing", () => {
    const tracker = new SuggestionOutcomeTracker();
    expect(
      tracker.decide(suggestionId("never-shown", 0), "dismissed"),
    ).toBeNull();
  });

  it("updateTag is a no-op unless the row is a tag-eligible dismissal (or already rejected)", () => {
    const tracker = new SuggestionOutcomeTracker();

    // Never shown at all.
    expect(tracker.updateTag(suggestionId("span-x", 0), "other")).toBeNull();

    // Shown but undecided.
    const openId = tracker.show("span-1", 0, 0, TAGGED);
    expect(tracker.updateTag(openId, "other")).toBeNull();

    // Decided, but as "accepted" — not a rejection.
    const acceptedId = tracker.show("span-2", 0, 0, TAGGED);
    tracker.decide(acceptedId, "accepted", 10);
    expect(tracker.updateTag(acceptedId, "other")).toBeNull();

    // Dismissed in minimal mode — no tag chip exists, so never promoted.
    const dismissedId = tracker.show("span-3", 0, 0, {
      feedbackMode: "minimal",
    });
    tracker.decide(dismissedId, "dismissed", 10);
    expect(tracker.updateTag(dismissedId, "other")).toBeNull();
  });

  it("double-decision is ignored: a second decide() call for an already-decided suggestion returns null and leaves the first decision intact", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 0);
    const first = tracker.decide(id, "accepted", 100);
    const second = tracker.decide(id, "dismissed", 200);

    expect(first?.outcome).toBe("accepted");
    expect(second).toBeNull();

    // The tag-update exception only fires for a tag-eligible dismissal — it
    // must not resurrect/re-decide this already-"accepted" one.
    expect(tracker.updateTag(id, "other")).toBeNull();
  });

  it("superseded (and not_chosen / expired) are not user decisions, so they carry no latency", () => {
    let now = 0;
    const tracker = new SuggestionOutcomeTracker(() => now);
    const first = tracker.show("span-1", 0);
    const second = tracker.show("span-1", 1);

    now = 400;
    const superseded = tracker.supersedeOpen();

    expect(superseded).toHaveLength(2);
    const byId = new Map(superseded.map((r) => [r.suggestionId, r]));
    expect(byId.get(first)).toMatchObject({
      outcome: "superseded",
      decidedAt: 400,
      latencyToDecisionMs: null,
    });
    expect(byId.get(second)).toMatchObject({
      outcome: "superseded",
      candidateIndex: 1,
    });

    // Already resolved — a later decide() on either must be ignored.
    expect(tracker.decide(first, "accepted")).toBeNull();
  });

  it("superseded does not touch suggestions that were already decided", () => {
    const tracker = new SuggestionOutcomeTracker();
    const accepted = tracker.show("span-1", 0, 0);
    tracker.decide(accepted, "accepted", 50);
    const stillOpen = tracker.show("span-1", 1, 0);

    const superseded = tracker.supersedeOpen(100);

    expect(superseded).toHaveLength(1);
    expect(superseded[0].suggestionId).toBe(stillOpen);
  });

  it("supersedeOpen is a no-op (empty array) when nothing is open", () => {
    const tracker = new SuggestionOutcomeTracker();
    expect(tracker.supersedeOpen()).toEqual([]);
  });

  it("expired on unmount: whatever is still open when the overlay tears down resolves as expired", () => {
    let now = 0;
    const tracker = new SuggestionOutcomeTracker(() => now);
    const id = tracker.show("span-1", 0);
    now = 5000;

    const expired = tracker.expireOpen();

    expect(expired).toEqual([
      {
        suggestionId: id,
        spanId: "span-1",
        candidateIndex: 0,
        outcome: "expired",
        tag: null,
        decidedAt: 5000,
        latencyToDecisionMs: null,
        feedbackMode: null,
        surface: null,
        trigger: null,
        candidateKind: null,
      },
    ]);
    // Resolved — the open set is now empty, a later expireOpen() finds nothing.
    expect(tracker.expireOpen()).toEqual([]);
  });

  it("popup candidate indexes: each shown index gets its own suggestion_id and decides independently", () => {
    const tracker = new SuggestionOutcomeTracker();
    const ids = [0, 1, 2].map((i) => tracker.show("span-1", i, 0));
    expect(ids).toEqual(["span-1:0", "span-1:1", "span-1:2"]);

    const accepted = tracker.decide(ids[1], "accepted", 10);
    expect(accepted?.candidateIndex).toBe(1);

    // The other two candidates are still open, independent of index 1's decision.
    const superseded = tracker.supersedeOpen(20);
    expect(superseded.map((r) => r.candidateIndex).sort()).toEqual([0, 2]);
  });

  it("accepting one candidate closes the other candidates of that set as not_chosen (no latency)", () => {
    const tracker = new SuggestionOutcomeTracker();
    const ids = [0, 1, 2].map((i) => tracker.show("span-1", i, 0));

    const { accepted, notChosen } = tracker.acceptAndCloseSiblings(ids[1], 15);

    expect(accepted).toMatchObject({
      suggestionId: "span-1:1",
      candidateIndex: 1,
      outcome: "accepted",
      decidedAt: 15,
      latencyToDecisionMs: 15,
    });
    expect(notChosen).toHaveLength(2);
    expect(notChosen.map((r) => r.candidateIndex).sort()).toEqual([0, 2]);
    expect(notChosen.every((r) => r.outcome === "not_chosen")).toBe(true);
    expect(notChosen.every((r) => r.latencyToDecisionMs === null)).toBe(true);
    // The set is fully resolved — nothing left to expire or re-accept.
    expect(tracker.supersedeOpen()).toEqual([]);
    expect(tracker.decide(ids[0], "accepted")).toBeNull();
  });

  it("closing siblings is limited to the SAME span: another span's open candidates are left alone", () => {
    const tracker = new SuggestionOutcomeTracker();
    const a0 = tracker.show("span-a", 0, 0);
    const a1 = tracker.show("span-a", 1, 0);
    const b0 = tracker.show("span-b", 0, 0);

    const { accepted, notChosen } = tracker.acceptAndCloseSiblings(a0, 10);

    expect(accepted?.outcome).toBe("accepted");
    expect(notChosen.map((r) => r.suggestionId)).toEqual([a1]);
    // span-b is still open, so a later expire still resolves it.
    expect(tracker.expireOpen(20).map((r) => r.suggestionId)).toEqual([b0]);
  });

  it("acceptAndCloseSiblings does not touch unrelated open items when the id was never shown", () => {
    const tracker = new SuggestionOutcomeTracker();
    const other = tracker.show("span-other", 0, 0);
    expect(tracker.acceptAndCloseSiblings("span-1:1", 10)).toEqual({
      accepted: null,
      notChosen: [],
    });
    expect(tracker.decide(other, "dismissed")?.outcome).toBe("dismissed");
  });

  it("dismissing one candidate closes its siblings as not_chosen right away", () => {
    const tracker = new SuggestionOutcomeTracker();
    const ids = [0, 1, 2].map((i) => tracker.show("span-1", i, 0));

    const { decided, notChosen } = tracker.decideAndCloseSiblings(
      ids[0],
      "dismissed",
      40,
    );

    expect(decided).toMatchObject({
      suggestionId: "span-1:0",
      outcome: "dismissed",
      latencyToDecisionMs: 40,
    });
    expect(notChosen.map((r) => r.candidateIndex).sort()).toEqual([1, 2]);
    expect(notChosen.every((r) => r.outcome === "not_chosen")).toBe(true);
    expect(tracker.expireOpen()).toEqual([]);
  });

  it("supersedeOpen can be limited to one span", () => {
    const tracker = new SuggestionOutcomeTracker();
    tracker.show("span-a", 0, 0);
    const b = tracker.show("span-b", 0, 0);
    expect(tracker.supersedeOpen(5, "span-a")).toHaveLength(1);
    expect(tracker.expireOpen(6).map((r) => r.suggestionId)).toEqual([b]);
  });

  it("show() does not re-add a decided id to the open set, so a later expire cannot overwrite 'accepted'", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 0);
    expect(tracker.decide(id, "accepted", 10)?.outcome).toBe("accepted");

    // Re-showing the same suggestion (or a stale ghost-text path) must
    // not put it back in the open set.
    tracker.show("span-1", 0, 20);
    expect(tracker.expireOpen(30)).toEqual([]);
    expect(tracker.decide(id, "dismissed")).toBeNull();
  });

  it("resolveOpen never overwrites a decided entry, even if one is somehow still in the open set", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 0, TAGGED);
    // A tag-eligible dismissal stays in `entries` for the chip.
    expect(tracker.decide(id, "dismissed", 10)?.outcome).toBe("dismissed");
    // Re-showing it must not put it back in the open set...
    tracker.show("span-1", 0, 20, TAGGED);
    // ...so neither bulk resolution can overwrite the first decision.
    expect(tracker.supersedeOpen(30)).toEqual([]);
    expect(tracker.expireOpen(40)).toEqual([]);
    expect(tracker.updateTag(id, "other")?.outcome).toBe("rejected");
  });

  it("re-showing the same spanId+index (e.g. the ghost-text slot and its matching popup row) keeps the original displayedAt", () => {
    let now = 0;
    const tracker = new SuggestionOutcomeTracker(() => now);
    tracker.show("span-1", 0); // displayedAt = 0
    now = 999;
    tracker.show("span-1", 0); // re-shown — must not reset displayedAt

    now = 1000;
    const record = tracker.decide(suggestionId("span-1", 0), "accepted");
    expect(record?.latencyToDecisionMs).toBe(1000);
  });

  it("every record shape (accepted/rejected/dismissed/not_chosen/superseded/expired) contains only the fixed ai_outcomes metadata fields — the tracker's API has no way to pass suggestion/lyric text in the first place", () => {
    const ALLOWED_FIELDS = [
      "suggestionId",
      "spanId",
      "candidateIndex",
      "outcome",
      "tag",
      "decidedAt",
      "latencyToDecisionMs",
      "feedbackMode",
      "surface",
      "trigger",
      "candidateKind",
    ].sort();

    const tracker = new SuggestionOutcomeTracker();
    const accepted = tracker.decide(
      tracker.show("span-1", 0, 0),
      "accepted",
      1,
    );
    tracker.decide(tracker.show("span-2", 0, 0, TAGGED), "dismissed", 1);
    const rejected = tracker.updateTag(suggestionId("span-2", 0), "too_cheesy");
    tracker.show("span-6", 0, 0);
    tracker.show("span-6", 1, 0);
    const {
      notChosen: [notChosen],
    } = tracker.acceptAndCloseSiblings(suggestionId("span-6", 0), 1);
    const dismissed = tracker.decide(
      tracker.show("span-3", 0, 0),
      "dismissed",
      1,
    );
    tracker.show("span-4", 0, 0);
    const [superseded] = tracker.supersedeOpen(1);
    tracker.show("span-5", 0, 0);
    const [expired] = tracker.expireOpen(1);

    for (const record of [
      accepted,
      rejected,
      dismissed,
      notChosen,
      superseded,
      expired,
    ]) {
      expect(Object.keys(record!).sort()).toEqual(ALLOWED_FIELDS);
    }
  });

  it("the same gesture is 'dismissed' in both feedback modes; only an explicit tag makes it 'rejected'", () => {
    const tracker = new SuggestionOutcomeTracker();

    const taggedId = tracker.show("span-tagged", 0, 0, TAGGED);
    expect(tracker.decide(taggedId, "dismissed", 100)?.outcome).toBe(
      "dismissed",
    );
    const upgraded = tracker.updateTag(taggedId, "wrong_vibe");
    expect(upgraded).toMatchObject({ outcome: "rejected", tag: "wrong_vibe" });

    const minimalId = tracker.show("span-minimal", 0, 0, {
      feedbackMode: "minimal",
    });
    expect(tracker.decide(minimalId, "dismissed", 100)?.outcome).toBe(
      "dismissed",
    );
    // Minimal mode has no tag chip — updateTag must not silently promote it.
    expect(tracker.updateTag(minimalId, "wrong_vibe")).toBeNull();
  });

  it("settledIds is capped: oldest decided ids are evicted once the limit is reached", () => {
    const tracker = new SuggestionOutcomeTracker(() => 0, 3);
    const ids = [0, 1, 2, 3].map((i) => {
      const id = tracker.show("span", i);
      tracker.decide(id, "accepted");
      return id;
    });
    expect(tracker.settledCount()).toBe(3);
    expect(tracker.isSettled(ids[0])).toBe(false);
    expect(tracker.isSettled(ids[1])).toBe(true);
    expect(tracker.isSettled(ids[2])).toBe(true);
    expect(tracker.isSettled(ids[3])).toBe(true);
  });

  it("a second reject within the tag-chip window releases the first chip's tracker entry", () => {
    const tracker = new SuggestionOutcomeTracker();
    const first = tracker.show("span-a", 0, 0, TAGGED);
    tracker.decide(first, "dismissed", 10);
    const second = tracker.show("span-b", 0, 0, TAGGED);
    tracker.decide(second, "dismissed", 20);

    // Starting a new chip must drop the first entry so it is not orphaned.
    expect(beginPendingOutcome(tracker, first, second)).toBe(second);
    expect(tracker.updateTag(first, "too_cheesy")).toBeNull();
    expect(tracker.updateTag(second, "too_cheesy")?.tag).toBe("too_cheesy");
  });

  it("a tag-chip click applies the tag and then releases the entry", () => {
    const tracker = new SuggestionOutcomeTracker();
    const id = tracker.show("span-1", 0, 0, TAGGED);
    tracker.decide(id, "dismissed", 10);

    const record = applyTagAndRelease(tracker, id, "too_cheesy");
    expect(record?.tag).toBe("too_cheesy");
    expect(record?.outcome).toBe("rejected");
    // Released: a later tag click cannot find the entry, but the id
    // stays settled so show() cannot reopen it.
    expect(tracker.updateTag(id, "wrong_vibe")).toBeNull();
    expect(applyTagAndRelease(tracker, id, "wrong_vibe")).toBeNull();
    expect(tracker.isSettled(id)).toBe(true);
    tracker.show("span-1", 0, 20);
    expect(tracker.expireOpen(30)).toEqual([]);
  });
});
