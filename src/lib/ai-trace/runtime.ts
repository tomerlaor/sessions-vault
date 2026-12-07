// Wires the "Keep AI activity log" setting (db/queries/ai-trace.ts) to a
// real SqliteTraceStore (T2, #90). Not re-exported from ./index — that
// barrel is imported by scripts/ai-cli.ts and the eval runner (Node, no
// Tauri), and must stay free of a @tauri-apps/plugin-sql dependency.
import {
  getAiActivityConfig,
  setAiActivityConfig,
} from "../../db/queries/ai-trace";
import {
  getInstallSalt,
  getTraceDb,
  rotateInstallSalt,
} from "../../db/trace-client";
import { clearStyleEventSpanIds } from "../../db/queries/lyrics-ai";
import { SqliteTraceStore } from "./sqlite-store";
import type { OutcomeRecord, TraceStore } from "./types";

let _store: SqliteTraceStore | null = null;
// Set the moment anything actually needs the store — the constructor's own
// startup prune() opens (and, if missing, creates) ai-traces.db, so this
// doubles as "has this session touched the DB file yet" (nit, #118).
let _dbTouchedThisSession = false;

function getStoreSingleton(): SqliteTraceStore {
  _dbTouchedThisSession = true;
  if (!_store) _store = new SqliteTraceStore(getTraceDb, rotateInstallSalt);
  return _store;
}

// Every traced call site should call this right before building its
// TracedMeta. Reads the setting fresh each time (a single local DB read)
// so toggling it in Settings takes effect on the very next call — when
// it's off (the default), no store or salt is handed out, so nothing is
// written and no prompt gets hashed.
//
// The store's own `generation` (bumped synchronously by bumpGeneration(),
// M3 #118) is what guards against two races here, not a module-level
// counter: (1) a clearAll()/disable that lands while getInstallSalt() is
// in flight below must not be undone by the enable() call that follows —
// so enable() only runs if the generation hasn't moved since it was
// captured; (2) a setKeepAiActivityLog(false) whose config write lands
// after this function's first read but before it returns must still result
// in no store — so the setting is re-read right before returning. Either
// way, the TraceStore handed back is store.handle(), which stamps its own
// generation at this exact moment (handle() captures `this._generation`
// internally) — so even if this call's own writes land long after a later
// clearAll() has re-armed the store for a *different* generation, they
// still get dropped instead of polluting the new generation's log.
export async function getActiveTraceStore(): Promise<{
  store?: TraceStore;
  salt?: string;
}> {
  try {
    const { keepAiActivityLog } = await getAiActivityConfig();
    if (!keepAiActivityLog) return {};
    const store = getStoreSingleton();
    const generationAtStart = store.generation;
    const salt = await getInstallSalt();
    if (store.generation === generationAtStart) store.enable();
    const { keepAiActivityLog: stillOn } = await getAiActivityConfig();
    if (!stillOn) return {};
    return { store: store.handle(), salt };
  } catch {
    // A settings-read or DB-open failure here must never break an AI call —
    // tracing is strictly best-effort. Fall back to "no store", identical
    // to the opted-out path above.
    return {};
  }
}

// Best-effort outcome write for a displayed suggestion's eventual accept/
// reject/dismiss/supersede/expire (tracing T3, #91). Mirrors safeWrite()
// in ./index: fetches whatever store is currently active (the same opt-in
// gate every span write goes through — nothing is fetched, let alone
// written, while "Keep AI activity log" is off) and checks isActive()
// right before writing, since a decision can land long after the request
// that displayed the suggestion. Never throws — a tracing failure must
// never surface in the lyrics overlay's UI.
//
// `captured` is the (generation-bound) store handle the overlay got when the
// suggestion's REQUEST started. When given, ONLY that handle is used: if the
// user cleared or disabled the log between display and decision, the handle
// is stale and the write is dropped, instead of re-fetching whatever store
// is active now and inserting an outcome row for a span that was deleted
// (Engineer review of #140). Without it (no span was tracked), fall back to
// the currently active store.
export async function recordAiOutcome(
  outcome: OutcomeRecord,
  captured?: TraceStore,
): Promise<void> {
  try {
    const store = captured ?? (await getActiveTraceStore()).store;
    if (!store?.writeOutcome) return;
    if (store.isActive && !store.isActive()) return;
    await store.writeOutcome(outcome);
  } catch {
    // best-effort only
  }
}

// Deletes every ai_spans/ai_attempts/ai_outcomes row (and drops any
// in-memory buffer), keeping ai_trace_meta's salt/schema rows — though the
// salt itself is rotated right after (L2, #118). Used by the "Clear log"
// button in Settings and whenever the log is turned off. Returns `ok:
// false` if the clear didn't fully succeed (deletes failed, VACUUM failed
// after retries, or rows remained) so Settings can show an error instead of
// claiming success (H2, #118).
export async function clearAiActivityLog(): Promise<{ ok: boolean }> {
  const store = getStoreSingleton();
  // Disable + bump the generation synchronously, before awaiting clearAll's
  // DB work (M3, #118) — matches the store's own clearAll(), which does
  // the same thing; calling it again here is what lets a concurrent
  // setKeepAiActivityLog(false) path see the bump immediately too.
  store.bumpGeneration();
  const result = await store.clearAll();
  // lyric_style_events lives in sessions.db, not ai-traces.db. Null the
  // pointers so they don't keep referring to span rows we just deleted,
  // matching the Settings copy ("Turning this off deletes the existing
  // log."). Best-effort: a failure here must not flip a successful clear
  // into an error.
  try {
    await clearStyleEventSpanIds();
  } catch {
    // ignore
  }
  return result;
}

// Number of logged spans, for the "Keep AI activity log" row (confirm-on-
// disable copy) and the "Clear log" button's disabled state. Short-circuits
// to 0 while the setting is off, since that path keeps the log empty
// without ever opening the trace DB.
export async function getAiActivityLogCount(): Promise<number> {
  const { keepAiActivityLog } = await getAiActivityConfig();
  if (!keepAiActivityLog) return 0;
  return getStoreSingleton().count();
}

// Settings' single entry point for the "Keep AI activity log" checkbox.
// Turning it off must stop writes immediately (handled by every call site
// re-reading the setting via getActiveTraceStore) and delete what's already
// on disk — the setting copy promises both. But if the log was never
// turned on (or was on but nothing ever touched the DB this session), there
// is nothing to delete — skip opening ai-traces.db just to clear a file
// that may not even exist yet (nit, #118). Returns `ok: false` when a clear
// was attempted but didn't fully succeed (H2, #118), so Settings can show
// an error instead of "deleted".
export async function setKeepAiActivityLog(
  enabled: boolean,
): Promise<{ ok: boolean }> {
  // Disable + bump the generation synchronously (M3, #118), before any
  // await below — a getActiveTraceStore() call racing this one must not be
  // able to re-arm the store we're about to clear. Only touches an
  // already-created store; if the log was never touched this session
  // there is nothing racing it yet.
  if (!enabled && _store) _store.bumpGeneration();
  const shouldClear =
    !enabled &&
    (_dbTouchedThisSession || (await getAiActivityConfig()).keepAiActivityLog);
  await setAiActivityConfig({ keepAiActivityLog: enabled });
  if (shouldClear) return clearAiActivityLog();
  return { ok: true };
}

// Fire-and-forget: called once from app bootstrap so the retention window
// (RETENTION_DAYS/RETENTION_MAX_SPANS) gets enforced promptly at launch
// rather than waiting for the 500th insert of a session that might make
// very few AI calls (nit, #118). A no-op while the setting is off, and
// never throws — pruning must never be able to break app startup.
export async function pruneAiActivityLogIfEnabled(): Promise<void> {
  try {
    const { keepAiActivityLog } = await getAiActivityConfig();
    if (!keepAiActivityLog) return;
    await getStoreSingleton().prune();
  } catch {
    // best-effort only
  }
}

// Test-only: forces the next getActiveTraceStore() call to build a fresh
// SqliteTraceStore instead of reusing the module-level singleton.
export function resetTraceRuntimeForTests(): void {
  _store?.dispose();
  _store = null;
  _dbTouchedThisSession = false;
}
