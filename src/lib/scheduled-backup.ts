// One scheduled backup run: every project in scope, to every chosen
// destination, one at a time, through the same runner as the History tab's
// buttons. All I/O comes in through `deps` so the run can be tested.

import type { Project, ProjectFile, BackupRecord } from "../types";
import {
  groupFilesByStage,
  resolveStageSelection,
  stageKey,
  toStageFileInput,
} from "./backup-stages";
import {
  needsBackup,
  selectProjects,
  type BackupDestination,
  type BackupSchedule,
  type ScheduleRunSummary,
} from "./backup-schedule";
import {
  resolveTarget,
  runProjectBackup,
  type RunBackupDeps,
  type SampleSettings,
} from "./backup-runner";

const MAX_ERRORS = 5;

export interface ScheduledRunDeps extends RunBackupDeps {
  getProjects: () => Promise<Project[]>;
  listFiles: (projectId: string) => Promise<ProjectFile[]>;
  /** Unix seconds of the last ok/partial backup, keyed `${projectId}:${provider}`. */
  getLastSuccess: () => Promise<Map<string, number>>;
  getStageSelection: () => Promise<string[] | null>;
  getSampleSettings: () => Promise<SampleSettings>;
  getTargetConfig: () => Promise<Parameters<typeof resolveTarget>[1]>;
}

export function lastSuccessKey(
  projectId: string,
  provider: BackupRecord["provider"],
): string {
  return `${projectId}:${provider}`;
}

export async function runScheduledBackups(
  schedule: BackupSchedule,
  startedAt: number,
  deps: ScheduledRunDeps,
): Promise<ScheduleRunSummary> {
  const summary: ScheduleRunSummary = {
    at: startedAt,
    ok: 0,
    partial: 0,
    failed: 0,
    skipped: 0,
    unconfigured: [],
    errors: [],
  };

  const [projects, lastSuccess, remembered, samples, targetCfg] =
    await Promise.all([
      deps.getProjects(),
      deps.getLastSuccess(),
      deps.getStageSelection(),
      deps.getSampleSettings(),
      deps.getTargetConfig(),
    ]);

  const targets = schedule.destinations.flatMap((d: BackupDestination) => {
    const t = resolveTarget(d, targetCfg);
    if (!t) summary.unconfigured.push(d);
    return t ? [{ destination: d, target: t }] : [];
  });
  if (targets.length === 0) return summary;

  for (const project of selectProjects(projects, schedule.scope)) {
    const due = targets.filter(({ destination }) =>
      needsBackup(
        project,
        lastSuccess.get(lastSuccessKey(project.id, destination)),
        schedule.skipUnchanged,
      ),
    );
    summary.skipped += targets.length - due.length;
    if (due.length === 0) continue;

    // The same stage choice a manual backup would offer by default.
    const files = await deps.listFiles(project.id);
    const keys = resolveStageSelection(groupFilesByStage(files), remembered);
    const selected = new Set(keys);
    const stageFiles = files
      .filter((f) => selected.has(stageKey(f)))
      .map(toStageFileInput);

    for (const { target } of due) {
      const outcome = await runProjectBackup(
        project,
        target,
        stageFiles,
        keys,
        samples,
        deps,
      );
      summary[outcome.status] += 1;
      if (outcome.status === "failed" && summary.errors.length < MAX_ERRORS) {
        summary.errors.push(`${project.title}: ${outcome.error}`);
      }
    }
  }
  return summary;
}
