import type {
  AttemptRecord,
  OutcomeRecord,
  SpanRecord,
  TraceStore,
} from "./types";

// In-memory TraceStore for tests (and any in-process consumer). There is no
// on-disk default store in this PR — persistence is T2's job.
export class MemoryTraceStore implements TraceStore {
  readonly spans: SpanRecord[] = [];
  readonly attempts: AttemptRecord[] = [];
  readonly outcomes: OutcomeRecord[] = [];

  write(span: SpanRecord): void {
    this.spans.push(span);
  }

  writeAttempt(attempt: AttemptRecord): void {
    this.attempts.push(attempt);
  }

  // Upsert semantics (T3, #91) to match the real SqliteTraceStore: a later
  // write for the same suggestionId (e.g. a tag update) replaces the
  // existing row instead of appending a duplicate.
  writeOutcome(outcome: OutcomeRecord): void {
    const i = this.outcomes.findIndex(
      (o) => o.suggestionId === outcome.suggestionId,
    );
    if (i === -1) this.outcomes.push(outcome);
    else this.outcomes[i] = outcome;
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }
}
