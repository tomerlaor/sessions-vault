import { describe, it, expect, afterEach } from "vitest";
import type Database from "@tauri-apps/plugin-sql";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMigrations } from "../src/db/client";

interface Call {
  sql: string;
  params: unknown[];
}

const ALTER_SQL = "ALTER TABLE lyric_style_events ADD COLUMN span_id TEXT";
function makeFakeRaw(opts?: {
  existingColumns?: string[];
  alterError?: Error;
}): {
  raw: Database;
  calls: Call[];
} {
  const calls: Call[] = [];
  const raw = {
    async execute(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      if (sql === ALTER_SQL && opts?.alterError) throw opts.alterError;
      return { rowsAffected: 0, lastInsertId: 0 };
    },
    async select<T>(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      if (/PRAGMA table_info\(lyric_style_events\)/i.test(sql)) {
        return (opts?.existingColumns ?? []).map((name) => ({ name })) as T;
      }
      return [] as T;
    },
  };
  return { raw: raw as unknown as Database, calls };
}

describe("runMigrations — lyric_style_events.span_id guarded ALTER (T3, #91)", () => {
  it("issues the ALTER TABLE for span_id after creating lyric_style_events, only when PRAGMA table_info says the column is missing", async () => {
    const { raw, calls } = makeFakeRaw({ existingColumns: [] });

    await runMigrations(raw);

    const createIndex = calls.findIndex((c) =>
      c.sql.includes("CREATE TABLE IF NOT EXISTS lyric_style_events"),
    );
    const pragmaIndex = calls.findIndex((c) =>
      /PRAGMA table_info\(lyric_style_events\)/i.test(c.sql),
    );
    const alterIndex = calls.findIndex((c) => c.sql === ALTER_SQL);
    expect(createIndex).toBeGreaterThan(-1);
    expect(pragmaIndex).toBeGreaterThan(createIndex);
    expect(alterIndex).toBeGreaterThan(pragmaIndex);
  });

  it("is idempotent: skips the ALTER when PRAGMA table_info already lists span_id", async () => {
    const { raw, calls } = makeFakeRaw({
      existingColumns: ["id", "span_id", "created_at"],
    });

    await expect(runMigrations(raw)).resolves.toBeUndefined();
    expect(calls.some((c) => c.sql === ALTER_SQL)).toBe(false);
    expect(
      calls.some((c) => /PRAGMA table_info\(lyric_style_events\)/i.test(c.sql)),
    ).toBe(true);
  });

  it("lets a real ALTER failure surface, instead of catching by error message", async () => {
    const { raw } = makeFakeRaw({
      existingColumns: [],
      alterError: new Error("database is locked"),
    });

    await expect(runMigrations(raw)).rejects.toThrow("database is locked");
  });
});

// Real-SQLite coverage, same node:sqlite harness as tests/ai-trace-sqlite-real.test.ts.
// CI uses Node 22 (node:sqlite since 22.5); these skip on Node 20.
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

describe.skipIf(!DatabaseSync)(
  "runMigrations lyric_style_events.span_id against real SQLite (node:sqlite)",
  () => {
    let dir: string;
    let db: InstanceType<DatabaseSyncCtor>;

    function makeRaw(): Database {
      return {
        async execute(sql: string, params: unknown[] = []) {
          db.prepare(sql).run(...(params as never[]));
          return { rowsAffected: 0, lastInsertId: 0 };
        },
        async select<T>(sql: string, params: unknown[] = []) {
          return db.prepare(sql).all(...(params as never[])) as T;
        },
      } as unknown as Database;
    }

    afterEach(() => {
      try {
        db?.close();
      } catch {
        // already closed
      }
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    it("adds span_id once, and a second run does not try to ALTER again or throw", async () => {
      dir = mkdtempSync(join(tmpdir(), "lyric-span-mig-"));
      db = new DatabaseSync!(join(dir, "sessions.db"));

      await runMigrations(makeRaw());
      const cols = db
        .prepare("PRAGMA table_info(lyric_style_events)")
        .all() as { name: string }[];
      expect(cols.some((c) => c.name === "span_id")).toBe(true);

      await expect(runMigrations(makeRaw())).resolves.toBeUndefined();
      const colsAgain = db
        .prepare("PRAGMA table_info(lyric_style_events)")
        .all() as { name: string }[];
      expect(colsAgain.filter((c) => c.name === "span_id")).toHaveLength(1);
    });
  },
);
