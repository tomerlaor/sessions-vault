import { describe, it, expect, vi } from "vitest";
import {
  DEFAULT_SCHEDULE,
  parseSchedule,
  nextRunAt,
  isDue,
  selectProjects,
  needsBackup,
  toggleSelectedProject,
  describeSchedule,
  summarizeRun,
  type BackupSchedule,
} from "../src/lib/backup-schedule";
import {
  parseSampleSettings,
  toSampleOptions,
  resolveTarget,
  runProjectBackup,
  DEFAULT_SAMPLE_SETTINGS,
} from "../src/lib/backup-runner";
import {
  runScheduledBackups,
  lastSuccessKey,
  type ScheduledRunDeps,
} from "../src/lib/scheduled-backup";
import type { Project, ProjectFile, BackupRecord } from "../src/types";

/** Local-time unix seconds, so tests don't depend on the machine's zone. */
function local(y: number, mo: number, d: number, h = 0, mi = 0): number {
  return Math.floor(new Date(y, mo - 1, d, h, mi).getTime() / 1000);
}

function sched(overrides: Partial<BackupSchedule> = {}): BackupSchedule {
  return { ...DEFAULT_SCHEDULE, ...overrides };
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: "p1",
    filePath: "/music/song/song.als",
    fileHash: null,
    title: "Song",
    daw: "ableton",
    dawVersion: null,
    bpm: null,
    key: null,
    timeSignature: null,
    trackCount: null,
    sizeBytes: 0,
    status: "draft",
    rating: null,
    notes: null,
    lyrics: null,
    todos: null,
    tabs: null,
    lyricsContext: null,
    aiOptOut: false,
    durationSecs: null,
    createdAt: 0,
    modifiedAt: 100,
    lastScannedAt: 0,
    tags: [],
    ...overrides,
  };
}

function file(overrides: Partial<ProjectFile>): ProjectFile {
  return {
    id: "f1",
    projectId: "p1",
    kind: "export",
    exportType: "mix",
    filePath: "/song/mix.wav",
    fileName: "mix.wav",
    sizeBytes: 1000,
    versionLabel: "v1",
    fileDate: 0,
    isFinal: false,
    linkedProjectId: null,
    sampleRate: null,
    bitDepth: null,
    channels: null,
    durationSecs: null,
    peakDb: null,
    clipped: false,
    lossy: false,
    mediaMissingCount: null,
    mediaExternalCount: null,
    note: null,
    createdAt: 0,
    ...overrides,
  };
}

describe("parseSchedule", () => {
  it("returns the defaults for nothing stored or bad JSON", () => {
    expect(parseSchedule(null)).toEqual(DEFAULT_SCHEDULE);
    expect(parseSchedule("{not json")).toEqual(DEFAULT_SCHEDULE);
  });

  it("repairs invalid fields instead of failing", () => {
    const s = parseSchedule(
      JSON.stringify({
        enabled: true,
        frequency: "hourly",
        hour: 99,
        weekday: -1,
        destinations: ["local", "dropbox", "local"],
        scope: { kind: "selected", projectIds: ["a", 3] },
        skipUnchanged: "yes",
      }),
    );
    expect(s.enabled).toBe(true);
    expect(s.frequency).toBe("daily");
    expect(s.hour).toBe(DEFAULT_SCHEDULE.hour);
    expect(s.weekday).toBe(DEFAULT_SCHEDULE.weekday);
    expect(s.destinations).toEqual(["local"]);
    expect(s.scope).toEqual({ kind: "selected", projectIds: ["a"] });
    expect(s.skipUnchanged).toBe(true);
  });

  it("is off and local-only by default", () => {
    expect(DEFAULT_SCHEDULE.enabled).toBe(false);
    expect(DEFAULT_SCHEDULE.destinations).toEqual(["local"]);
  });
});

describe("nextRunAt", () => {
  it("daily: later today if the hour hasn't passed, else tomorrow", () => {
    const s = sched({ hour: 3 });
    expect(nextRunAt(s, local(2026, 12, 16, 1))).toBe(local(2026, 12, 16, 3));
    expect(nextRunAt(s, local(2026, 12, 16, 3))).toBe(local(2026, 12, 17, 3));
    expect(nextRunAt(s, local(2026, 12, 16, 22))).toBe(local(2026, 12, 17, 3));
  });

  it("weekly: the next matching weekday at the hour", () => {
    // 2026-12-16 is a Wednesday (3); Sunday is 0.
    const s = sched({ frequency: "weekly", weekday: 0, hour: 9 });
    expect(nextRunAt(s, local(2026, 12, 16, 12))).toBe(local(2026, 12, 20, 9));
    const wed = sched({ frequency: "weekly", weekday: 3, hour: 9 });
    expect(nextRunAt(wed, local(2026, 12, 16, 8))).toBe(local(2026, 12, 16, 9));
    expect(nextRunAt(wed, local(2026, 12, 16, 9))).toBe(local(2026, 12, 23, 9));
  });
});

describe("isDue", () => {
  const on = sched({ enabled: true, hour: 3 });

  it("never runs while off, without destinations, or never enabled", () => {
    const later = local(2026, 12, 20);
    expect(isDue({ ...on, enabled: false, enabledAt: 0 }, later)).toBe(false);
    expect(isDue({ ...on, destinations: [], enabledAt: 0 }, later)).toBe(false);
    expect(isDue({ ...on, enabledAt: null }, later)).toBe(false);
  });

  it("waits for the first slot after being turned on", () => {
    const s = { ...on, enabledAt: local(2026, 12, 16, 10) };
    expect(isDue(s, local(2026, 12, 16, 23))).toBe(false);
    expect(isDue(s, local(2026, 12, 17, 3))).toBe(true);
  });

  it("catches up once after days closed, then waits for the next slot", () => {
    const s = { ...on, enabledAt: 0, lastRunAt: local(2026, 12, 10, 3) };
    const reopened = local(2026, 12, 16, 15);
    expect(isDue(s, reopened)).toBe(true);
    const afterRun = { ...s, lastRunAt: reopened };
    expect(isDue(afterRun, local(2026, 12, 16, 20))).toBe(false);
    expect(isDue(afterRun, local(2026, 12, 17, 3))).toBe(true);
  });
});

describe("selectProjects and needsBackup", () => {
  const a = project({ id: "a", tags: ["Album"] });
  const b = project({ id: "b", tags: ["demo"] });

  it("selects by scope", () => {
    expect(selectProjects([a, b], { kind: "all" })).toEqual([a, b]);
    expect(selectProjects([a, b], { kind: "tag", tag: "album" })).toEqual([a]);
    expect(selectProjects([a, b], { kind: "tag", tag: " " })).toEqual([]);
    expect(
      selectProjects([a, b], { kind: "selected", projectIds: ["b"] }),
    ).toEqual([b]);
  });

  it("skips an unchanged project only when asked to", () => {
    expect(needsBackup({ modifiedAt: 100 }, null, true)).toBe(true);
    expect(needsBackup({ modifiedAt: 100 }, 200, true)).toBe(false);
    expect(needsBackup({ modifiedAt: 300 }, 200, true)).toBe(true);
    expect(needsBackup({ modifiedAt: 100 }, 200, false)).toBe(true);
  });

  it("toggles a project in a selected scope only", () => {
    expect(
      toggleSelectedProject({ kind: "selected", projectIds: [] }, "a", true),
    ).toEqual({ kind: "selected", projectIds: ["a"] });
    expect(
      toggleSelectedProject(
        { kind: "selected", projectIds: ["a", "b"] },
        "a",
        false,
      ),
    ).toEqual({ kind: "selected", projectIds: ["b"] });
    expect(toggleSelectedProject({ kind: "all" }, "a", true)).toEqual({
      kind: "all",
    });
  });

  it("describes the schedule and a run", () => {
    expect(describeSchedule(sched({ hour: 3 }))).toBe("Every day at 03:00");
    expect(
      describeSchedule(sched({ frequency: "weekly", weekday: 1, hour: 22 })),
    ).toBe("Every Monday at 22:00");
    expect(
      summarizeRun({
        at: 0,
        ok: 2,
        partial: 1,
        failed: 0,
        skipped: 4,
        unconfigured: ["gdrive"],
        errors: [],
      }),
    ).toBe("2 ok, 1 partial, 4 unchanged, Google Drive not set up");
  });
});

describe("sample settings", () => {
  it("defaults to including samples with a 2 GB cap", () => {
    expect(parseSampleSettings(null)).toEqual(DEFAULT_SAMPLE_SETTINGS);
    expect(DEFAULT_SAMPLE_SETTINGS).toEqual({
      include: true,
      maxTotalBytes: 2 * 1024 ** 3,
    });
  });

  it("keeps an explicit no-limit and turns off cleanly", () => {
    expect(
      parseSampleSettings(
        JSON.stringify({ include: false, maxTotalBytes: null }),
      ),
    ).toEqual({ include: false, maxTotalBytes: null });
    expect(toSampleOptions({ include: false, maxTotalBytes: 5 })).toBeNull();
    expect(toSampleOptions({ include: true, maxTotalBytes: null })).toEqual({
      maxTotalBytes: null,
    });
    expect(toSampleOptions(null)).toBeNull();
  });
});

describe("resolveTarget", () => {
  it("needs a folder for local", () => {
    const none = { localDir: null, gdriveFolderDir: null, gdriveApi: null };
    expect(resolveTarget("local", none)).toBeNull();
    expect(resolveTarget("local", { ...none, localDir: "/bk" })).toEqual({
      kind: "local",
      destinationDir: "/bk",
    });
  });

  it("prefers the Drive synced folder over the API, like the button", () => {
    const api = { clientId: "cid", connected: true };
    expect(
      resolveTarget("gdrive", {
        localDir: null,
        gdriveFolderDir: "/Drive",
        gdriveApi: api,
      }),
    ).toEqual({ kind: "gdrive-folder", destinationDir: "/Drive" });
    expect(
      resolveTarget("gdrive", {
        localDir: null,
        gdriveFolderDir: null,
        gdriveApi: api,
      }),
    ).toEqual({ kind: "gdrive-api", clientId: "cid" });
    expect(
      resolveTarget("gdrive", {
        localDir: null,
        gdriveFolderDir: null,
        gdriveApi: { clientId: "cid", connected: false },
      }),
    ).toBeNull();
  });
});

describe("runProjectBackup", () => {
  it("passes samples to the command and records the result", async () => {
    const invoke = vi.fn().mockResolvedValue({
      provider: "local",
      destination: "/bk/song.zip",
      sizeBytes: 10,
      checksum: "abc",
      status: "partial",
      missingCount: 1,
      manifestJson: "{}",
    });
    const insertBackup = vi.fn().mockResolvedValue(undefined);
    const out = await runProjectBackup(
      project(),
      { kind: "local", destinationDir: "/bk" },
      [],
      ["export:mix"],
      { include: true, maxTotalBytes: 42 },
      { invoke, insertBackup, now: () => 7 },
    );
    expect(out).toEqual({ status: "partial", missingCount: 1 });
    expect(invoke).toHaveBeenCalledWith(
      "backup_local",
      expect.objectContaining({
        destinationDir: "/bk",
        samples: { maxTotalBytes: 42 },
      }),
    );
    expect(insertBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "local",
        status: "partial",
        snapshotAt: 7,
        stages: '["export:mix"]',
      }),
    );
  });

  it("records a failure instead of throwing", async () => {
    const invoke = vi.fn().mockRejectedValue(new Error("token expired"));
    const insertBackup = vi.fn().mockResolvedValue(undefined);
    const out = await runProjectBackup(
      project(),
      { kind: "gdrive-api", clientId: "cid" },
      [],
      [],
      null,
      { invoke, insertBackup, now: () => 7 },
    );
    expect(out).toEqual({ status: "failed", error: "token expired" });
    expect(invoke).toHaveBeenCalledWith(
      "backup_gdrive",
      expect.objectContaining({ clientId: "cid", samples: null }),
    );
    expect(insertBackup).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: "gdrive",
        status: "failed",
        errorMsg: "token expired",
      }),
    );
  });
});

describe("runScheduledBackups", () => {
  function deps(overrides: Partial<ScheduledRunDeps> = {}): {
    d: ScheduledRunDeps;
    invoke: ReturnType<typeof vi.fn>;
    inserted: Omit<BackupRecord, "id">[];
  } {
    const inserted: Omit<BackupRecord, "id">[] = [];
    const invoke = vi.fn(
      async (_cmd: string, args: Record<string, unknown>) => {
        if (args.projectId === "bad") throw new Error("disk full");
        return {
          provider: "x",
          destination: "/bk/z.zip",
          sizeBytes: 1,
          checksum: "c",
          status: "ok",
          missingCount: 0,
          manifestJson: "{}",
        };
      },
    );
    const d: ScheduledRunDeps = {
      getProjects: async () => [
        project({ id: "fresh", title: "Fresh", modifiedAt: 500 }),
        project({ id: "old", title: "Old", modifiedAt: 100 }),
        project({ id: "bad", title: "Bad", modifiedAt: 500 }),
      ],
      listFiles: async () => [
        file({ id: "m", kind: "mix_project", exportType: null }),
        file({ id: "s", exportType: "stems", sizeBytes: 5 * 1024 ** 3 }),
      ],
      getLastSuccess: async () =>
        new Map([[lastSuccessKey("old", "local"), 200]]),
      getStageSelection: async () => null,
      getSampleSettings: async () => DEFAULT_SAMPLE_SETTINGS,
      getTargetConfig: async () => ({
        localDir: "/bk",
        gdriveFolderDir: null,
        gdriveApi: null,
      }),
      insertBackup: async (r) => {
        inserted.push(r);
      },
      invoke: invoke as ScheduledRunDeps["invoke"],
      now: () => 9,
      ...overrides,
    };
    return { d, invoke, inserted };
  }

  it("backs up changed projects, skips unchanged, reports failures", async () => {
    const { d, invoke, inserted } = deps();
    const summary = await runScheduledBackups(
      sched({ enabled: true, destinations: ["local", "gdrive"] }),
      1000,
      d,
    );
    expect(summary).toEqual({
      at: 1000,
      ok: 1,
      partial: 0,
      failed: 1,
      skipped: 1,
      unconfigured: ["gdrive"],
      errors: ["Bad: disk full"],
    });
    expect(inserted.map((r) => [r.projectId, r.status])).toEqual([
      ["fresh", "ok"],
      ["bad", "failed"],
    ]);
    // Default stage rule: the heavy stem set is left out.
    const files = (invoke.mock.calls[0][1] as { files: { kind: string }[] })
      .files;
    expect(files.map((f) => f.kind)).toEqual(["mix_project"]);
  });

  it("does nothing when no destination is set up", async () => {
    const { d, invoke } = deps({
      getTargetConfig: async () => ({
        localDir: null,
        gdriveFolderDir: null,
        gdriveApi: null,
      }),
    });
    const summary = await runScheduledBackups(
      sched({ enabled: true }),
      1000,
      d,
    );
    expect(summary.unconfigured).toEqual(["local"]);
    expect(invoke).not.toHaveBeenCalled();
  });
});
