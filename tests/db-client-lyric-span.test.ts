import { describe, it, expect } from "vitest";
import type Database from "@tauri-apps/plugin-sql";
import { runMigrations } from "../src/db/client";

interface Call {
  sql: string;
  params: unknown[];
}

const ALTER_SQL = "ALTER TABLE lyric_style_events ADD COLUMN span_id TEXT";

function makeFakeRaw(
  failOn: Set<string> = new Set(),
  errorFor: Map<string, Error> = new Map(),
): {
  raw: Database;
  calls: Call[];
} {
  const calls: Call[] = [];
  const raw = {
    async execute(sql: string, params: unknown[]) {
      calls.push({ sql, params });
      if (errorFor.has(sql)) throw errorFor.get(sql);
      if (failOn.has(sql)) throw new Error("duplicate column name: span_id");
      return { rowsAffected: 0, lastInsertId: 0 };
    },
    async select() {
      return [] as never;
    },
  };
  return { raw: raw as unknown as Database, calls };
}

describe("runMigrations — lyric_style_events.span_id guarded ALTER (T3, #91)", () => {
  it("issues the guarded ALTER TABLE for span_id after creating lyric_style_events", async () => {
    const { raw, calls } = makeFakeRaw();

    await runMigrations(raw);

    const createIndex = calls.findIndex((c) =>
      c.sql.includes("CREATE TABLE IF NOT EXISTS lyric_style_events"),
    );
    const alterIndex = calls.findIndex((c) => c.sql === ALTER_SQL);
    expect(createIndex).toBeGreaterThan(-1);
    expect(alterIndex).toBeGreaterThan(createIndex);
  });

  it("is idempotent: re-running against a DB that already has the column swallows the duplicate-column error instead of throwing", async () => {
    const { raw } = makeFakeRaw(new Set([ALTER_SQL]));

    await expect(runMigrations(raw)).resolves.toBeUndefined();
  });

  it("re-throws unexpected ALTER errors rather than swallowing them", async () => {
    const { raw } = makeFakeRaw(
      new Set(),
      new Map([[ALTER_SQL, new Error("database is locked")]]),
    );

    await expect(runMigrations(raw)).rejects.toThrow("database is locked");
  });
});
