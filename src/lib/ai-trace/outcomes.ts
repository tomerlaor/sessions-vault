// Pure, React-free state machine for linking a displayed AI suggestion
// candidate to its eventual accept/reject/dismiss/supersede/expire outcome
// (tracing T3, #91). Keyed by suggestion_id (`${spanId}:${candidateIndex}`)
// to match the `ai_outcomes` schema (src/db/trace-client.ts). No DB/React
// imports here — the overlay calls this, then writes whatever records it
// returns through a TraceStore itself.
import type { OutcomeKind, OutcomeRecord } from "./types";

export type Clock = () => number;

export function suggestionId(spanId: string, candidateIndex: number): string {
  return `${spanId}:${candidateIndex}`;
}

interface Entry {
  spanId: string;
  candidateIndex: number;
  displayedAt: number;
  decided: boolean;
  outcome?: OutcomeKind;
  tag: string | null;
  decidedAt?: number;
  latencyToDecisionMs?: number;
}

// Kinds a caller can pass to decide() directly. "superseded"/"expired" are
// always bulk operations over whatever is still open (resolveOpen below),
// never a single-suggestion decision.
export type DecidableOutcome = "accepted" | "rejected" | "dismissed";

export class SuggestionOutcomeTracker {
  private readonly entries = new Map<string, Entry>();
  // Suggestion ids currently shown and not yet decided — what a new batch
  // (supersede) or a teardown (expire) resolves in bulk.
  private readonly openIds = new Set<string>();
  // Ids that have already been decided. Kept after the entry itself is
  // pruned from `entries` so a later show() cannot reopen them and let a
  // subsequent expire/supersede overwrite the first decision (Engineer
  // review of #140).
  private readonly settledIds = new Set<string>();

  constructor(private readonly clock: Clock = Date.now) {}

  // Registers a displayed candidate (idempotent — re-showing the same
  // spanId+index, e.g. once for the ghost-text slot and once for its
  // matching popup row, keeps the original displayedAt) and marks it open.
  // A suggestion that was already decided is left settled: it is not
  // re-added to the open set, so a later expire cannot overwrite
  // "accepted" (or any other first decision).
  show(spanId: string, candidateIndex: number, now = this.clock()): string {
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
      });
    }
    this.openIds.add(id);
    return id;
  }

  // First decision wins: a suggestion that was never shown, or was already
  // decided, returns null rather than overwriting anything. Attaching a
  // tag to a rejection afterward is a separate, explicitly allowed update —
  // see updateTag().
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
    // Keep rejected rows in the map so a later tag chip can update the
    // same outcome; every other decision is pruned immediately.
    this.settle(id, entry.outcome === "rejected");
    return record;
  }

  // The one allowed post-decision write (double-decision is otherwise
  // ignored): attaches/replaces the tag on an already-rejected suggestion,
  // updating the same outcome row without disturbing decided_at/latency —
  // the decision itself already happened; this only records *why*. A no-op
  // (null) for anything not already decided as "rejected".
  updateTag(id: string, tag: string): OutcomeRecord | null {
    const entry = this.entries.get(id);
    if (!entry || entry.outcome !== "rejected") return null;
    entry.tag = tag;
    this.settledIds.add(id);
    return this.toRecord(id, entry);
  }

  // Resolves every currently-open (shown, undecided) suggestion to the
  // given bulk outcome and clears the open set. Used right before a new
  // batch of candidates replaces an old, still-undecided one (supersede),
  // and on teardown for whatever never got a decision (expire).
  private resolveOpen(
    outcome: "superseded" | "expired",
    now: number,
  ): OutcomeRecord[] {
    const out: OutcomeRecord[] = [];
    for (const id of this.openIds) {
      const entry = this.entries.get(id)!;
      entry.decided = true;
      entry.outcome = outcome;
      entry.decidedAt = now;
      entry.latencyToDecisionMs = now - entry.displayedAt;
      out.push(this.toRecord(id, entry));
      this.settledIds.add(id);
      this.entries.delete(id);
    }
    this.openIds.clear();
    return out;
  }

  supersedeOpen(now = this.clock()): OutcomeRecord[] {
    return this.resolveOpen("superseded", now);
  }

  // Accept one displayed candidate and immediately mark every other
  // still-open suggestion — the rest of the same popup / next-word set —
  // as superseded, so the log does not leave siblings hanging until a
  // later batch or unmount (UX nit on #140 / #91). If `id` was never
  // shown or was already decided, this is a no-op: it does not touch
  // unrelated open items.
  acceptAndSupersedeSiblings(
    id: string,
    now = this.clock(),
  ): { accepted: OutcomeRecord | null; superseded: OutcomeRecord[] } {
    const { decided, superseded } = this.decideAndSupersedeSiblings(
      id,
      "accepted",
      now,
    );
    return { accepted: decided, superseded };
  }

  // Same as acceptAndSupersedeSiblings, but for a reject or dismiss: the
  // chosen item is decided as `outcome`, and every other still-open
  // sibling in the set is superseded immediately so they are not left
  // to expire later with a huge latency (Engineer review of #140).
  decideAndSupersedeSiblings(
    id: string,
    outcome: DecidableOutcome,
    now = this.clock(),
  ): { decided: OutcomeRecord | null; superseded: OutcomeRecord[] } {
    const decided = this.decide(id, outcome, now);
    if (!decided) return { decided: null, superseded: [] };
    return { decided, superseded: this.supersedeOpen(now) };
  }

  // Drop a decided entry we no longer need to keep for a tag update
  // (e.g. the tag chip timed out). The id stays in settledIds so it
  // cannot be reopened.
  release(id: string): void {
    const entry = this.entries.get(id);
    if (!entry || !entry.decided) return;
    this.entries.delete(id);
    this.settledIds.add(id);
  }

  // Moves `id` into settledIds and, unless we still need the entry for a
  // later tag update, drops it from the map so a long session does not
  // retain every past suggestion.
  private settle(id: string, keepForTag: boolean): void {
    this.openIds.delete(id);
    this.settledIds.add(id);
    if (!keepForTag) this.entries.delete(id);
  }

  expireOpen(now = this.clock()): OutcomeRecord[] {
    return this.resolveOpen("expired", now);
  }

  private toRecord(id: string, entry: Entry): OutcomeRecord {
    return {
      suggestionId: id,
      spanId: entry.spanId,
      candidateIndex: entry.candidateIndex,
      outcome: entry.outcome!,
      tag: entry.tag,
      decidedAt: entry.decidedAt!,
      latencyToDecisionMs: entry.latencyToDecisionMs!,
    };
  }
}
