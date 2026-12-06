// Local-first LLM tracing core (T1, #89). No persistence in this PR — the
// store is in-memory only (see memory-store.ts). T2 adds a real sink and
// makes the activity log opt-in; nothing here is written to disk.

export type SpanFeature =
  "lyrics" | "tab_agent" | "settings" | "eval" | "cli" | "unknown";

// Open-ended on purpose: new operations can be added without a type-level
// change, but the ones ai.ts produces today are listed for documentation.
export type SpanOperation =
  | "stream_suggestion"
  | "next_word"
  | "popup"
  | "style_summary"
  | "tab_structure"
  | "tab_chat"
  | "test_connection"
  | (string & {});

export type SpanMode =
  "completion" | "next_line" | "alternative" | "next_word" | "popup";

export type SpanProvider =
  "openai" | "anthropic" | "openrouter" | "ollama" | "lmstudio";

export type SpanLocality = "local" | "cloud";

export type SpanStatus =
  "ok" | "error" | "cancelled" | "timeout" | "cache_hit" | "invalid_output";

export type UsageSource = "provider" | "missing";

// Mirrors `ai_spans` from the tracing plan (§3.2), camelCase. One row per
// logical operation — what the feature code asked for, not per provider
// attempt (see AttemptRecord for that).
export interface SpanRecord {
  spanId: string;
  traceId: string;
  parentSpanId?: string;
  startedAt: number; // epoch ms

  feature: SpanFeature;
  operation: SpanOperation;
  mode?: SpanMode;
  trigger?: string;

  provider?: SpanProvider;
  locality?: SpanLocality;
  requestModel?: string;
  responseModel?: string;

  paramsJson?: string;

  promptId?: string;
  promptVersion?: string;
  promptHash?: string;

  systemChars?: number;
  promptChars?: number;
  outputChars?: number;
  lang?: "en" | "he";

  projectRef?: string;

  cacheHit: boolean;
  attempts: number;
  status: SpanStatus;
  errorType?: string;
  errorMessage?: string;
  finishReason?: string;

  ttftMs?: number | null; // streaming only; null for generateObject
  durationMs?: number;

  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  usageSource?: UsageSource;

  // Cost estimation is T4. Left unset here on purpose.
  costUsdEstimate?: number | null;
  costSource?: string;

  candidates?: number;
  appVersion?: string;
}

// Mirrors `ai_attempts`: one row per provider attempt (SDK retries show up
// as additional rows against the same spanId).
export interface AttemptRecord {
  spanId: string;
  attempt: number;
  startedAt: number;
  durationMs?: number;
  ttftMs?: number | null;
  status: SpanStatus;
  errorType?: string;
  httpStatus?: number;
  responseId?: string;
}

export interface TraceStore {
  write(span: SpanRecord): void | Promise<void>;
  writeAttempt(attempt: AttemptRecord): void | Promise<void>;
  // Optional, like isActive below (T3, #91) — a store that doesn't
  // implement it (e.g. a minimal test fake) simply never gets outcome
  // writes; the overlay must treat that the same as tracing being off.
  writeOutcome?(outcome: OutcomeRecord): void | Promise<void>;
  flush(): void | Promise<void>;
  // Best-effort liveness check (T2, #90/#118) so a call site that resolved
  // this store at call start can still skip writing once an in-flight
  // operation finishes after the user has turned logging off. Stores
  // without an enable/disable concept (e.g. MemoryTraceStore) omit this and
  // are always treated as active.
  isActive?(): boolean;
}

// T3 (#91): what happened to a displayed suggestion candidate.
//   accepted   - the user took it (Tab / click).
//   dismissed  - the user moved on without choosing (Esc or any other
//                non-Tab keystroke). The SAME gesture gets the SAME label in
//                both feedback modes.
//   rejected   - the user explicitly picked a rejection tag; only ever set
//                by upgrading a "dismissed" row via the tag chip.
//   not_chosen - a sibling candidate in the same set when one was accepted
//                or dismissed. Not a user decision about this candidate.
//   superseded - replaced by a newer batch (or cleared by the UI) before any
//                decision.
//   expired    - still undecided when the overlay unmounted.
// "not_chosen", "superseded" and "expired" are bulk resolutions (see
// SuggestionOutcomeTracker in ./outcomes), never a caller's direct decision,
// and carry no latency: nothing the user did produced them.
export type OutcomeKind =
  | "accepted"
  | "rejected"
  | "dismissed"
  | "not_chosen"
  | "superseded"
  | "expired";

// Where the candidate was shown.
export type OutcomeSurface = "ghost" | "popup" | "next_word";
export type OutcomeCandidateKind = "rhyme" | "natural";
export type OutcomeFeedbackMode = "minimal" | "tagged";

// Mirrors `ai_outcomes` from the tracing plan, camelCase. suggestionId is
// `${spanId}:${candidateIndex}` — the primary key, upserted so a later tag
// update lands on the same row. Metadata only: no suggestion or lyric text
// belongs here, ever. `tag` is whatever fixed, short identifier the
// feature already uses (e.g. LyricRejectionTag) — never free text.
// candidateIndex is the post-sanitization DISPLAY order (what the user could
// cycle through), not the raw model order.
export interface OutcomeRecord {
  suggestionId: string;
  spanId: string;
  candidateIndex: number;
  outcome: OutcomeKind;
  tag: string | null;
  decidedAt: number; // epoch ms
  // Time from when the candidate set was shown to the user's decision. null
  // for not_chosen / superseded / expired, which are not user decisions.
  latencyToDecisionMs: number | null;
  // Context captured when the candidate was shown (T3 review, #140 M3).
  feedbackMode: OutcomeFeedbackMode | null;
  surface: OutcomeSurface | null;
  trigger: string | null;
  candidateKind: OutcomeCandidateKind | null;
}

// Threaded explicitly through call sites (no AsyncLocalStorage in the
// webview). `span` is mutated in place as the operation and its model-level
// attempts progress; `store` and `salt` are optional — with no store,
// nothing is persisted (by design, for this PR).
export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  span: SpanRecord;
  store?: TraceStore;
  salt?: string; // HMAC salt for hashPrompt(); no salt → no prompt hash
}
