// Scheduled backups: the stored schedule and the pure rules for when it is
// due and which projects it covers. The runner (scheduled-backup.ts) and the
// hook that drives it (useBackupScheduler.ts) hold no rules of their own.

import type { Project } from "../types";

export type BackupDestination = "local" | "gdrive";

export type ScheduleFrequency = "daily" | "weekly";

/** Which projects a scheduled run covers. `tag` matches a tag by name
 * (case-insensitive); `selected` is the list ticked in each project's
 * History tab. */
export type ScheduleScope =
  | { kind: "all" }
  | { kind: "tag"; tag: string }
  | { kind: "selected"; projectIds: string[] };

export interface ScheduleRunSummary {
  /** Unix seconds when the run started. */
  at: number;
  ok: number;
  partial: number;
  failed: number;
  /** Projects left out because nothing changed since their last backup. */
  skipped: number;
  /** Destinations that weren't set up when the run started. */
  unconfigured: BackupDestination[];
  /** The first few error messages, for Settings. */
  errors: string[];
}

export interface BackupSchedule {
  enabled: boolean;
  frequency: ScheduleFrequency;
  /** Local hour of day, 0-23. */
  hour: number;
  /** For weekly: 0 = Sunday ... 6 = Saturday (Date#getDay). */
  weekday: number;
  destinations: BackupDestination[];
  scope: ScheduleScope;
  /** Leave out a project whose file hasn't changed since its last
   * successful backup to that destination. */
  skipUnchanged: boolean;
  /** Unix seconds when the schedule was last turned on: the first run is the
   * first slot after this, never immediately. */
  enabledAt: number | null;
  /** Unix seconds when the last run started. */
  lastRunAt: number | null;
  lastRun: ScheduleRunSummary | null;
}

export const DEFAULT_SCHEDULE: BackupSchedule = {
  enabled: false,
  frequency: "daily",
  hour: 3,
  weekday: 0,
  destinations: ["local"],
  scope: { kind: "all" },
  skipUnchanged: true,
  enabledAt: null,
  lastRunAt: null,
  lastRun: null,
};

function clampInt(n: unknown, min: number, max: number, fallback: number) {
  return typeof n === "number" && Number.isInteger(n) && n >= min && n <= max
    ? n
    : fallback;
}

function parseScope(raw: unknown): ScheduleScope {
  const s = raw as Partial<ScheduleScope> | null | undefined;
  if (s?.kind === "tag" && typeof (s as { tag?: unknown }).tag === "string") {
    return { kind: "tag", tag: (s as { tag: string }).tag };
  }
  if (s?.kind === "selected") {
    const ids = (s as { projectIds?: unknown }).projectIds;
    return {
      kind: "selected",
      projectIds: Array.isArray(ids)
        ? ids.filter((x): x is string => typeof x === "string")
        : [],
    };
  }
  return { kind: "all" };
}

/** Reads a stored schedule, filling anything missing or invalid from the
 * defaults so an older or hand-edited row never breaks the scheduler. */
export function parseSchedule(json: string | null | undefined): BackupSchedule {
  if (!json) return { ...DEFAULT_SCHEDULE };
  let raw: Partial<BackupSchedule>;
  try {
    raw = JSON.parse(json) as Partial<BackupSchedule>;
  } catch {
    return { ...DEFAULT_SCHEDULE };
  }
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SCHEDULE };
  const destinations = Array.isArray(raw.destinations)
    ? raw.destinations.filter(
        (d): d is BackupDestination => d === "local" || d === "gdrive",
      )
    : DEFAULT_SCHEDULE.destinations;
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  return {
    enabled: raw.enabled === true,
    frequency: raw.frequency === "weekly" ? "weekly" : "daily",
    hour: clampInt(raw.hour, 0, 23, DEFAULT_SCHEDULE.hour),
    weekday: clampInt(raw.weekday, 0, 6, DEFAULT_SCHEDULE.weekday),
    destinations: [...new Set(destinations)],
    scope: parseScope(raw.scope),
    skipUnchanged: raw.skipUnchanged !== false,
    enabledAt: num(raw.enabledAt),
    lastRunAt: num(raw.lastRunAt),
    lastRun: (raw.lastRun as ScheduleRunSummary | null) ?? null,
  };
}

/** The first scheduled slot strictly after `afterSecs`, in the machine's
 * local time (so "3 AM" stays 3 AM across daylight-saving changes). */
export function nextRunAt(schedule: BackupSchedule, afterSecs: number): number {
  const after = new Date(afterSecs * 1000);
  const slot = new Date(after);
  slot.setHours(schedule.hour, 0, 0, 0);
  if (schedule.frequency === "weekly") {
    const delta = (schedule.weekday - slot.getDay() + 7) % 7;
    slot.setDate(slot.getDate() + delta);
    if (slot.getTime() <= after.getTime()) slot.setDate(slot.getDate() + 7);
  } else if (slot.getTime() <= after.getTime()) {
    slot.setDate(slot.getDate() + 1);
  }
  return Math.floor(slot.getTime() / 1000);
}

/** Whether a run should start now. A slot missed while the app was closed
 * runs once at the next check, not once per missed slot. */
export function isDue(schedule: BackupSchedule, nowSecs: number): boolean {
  if (!schedule.enabled || schedule.destinations.length === 0) return false;
  const anchor = schedule.lastRunAt ?? schedule.enabledAt;
  if (anchor == null) return false;
  return nowSecs >= nextRunAt(schedule, anchor);
}

/** The projects a run covers, before the skip-unchanged check. */
export function selectProjects(
  projects: Project[],
  scope: ScheduleScope,
): Project[] {
  switch (scope.kind) {
    case "all":
      return projects;
    case "tag": {
      const want = scope.tag.trim().toLowerCase();
      if (!want) return [];
      return projects.filter((p) =>
        (p.tags ?? []).some((t) => t.toLowerCase() === want),
      );
    }
    case "selected": {
      const ids = new Set(scope.projectIds);
      return projects.filter((p) => ids.has(p.id));
    }
  }
}

/** Whether a project needs a new backup at a destination, given the time of
 * its last successful (ok or partial) backup there. Only the project file's
 * modification time is compared, so a lyrics-only edit doesn't count. */
export function needsBackup(
  project: Pick<Project, "modifiedAt">,
  lastSuccessAt: number | null | undefined,
  skipUnchanged: boolean,
): boolean {
  if (!skipUnchanged || lastSuccessAt == null) return true;
  return project.modifiedAt > lastSuccessAt;
}

/** Adds or removes one project from a `selected` scope, leaving other scope
 * kinds unchanged. */
export function toggleSelectedProject(
  scope: ScheduleScope,
  projectId: string,
  include: boolean,
): ScheduleScope {
  if (scope.kind !== "selected") return scope;
  const ids = scope.projectIds.filter((id) => id !== projectId);
  if (include) ids.push(projectId);
  return { kind: "selected", projectIds: ids };
}

export function describeSchedule(s: BackupSchedule): string {
  const time = `${String(s.hour).padStart(2, "0")}:00`;
  if (s.frequency === "weekly") {
    const day = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ][s.weekday];
    return `Every ${day} at ${time}`;
  }
  return `Every day at ${time}`;
}

export function summarizeRun(r: ScheduleRunSummary): string {
  const parts: string[] = [];
  if (r.ok) parts.push(`${r.ok} ok`);
  if (r.partial) parts.push(`${r.partial} partial`);
  if (r.failed) parts.push(`${r.failed} failed`);
  if (r.skipped) parts.push(`${r.skipped} unchanged`);
  if (r.unconfigured.length)
    parts.push(
      `${r.unconfigured.map((d) => (d === "local" ? "local folder" : "Google Drive")).join(" and ")} not set up`,
    );
  return parts.length ? parts.join(", ") : "nothing to back up";
}
