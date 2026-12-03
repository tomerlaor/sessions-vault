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

  constructor(private readonly clock: Clock = Date.now) {}

  // Registers a displayed candidate (idempotent — re-showing the same
  // spanId+index, e.g. once for the ghost-text slot and once for its
  // matching popup row, keeps the original displayedAt) and marks it open.
  show(spanId: string, candidateIndex: number, now = this.clock()): string {
    const id = suggestionId(spanId, candidateIndex);
    if (!this.entries.has(id)) {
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
    const entry = this.entries.get(id);
    if (!entry || entry.decided) return null;
    entry.decided = true;
    entry.outcome = outcome;
    entry.decidedAt = now;
    entry.latencyToDecisionMs = now - entry.displayedAt;
    this.openIds.delete(id);
    return this.toRecord(id, entry);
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
    const accepted = this.decide(id, "accepted", now);
    if (!accepted) return { accepted: null, superseded: [] };
    return { accepted, superseded: this.supersedeOpen(now) };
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
