// Pure, React-free state machine for linking a displayed AI suggestion
// candidate to what happened to it (tracing T3, #91). Keyed by suggestion_id
// (`${spanId}:${candidateIndex}`) to match the `ai_outcomes` schema
// (src/db/trace-client.ts). No DB/React imports here — the overlay calls
// this, then writes whatever records it returns through a TraceStore.
//
// Outcome kinds (see OutcomeKind in ./types for the full contract):
//   accepted / dismissed   - the user's decision (latency recorded)
//   rejected               - only via an explicit tag, upgrading "dismissed"
//   not_chosen             - siblings of a decided candidate (no latency)
//   superseded / expired   - replaced / unmounted undecided (no latency)
import type {
  OutcomeCandidateKind,
  OutcomeFeedbackMode,
  OutcomeKind,
  OutcomeRecord,
  OutcomeSurface,
  TraceStore,
} from "./types";

export type Clock = () => number;

// Caps how many decided suggestion ids we remember so a long session
// cannot grow the set without bound (Engineer review of #140). Oldest
// ids are evicted first; an evicted id could in theory be re-shown,
// which is acceptable at this scale.
export const SETTLED_IDS_MAX = 2000;

export function suggestionId(spanId: string, candidateIndex: number): string {
  return `${spanId}:${candidateIndex}`;
}

// Context captured when a candidate is shown (T3 review, #140 M3).
export interface ShowMeta {
  surface?: OutcomeSurface;
  candidateKind?: OutcomeCandidateKind | null;
  feedbackMode?: OutcomeFeedbackMode;
  trigger?: string;
}

interface Entry {
  spanId: string;
  // Post-sanitization DISPLAY order: the position among the candidates the
  // user could actually see/cycle through, not the raw model order.
  candidateIndex: number;
  // Taken at show(), i.e. when the final candidate set is put on screen. A
  // streaming ghost line may have been visible slightly earlier; latency is
  // measured from the finished set, which is when a decision becomes
  // meaningful.
  displayedAt: number;
  decided: boolean;
  outcome?: OutcomeKind;
  tag: string | null;
  decidedAt?: number;
  latencyToDecisionMs?: number | null;
  meta: ShowMeta;
}

// Kinds a caller can pass to decide() directly. "not_chosen", "superseded"
// and "expired" are always bulk operations over whatever is still open
// (resolveOpen below), never a single-suggestion decision. "rejected" is
// only reachable through updateTag().
export type DecidableOutcome = "accepted" | "dismissed";

export class SuggestionOutcomeTracker {
  private readonly entries = new Map<string, Entry>();
  // Suggestion ids currently shown and not yet decided — what a new batch
  // (supersede) or a teardown (expire) resolves in bulk.
  private readonly openIds = new Set<string>();
  // Ids that have already been decided. Kept after the entry itself is
  // pruned from `entries` so a later show() cannot reopen them and let a
  // subsequent expire/supersede overwrite the first decision.
  private readonly settledIds = new Set<string>();

  constructor(
    private readonly clock: Clock = Date.now,
    private readonly settledLimit = SETTLED_IDS_MAX,
  ) {}

  // Registers a displayed candidate (idempotent — re-showing the same
  // spanId+index, e.g. once for the ghost-text slot and once for its
  // matching popup row, keeps the original displayedAt) and marks it open.
  // A suggestion that was already decided is left settled: it is not
  // re-added to the open set, so a later expire cannot overwrite
  // "accepted" (or any other first decision).
  show(
    spanId: string,
    candidateIndex: number,
    now = this.clock(),
    meta: ShowMeta = {},
  ): string {
    const id = suggestionId(spanId, candidateIndex);
    const existing = this.entries.get(id);
    if (existing?.decided || this.settledIds.has(id)) return id;
    if (!existing) {
      this.entries.set(id, {
        spanId,
        candidateIndex,
        displayedAt: now,
        decided: false,
        tag: null,
        meta,
      });
    }
    this.openIds.add(id);
    return id;
  }

  // First decision wins: a suggestion that was never shown, or was already
  // decided, returns null rather than overwriting anything. Attaching a
  // tag afterwards is a separate, explicitly allowed update — see
  // updateTag().
  decide(
    id: string,
    outcome: DecidableOutcome,
    now = this.clock(),
  ): OutcomeRecord | null {
    if (this.settledIds.has(id)) return null;
    const entry = this.entries.get(id);
    if (!entry || entry.decided) return null;
    entry.decided = true;
    entry.outcome = outcome;
    entry.decidedAt = now;
    entry.latencyToDecisionMs = now - entry.displayedAt;
    this.openIds.delete(id);
    const record = this.toRecord(id, entry);
    // Keep a dismissed row in the map while the tag chip can still upgrade
    // it (tagged mode only); every other decision is pruned immediately.
    this.settle(id, outcome === "dismissed" && this.tagEligible(entry));
    return record;
  }

  private tagEligible(entry: Entry): boolean {
    return entry.meta.feedbackMode === "tagged";
  }

  // The one allowed post-decision write: an explicit tag choice upgrades a
  // "dismissed" row (tagged feedback mode only — minimal mode has no tag
  // chip, so it is never promoted) to "rejected", attaching the tag to the
  // SAME row without disturbing decided_at/latency. An already-"rejected"
  // row just has its tag replaced. A no-op (null) for anything else.
  updateTag(id: string, tag: string): OutcomeRecord | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const canTag =
      entry.outcome === "rejected" ||
      (entry.outcome === "dismissed" && this.tagEligible(entry));
    if (!canTag) return null;
    entry.outcome = "rejected";
    entry.tag = tag;
    this.rememberSettled(id);
    return this.toRecord(id, entry);
  }

  // Resolves open (shown, undecided) suggestions to a bulk outcome. Never
  // touches an entry that is already decided (defensive: show() should
  // already keep those out of the open set), and records NO latency — these
  // are not user decisions. `onlySpanId` limits the close to one span's
  // candidates (a decision's siblings); without it everything open is
  // resolved (a new batch replacing the old one, or teardown).
  private resolveOpen(
    outcome: "not_chosen" | "superseded" | "expired",
    now: number,
    onlySpanId?: string,
  ): OutcomeRecord[] {
    const out: OutcomeRecord[] = [];
    for (const id of [...this.openIds]) {
      const entry = this.entries.get(id);
      if (!entry) {
        this.openIds.delete(id);
        continue;
      }
      if (onlySpanId !== undefined && entry.spanId !== onlySpanId) continue;
      this.openIds.delete(id);
      if (entry.decided) continue;
      entry.decided = true;
      entry.outcome = outcome;
      entry.decidedAt = now;
      entry.latencyToDecisionMs = null;
      out.push(this.toRecord(id, entry));
      this.rememberSettled(id);
      this.entries.delete(id);
    }
    return out;
  }

  // A new batch of candidates (or the UI clearing the old one) replaces
  // whatever was open. Pass `spanId` to restrict to one span.
  supersedeOpen(now = this.clock(), spanId?: string): OutcomeRecord[] {
    return this.resolveOpen("superseded", now, spanId);
  }

  expireOpen(now = this.clock()): OutcomeRecord[] {
    return this.resolveOpen("expired", now);
  }

  // Accept one candidate; the rest of ITS span's set become "not_chosen".
  acceptAndCloseSiblings(
    id: string,
    now = this.clock(),
  ): { accepted: OutcomeRecord | null; notChosen: OutcomeRecord[] } {
    const { decided, notChosen } = this.decideAndCloseSiblings(
      id,
      "accepted",
      now,
    );
    return { accepted: decided, notChosen };
  }

  // Decide one candidate (accept or dismiss) and close the other still-open
  // candidates of the SAME span as "not_chosen" immediately, so they are not
  // left to expire later and are not mislabelled as "superseded". If `id`
  // was never shown or was already decided this is a no-op: it does not
  // touch unrelated open items.
  decideAndCloseSiblings(
    id: string,
    outcome: DecidableOutcome,
    now = this.clock(),
  ): { decided: OutcomeRecord | null; notChosen: OutcomeRecord[] } {
    const spanId = this.entries.get(id)?.spanId;
    const decided = this.decide(id, outcome, now);
    if (!decided || spanId === undefined)
      return { decided: null, notChosen: [] };
    return { decided, notChosen: this.resolveOpen("not_chosen", now, spanId) };
  }

  // Drop a decided entry we no longer need to keep for a tag update
  // (e.g. the tag chip timed out). The id stays in settledIds so it
  // cannot be reopened.
  release(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || !entry.decided) return;
    this.entries.delete(id);
    this.rememberSettled(id);
  }

  // Moves `id` into settledIds and, unless we still need the entry for a
  // later tag update, drops it from the map so a long session does not
  // retain every past suggestion.
  private settle(id: string, keepForTag: boolean): void {
    this.openIds.delete(id);
    this.rememberSettled(id);
    if (!keepForTag) this.entries.delete(id);
  }

  // Insertion-ordered Set: re-adding moves the id to the end, then
  // evict the oldest once we're over the cap.
  private rememberSettled(id: string): void {
    this.settledIds.delete(id);
    this.settledIds.add(id);
    while (this.settledIds.size > this.settledLimit) {
      const oldest = this.settledIds.values().next().value;
      if (oldest === undefined) break;
      this.settledIds.delete(oldest);
    }
  }

  // Test helper: how many decided ids are currently remembered.
  settledCount(): number {
    return this.settledIds.size;
  }

  // Test helper: whether `id` is still in the settled set (not evicted).
  isSettled(id: string): boolean {
    return this.settledIds.has(id);
  }

  private toRecord(id: string, entry: Entry): OutcomeRecord {
    return {
      suggestionId: id,
      spanId: entry.spanId,
      candidateIndex: entry.candidateIndex,
      outcome: entry.outcome!,
      tag: entry.tag,
      decidedAt: entry.decidedAt!,
      latencyToDecisionMs: entry.latencyToDecisionMs ?? null,
      feedbackMode: entry.meta.feedbackMode ?? null,
      surface: entry.meta.surface ?? null,
      trigger: entry.meta.trigger ?? null,
      candidateKind: entry.meta.candidateKind ?? null,
    };
  }
}

// Overlay helper: starting a new tag chip must release the previous
// pending outcome so a second reject within the 3s chip window does not
// leave the first entry in the map forever.
export function beginPendingOutcome(
  tracker: SuggestionOutcomeTracker,
  previousId: string | null,
  nextId: string | null,
): string | null {
  if (previousId && previousId !== nextId) tracker.release(previousId);
  return nextId;
}

// Overlay helper: after the user picks a tag, write it and drop the
// tracker entry (the id stays settled so it cannot be reopened).
export function applyTagAndRelease(
  tracker: SuggestionOutcomeTracker,
  id: string,
  tag: string,
): OutcomeRecord | null {
  const record = tracker.updateTag(id, tag);
  if (record) tracker.release(id);
  return record;
}

// ---------------------------------------------------------------------------
// OutcomeSession: the overlay's whole outcome wiring as a pure object, so the
// transitions the overlay performs (clear, present a batch, accept, dismiss,
// tag, unmount) are unit-testable without a React harness. It owns which
// span is "active" (what Tab / Esc act on) — resetting that on every clear is
// what stops a stale span id from a previous request being accepted after a
// newer batch replaced it (Engineer review of #140).
// ---------------------------------------------------------------------------

export type OutcomeSink = (
  record: OutcomeRecord,
  store: TraceStore | undefined,
) => void;

export interface PresentArgs {
  // The span that produced the batch, or null when tracing is off (nothing
  // is then tracked at all).
  spanId: string | null;
  // Trace store handle captured when the request STARTED (generation-bound),
  // so a Clear log between display and decision cannot insert an outcome for
  // a span that was deleted.
  store?: TraceStore;
  count: number;
  surface: OutcomeSurface;
  feedbackMode: OutcomeFeedbackMode;
  trigger?: string;
  // Optional per-candidate kind, by display index.
  kinds?: (OutcomeCandidateKind | null | undefined)[];
}

const MAX_TRACKED_STORES = 50;

export class OutcomeSession {
  readonly tracker: SuggestionOutcomeTracker;
  private active: string | null = null;
  private readonly stores = new Map<string, TraceStore | undefined>();

  constructor(
    private readonly sink: OutcomeSink,
    clock: Clock = Date.now,
  ) {
    this.tracker = new SuggestionOutcomeTracker(clock);
  }

  // The span whose candidates are currently on screen (what Tab/Esc act
  // on), or null.
  get activeSpanId(): string | null {
    return this.active;
  }

  private write(record: OutcomeRecord): void {
    this.sink(record, this.stores.get(record.spanId));
  }

  private writeAll(records: OutcomeRecord[]): void {
    for (const r of records) this.write(r);
  }

  // The UI is clearing/replacing what it shows: resolve everything still
  // open as "superseded" and forget the active span.
  clear(): void {
    this.writeAll(this.tracker.supersedeOpen());
    this.active = null;
  }

  // A batch of candidates is now on screen.
  present(args: PresentArgs): void {
    this.clear();
    if (!args.spanId) return;
    this.stores.set(args.spanId, args.store);
    while (this.stores.size > MAX_TRACKED_STORES) {
      const oldest = this.stores.keys().next().value;
      if (oldest === undefined) break;
      this.stores.delete(oldest);
    }
    for (let i = 0; i < args.count; i++) {
      this.tracker.show(args.spanId, i, undefined, {
        surface: args.surface,
        feedbackMode: args.feedbackMode,
        trigger: args.trigger,
        candidateKind: args.kinds?.[i] ?? null,
      });
    }
    this.active = args.spanId;
  }

  // Tab / click: accept candidate `index` of span `spanId`; its siblings
  // become "not_chosen".
  accept(spanId: string | null, index: number): void {
    this.active = null;
    if (!spanId) return;
    const { accepted, notChosen } = this.tracker.acceptAndCloseSiblings(
      suggestionId(spanId, index),
    );
    if (accepted) this.write(accepted);
    this.writeAll(notChosen);
  }

  // Esc / any other non-Tab keystroke: "dismissed" in BOTH feedback modes
  // (the same gesture gets the same label); siblings become "not_chosen".
  // Returns the dismissed candidate's suggestion id (for the tag chip) or
  // null when nothing was tracked.
  dismiss(spanId: string | null, index: number): string | null {
    this.active = null;
    if (!spanId) return null;
    const id = suggestionId(spanId, index);
    const { decided, notChosen } = this.tracker.decideAndCloseSiblings(
      id,
      "dismissed",
    );
    if (decided) this.write(decided);
    this.writeAll(notChosen);
    return decided ? id : null;
  }

  // Explicit tag choice: upgrades the dismissed row to "rejected" and
  // releases the entry.
  tag(id: string, tag: string): void {
    const record = applyTagAndRelease(this.tracker, id, tag);
    if (record) this.write(record);
  }

  // Tag chip timed out / replaced: stop holding the entry for a tag.
  release(id: string): void {
    this.tracker.release(id);
  }

  // Overlay unmounted: whatever is still undecided expires.
  expire(): void {
    this.writeAll(this.tracker.expireOpen());
    this.active = null;
  }
}
