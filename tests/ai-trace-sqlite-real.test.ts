// Real-SQLite coverage for the M1/H2 (#118) pooled-connection fixes: the
// fake-DB tests elsewhere in this suite prove the *shape* of the SQL (no
// BEGIN/COMMIT, set-based deletes, chunked multi-row INSERTs), but they
// can't prove those statements actually behave correctly against real
// SQLite when spread across several physical connections the way
// tauri-plugin-sql's pool spreads them. `node:sqlite` (DatabaseSync)
// shipped in Node 22.5 — no new dependency — so this file builds a tiny
// pool of 3 separate connections to the same temp-file database and
// round-robins statements across them, the same way sqlx's pool does,
// then runs the store's real flush/clearAll/prune logic against it.
//
// CI (.github/workflows/ci.yml) uses `node-version: 22`, which resolves
// to a current 22.x (>= 22.5), so these tests run in CI. They skip on
// Node 20 (used in some local environments) because `node:sqlite` is
// not built in there; that is intentional, not a CI gap.
import { describe, it, expect, afterEach } from "vitest";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SqliteTraceStore,
  RETENTION_DAYS,
  ORPHAN_OUTCOME_GRACE_MS,
} from "../src/lib/ai-trace/sqlite-store";
import { runMigrations, ensureMeta } from "../src/db/trace-client";
import type { TraceDb } from "../src/db/trace-client";
import type { OutcomeRecord, SpanRecord } from "../src/lib/ai-trace/types";

// node:sqlite is built into Node >= 22.5 (CI uses Node 22). Load it
// lazily so this file is skipped (not a failing import) on Node 20.
type DatabaseSyncCtor = typeof import("node:sqlite").DatabaseSync;
let DatabaseSync: DatabaseSyncCtor | undefined;
try {
  DatabaseSync = (
    createRequire(import.meta.url)("node:sqlite") as {
      DatabaseSync: DatabaseSyncCtor;
    }
  ).DatabaseSync;
} catch {
  DatabaseSync = undefined;
}

// Mirrors tauri-plugin-sql (sqlx): several real connections to the same
// file, each execute()/select() call handed to whichever is next in the
// rotation — never the one the previous statement used.
class ConnectionPool {
  private readonly connections: InstanceType<DatabaseSyncCtor>[];
  private next = 0;

  constructor(path: string, size: number) {
    this.connections = Array.from(
      { length: size },
      () => new DatabaseSync!(path),
    );
  }

  pick(): InstanceType<DatabaseSyncCtor> {
    const db = this.connections[this.next % this.connections.length];
    this.next += 1;
    return db;
  }

  closeAll(): void {
    for (const c of this.connections) c.close();
  }
}

function makePooledTraceDb(pool: ConnectionPool): TraceDb {
  return {
    async execute(sql: string, params: unknown[]) {
      pool
        .pick()
        .prepare(sql)
        .run(...(params as never[]));
    },
    async select<T>(sql: string, params: unknown[]) {
      return pool
        .pick()
        .prepare(sql)
        .all(...(params as never[])) as T;
    },
  };
}

function randomHex(bytes: number): string {
  let out = "";
  for (let i = 0; i < bytes; i++)
    out += Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0");
  return out;
}

async function readSalt(db: TraceDb): Promise<string> {
  const rows = await db.select<{ value: string }[]>(
    `SELECT value FROM ai_trace_meta WHERE key = 'install_salt'`,
    [],
  );
  return rows[0]?.value ?? "";
}

function makeSpan(id: string, startedAt = Date.now()): SpanRecord {
  return {
    spanId: id,
    traceId: id,
    startedAt,
    feature: "lyrics",
    operation: "stream_suggestion",
    provider: "openai",
    locality: "cloud",
    requestModel: "gpt-4.1-mini",
    cacheHit: false,
    attempts: 1,
    status: "ok",
  };
}

function makeOutcome(
  suggestionId: string,
  overrides: Partial<OutcomeRecord> = {},
): OutcomeRecord {
  return {
    suggestionId,
    spanId: "span-1",
    candidateIndex: 0,
    outcome: "rejected",
    tag: null,
    decidedAt: Date.now(),
    latencyToDecisionMs: 500,
    feedbackMode: null,
    surface: null,
    trigger: null,
    candidateKind: null,
    ...overrides,
  };
}

describe.skipIf(!DatabaseSync)(
  "SqliteTraceStore against a real multi-connection SQLite pool (node:sqlite, M1/H2 #118)",
  () => {
    let dir: string;
    let pool: ConnectionPool;
    let db: TraceDb;
    let stores: SqliteTraceStore[] = [];

    async function setup(): Promise<void> {
      dir = mkdtempSync(join(tmpdir(), "ai-trace-real-"));
      pool = new ConnectionPool(join(dir, "ai-traces.db"), 3);
      db = makePooledTraceDb(pool);
      await runMigrations(db);
      await ensureMeta(db);
    }

    afterEach(() => {
      stores.forEach((s) => s.dispose());
      stores = [];
      pool?.closeAll();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("(c) a normal flush writes the expected rows via multi-row INSERTs", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);
      await store.prune(); // let the constructor's own startup prune land

      for (let i = 0; i < 5; i++) store.write(makeSpan(`span-${i}`));
      await store.flush();

      const rows = await db.select<{ span_id: string }[]>(
        `SELECT span_id FROM ai_spans ORDER BY span_id`,
        [],
      );
      expect(rows.map((r) => r.span_id)).toEqual([
        "span-0",
        "span-1",
        "span-2",
        "span-3",
        "span-4",
      ]);
    });

    it("(a) a flush interrupted by a disable between its spans and attempts statements leaves no trace rows once cleared", async () => {
      await setup();
      const storeRef: { current?: SqliteTraceStore } = {};
      // Hooks the adapter to bump the store's generation (disable) the
      // instant the spans INSERT lands, before the attempts INSERT (the
      // "next statement") gets a chance to run.
      let disabledAfterSpansInsert = false;
      const hookedDb: TraceDb = {
        async execute(sql: string, params: unknown[]) {
          pool
            .pick()
            .prepare(sql)
            .run(...(params as never[]));
          if (
            !disabledAfterSpansInsert &&
            sql.includes("INSERT INTO ai_spans")
          ) {
            disabledAfterSpansInsert = true;
            storeRef.current?.bumpGeneration();
          }
        },
        async select<T>(sql: string, params: unknown[]) {
          return pool
            .pick()
            .prepare(sql)
            .all(...(params as never[])) as T;
        },
      };
      const store = new SqliteTraceStore(async () => hookedDb);
      storeRef.current = store;
      stores.push(store);
      await store.prune();

      store.write(makeSpan("interrupted-span"));
      store.writeAttempt({
        spanId: "interrupted-span",
        attempt: 1,
        startedAt: Date.now(),
        status: "ok",
      });
      await store.flush();

      // The attempts INSERT must never have run — the spans INSERT's own
      // disable landed before the pre-statement check ahead of it.
      const attemptRows = await db.select<unknown[]>(
        `SELECT * FROM ai_attempts`,
        [],
      );
      expect(attemptRows).toHaveLength(0);

      // The span itself did land (its INSERT was already issued before the
      // disable), but a subsequent clear must still wipe it — "leaves no
      // trace rows" is the end state after clearAll runs, not a guarantee
      // that an in-flight statement rolls itself back.
      const result = await store.clearAll();
      expect(result.ok).toBe(true);
      const spanRows = await db.select<unknown[]>(`SELECT * FROM ai_spans`, []);
      expect(spanRows).toHaveLength(0);
    });

    it("(b) clearAll deletes every row, VACUUMs, and rotates the salt", async () => {
      await setup();
      const store = new SqliteTraceStore(
        async () => db,
        async () => {
          await db.execute(
            `INSERT INTO ai_trace_meta (key, value) VALUES ('install_salt', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
            [randomHex(32)],
          );
        },
      );
      stores.push(store);
      await store.prune();

      for (let i = 0; i < 3; i++) store.write(makeSpan(`clear-me-${i}`));
      store.writeAttempt({
        spanId: "clear-me-0",
        attempt: 1,
        startedAt: Date.now(),
        status: "ok",
      });
      await store.flush();
      expect(await store.count()).toBeGreaterThan(0);
      const saltBefore = await readSalt(db);

      const result = await store.clearAll();

      expect(result).toEqual({ ok: true });
      const spanRows = await db.select<unknown[]>(`SELECT * FROM ai_spans`, []);
      const attemptRows = await db.select<unknown[]>(
        `SELECT * FROM ai_attempts`,
        [],
      );
      expect(spanRows).toHaveLength(0);
      expect(attemptRows).toHaveLength(0);
      const metaRows = await db.select<{ key: string }[]>(
        `SELECT key FROM ai_trace_meta`,
        [],
      );
      expect(metaRows.some((r) => r.key === "schema_version")).toBe(true);
      const saltAfter = await readSalt(db);
      expect(saltAfter).not.toBe(saltBefore);
      expect(saltAfter).toHaveLength(64);
    });

    it("(d) prune deletes only spans past the retention window via set-based SQL, cascades to their attempts, and never touches an orphan attempt whose span row doesn't exist", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);

      const oldCutoff = Date.now() - (RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000;
      // Two old spans, each with a matching attempt — both should be pruned.
      await db.execute(
        `INSERT INTO ai_spans (span_id, trace_id, started_at, feature, operation, provider, locality, request_model, cache_hit, attempts, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?), (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          "old-1",
          "old-1",
          oldCutoff,
          "lyrics",
          "op",
          "openai",
          "cloud",
          "m",
          0,
          1,
          "ok",
          "old-2",
          "old-2",
          oldCutoff,
          "lyrics",
          "op",
          "openai",
          "cloud",
          "m",
          0,
          1,
          "ok",
        ],
      );
      await db.execute(
        `INSERT INTO ai_attempts (span_id, attempt, started_at, status) VALUES (?,?,?,?), (?,?,?,?)`,
        ["old-1", 1, oldCutoff, "ok", "old-2", 1, oldCutoff, "ok"],
      );
      // A fresh span that must survive.
      await db.execute(
        `INSERT INTO ai_spans (span_id, trace_id, started_at, feature, operation, provider, locality, request_model, cache_hit, attempts, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          "fresh-1",
          "fresh-1",
          Date.now(),
          "lyrics",
          "op",
          "openai",
          "cloud",
          "m",
          0,
          1,
          "ok",
        ],
      );
      // An orphan attempt whose span was never flushed (no ai_spans row at
      // all) — must survive prune: it can never match the
      // "span_id IN (SELECT span_id FROM ai_spans WHERE ...)" subquery used
      // for the doomed set, unlike a "NOT IN ai_spans" condition which would
      // have wrongly swept it up.
      await db.execute(
        `INSERT INTO ai_attempts (span_id, attempt, started_at, status) VALUES (?,?,?,?)`,
        ["buffered-not-yet-flushed", 1, Date.now(), "ok"],
      );

      await store.prune();

      const remainingSpans = await db.select<{ span_id: string }[]>(
        `SELECT span_id FROM ai_spans ORDER BY span_id`,
        [],
      );
      expect(remainingSpans.map((r) => r.span_id)).toEqual(["fresh-1"]);

      const remainingAttempts = await db.select<{ span_id: string }[]>(
        `SELECT span_id FROM ai_attempts ORDER BY span_id`,
        [],
      );
      expect(remainingAttempts.map((r) => r.span_id)).toEqual([
        "buffered-not-yet-flushed",
      ]);
    });

    it("(e) writeOutcome upserts: a later write for the same suggestion_id lands as an UPDATE of the same row, not a second row (T3, #91)", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);
      await store.prune();

      store.writeOutcome(
        makeOutcome("span-1:0", { outcome: "rejected", tag: null }),
      );
      await store.flush();
      store.writeOutcome(
        makeOutcome("span-1:0", { outcome: "rejected", tag: "too_cheesy" }),
      );
      await store.flush();

      const rows = await db.select<
        { suggestion_id: string; outcome: string; tag: string | null }[]
      >(`SELECT suggestion_id, outcome, tag FROM ai_outcomes`, []);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        suggestion_id: "span-1:0",
        outcome: "rejected",
        tag: "too_cheesy",
      });
    });

    it("(f) clearAll deletes every ai_outcomes row alongside spans/attempts", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);
      await store.prune();

      store.writeOutcome(makeOutcome("span-1:0"));
      await store.flush();
      expect(
        (await db.select<unknown[]>(`SELECT * FROM ai_outcomes`, [])).length,
      ).toBeGreaterThan(0);

      const result = await store.clearAll();

      expect(result.ok).toBe(true);
      const outcomeRows = await db.select<unknown[]>(
        `SELECT * FROM ai_outcomes`,
        [],
      );
      expect(outcomeRows).toHaveLength(0);
    });

    it("(g) prune cascades to ai_outcomes the same way it cascades to ai_attempts — an outcome whose span is past retention is deleted, one whose span is fresh (or whose span was never flushed) survives", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);

      const oldCutoff = Date.now() - (RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000;
      await db.execute(
        `INSERT INTO ai_spans (span_id, trace_id, started_at, feature, operation, provider, locality, request_model, cache_hit, attempts, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          "old-1",
          "old-1",
          oldCutoff,
          "lyrics",
          "op",
          "openai",
          "cloud",
          "m",
          0,
          1,
          "ok",
        ],
      );
      await db.execute(
        `INSERT INTO ai_spans (span_id, trace_id, started_at, feature, operation, provider, locality, request_model, cache_hit, attempts, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [
          "fresh-1",
          "fresh-1",
          Date.now(),
          "lyrics",
          "op",
          "openai",
          "cloud",
          "m",
          0,
          1,
          "ok",
        ],
      );
      await db.execute(
        `INSERT INTO ai_outcomes (suggestion_id, span_id, candidate_index, outcome, tag, decided_at, latency_to_decision_ms)
       VALUES (?,?,?,?,?,?,?), (?,?,?,?,?,?,?), (?,?,?,?,?,?,?)`,
        [
          "old-1:0",
          "old-1",
          0,
          "rejected",
          null,
          oldCutoff,
          100,
          "fresh-1:0",
          "fresh-1",
          0,
          "accepted",
          null,
          Date.now(),
          50,
          "buffered-not-yet-flushed:0",
          "buffered-not-yet-flushed",
          0,
          "dismissed",
          null,
          Date.now(),
          10,
        ],
      );

      await store.prune();

      const remaining = await db.select<{ suggestion_id: string }[]>(
        `SELECT suggestion_id FROM ai_outcomes ORDER BY suggestion_id`,
        [],
      );
      expect(remaining.map((r) => r.suggestion_id)).toEqual([
        "buffered-not-yet-flushed:0",
        "fresh-1:0",
      ]);
    });

    it("(h) prune deletes leftover outcomes whose span is gone and older than the grace window (Clear log while a suggestion was still on screen), but keeps a fresh spannless outcome", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);

      const staleAt = Date.now() - ORPHAN_OUTCOME_GRACE_MS - 5_000;
      const freshAt = Date.now();
      await db.execute(
        `INSERT INTO ai_outcomes (suggestion_id, span_id, candidate_index, outcome, tag, decided_at, latency_to_decision_ms)
       VALUES (?,?,?,?,?,?,?), (?,?,?,?,?,?,?)`,
        [
          "stale-orphan:0",
          "already-cleared",
          0,
          "expired",
          null,
          staleAt,
          600_000,
          "fresh-orphan:0",
          "buffered-not-yet-flushed",
          0,
          "dismissed",
          null,
          freshAt,
          10,
        ],
      );

      await store.prune();

      const remaining = await db.select<{ suggestion_id: string }[]>(
        `SELECT suggestion_id FROM ai_outcomes ORDER BY suggestion_id`,
        [],
      );
      expect(remaining.map((r) => r.suggestion_id)).toEqual(["fresh-orphan:0"]);
    });

    it("(i) two writes for the same suggestion_id in ONE flush batch upsert to a single row — the later one wins, no UNIQUE failure (T3, #91 review)", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);
      await store.prune();

      store.writeOutcome(
        makeOutcome("span-1:0", { outcome: "dismissed", tag: null }),
      );
      store.writeOutcome(
        makeOutcome("span-1:0", { outcome: "rejected", tag: "too_cheesy" }),
      );
      await store.flush();

      const rows = await db.select<
        { suggestion_id: string; outcome: string; tag: string | null }[]
      >(`SELECT suggestion_id, outcome, tag FROM ai_outcomes`, []);
      expect(rows).toEqual([
        { suggestion_id: "span-1:0", outcome: "rejected", tag: "too_cheesy" },
      ]);
    });

    it("(j) the show-time context columns and a NULL latency round-trip (T3, #91 review M2/M3)", async () => {
      await setup();
      const store = new SqliteTraceStore(async () => db);
      stores.push(store);
      await store.prune();

      store.writeOutcome(
        makeOutcome("span-1:1", {
          outcome: "not_chosen",
          latencyToDecisionMs: null,
          feedbackMode: "tagged",
          surface: "next_word",
          trigger: "debounce",
          candidateKind: "rhyme",
        }),
      );
      await store.flush();

      const [row] = await db.select<Record<string, unknown>[]>(
        `SELECT outcome, latency_to_decision_ms, feedback_mode, surface, trigger, candidate_kind FROM ai_outcomes`,
        [],
      );
      expect(row).toEqual({
        outcome: "not_chosen",
        latency_to_decision_ms: null,
        feedback_mode: "tagged",
        surface: "next_word",
        trigger: "debounce",
        candidate_kind: "rhyme",
      });
    });

    it("(k) runMigrations adds the new ai_outcomes columns to a T2-era table, keeps its rows, and is idempotent", async () => {
      dir = mkdtempSync(join(tmpdir(), "ai-trace-real-"));
      pool = new ConnectionPool(join(dir, "ai-traces.db"), 3);
      db = makePooledTraceDb(pool);
      await db.execute(
        `CREATE TABLE ai_outcomes (
          suggestion_id TEXT PRIMARY KEY,
          span_id TEXT NOT NULL,
          candidate_index INTEGER NOT NULL,
          outcome TEXT NOT NULL,
          tag TEXT,
          decided_at INTEGER NOT NULL,
          latency_to_decision_ms INTEGER
        )`,
        [],
      );
      await db.execute(
        `INSERT INTO ai_outcomes VALUES ('old:0', 'old', 0, 'accepted', NULL, 1, 2)`,
        [],
      );

      await runMigrations(db);
      await runMigrations(db);

      const cols = await db.select<{ name: string }[]>(
        `PRAGMA table_info(ai_outcomes)`,
        [],
      );
      const names = cols.map((c) => c.name);
      for (const c of ["feedback_mode", "surface", "trigger", "candidate_kind"])
        expect(names.filter((n) => n === c)).toHaveLength(1);
      const rows = await db.select<{ suggestion_id: string; surface: null }[]>(
        `SELECT suggestion_id, surface FROM ai_outcomes`,
        [],
      );
      expect(rows).toEqual([{ suggestion_id: "old:0", surface: null }]);
    });
  },
);
