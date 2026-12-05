import { describe, it, expect, vi } from "vitest";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "../src/db/schema";

interface Call {
  sql: string;
  params: unknown[];
}

function makeFakeDb(): { db: ReturnType<typeof drizzle>; calls: Call[] } {
  const calls: Call[] = [];
  const db = drizzle(
    async (sql, params) => {
      calls.push({ sql, params: params as unknown[] });
      return { rows: [] };
    },
    { schema },
  );
  return { db, calls };
}

const { getDbMock } = vi.hoisted(() => ({ getDbMock: vi.fn() }));
vi.mock("../src/db/client", () => ({ getDb: getDbMock }));

import {
  logStyleEvent,
  clearStyleEventSpanIds,
} from "../src/db/queries/lyrics-ai";

// T3 (#91): lyric_style_events.span_id links a style event to the ai_spans
// row that produced its suggestion. Follows the existing db query test
// pattern of mocking getDb() with a drizzle sqlite-proxy instance backed by
// a hand-rolled fake connection (see tests/trace-client.test.ts for the
// equivalent pattern against the trace DB).
describe("logStyleEvent passes span_id through (T3, #91)", () => {
  it("includes the given spanId in the inserted row", async () => {
    const { db, calls } = makeFakeDb();
    getDbMock.mockResolvedValue(db);

    await logStyleEvent({
      projectId: "p1",
      suggestionText: "la la la",
      mode: "completion",
      accepted: true,
      tag: null,
      spanId: "span-xyz",
    });

    const insertCall = calls.find((c) => c.sql.includes("lyric_style_events"));
    expect(insertCall).toBeDefined();
    expect(insertCall?.params).toContain("span-xyz");
  });

  it("stores null when tracing was off (no span id) at the time", async () => {
    const { db, calls } = makeFakeDb();
    getDbMock.mockResolvedValue(db);

    await logStyleEvent({
      projectId: null,
      suggestionText: "la la la",
      mode: "completion",
      accepted: false,
      tag: null,
      spanId: null,
    });

    const insertCall = calls.find((c) => c.sql.includes("lyric_style_events"));
    expect(insertCall).toBeDefined();
    // Drizzle binds an explicit null for the column rather than omitting
    // the bound parameter entirely.
    expect(insertCall?.params).toContain(null);
  });
});

describe("clearStyleEventSpanIds (T3, #91)", () => {
  it("nulls lyric_style_events.span_id on every row that still has one", async () => {
    const { db, calls } = makeFakeDb();
    getDbMock.mockResolvedValue(db);

    await clearStyleEventSpanIds();

    const updateCall = calls.find((c) =>
      /update\s+"?lyric_style_events/i.test(c.sql),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall?.sql.toLowerCase()).toContain("span_id");
    expect(updateCall?.params).toContain(null);
  });
});
