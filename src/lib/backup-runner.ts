// One project backup, start to finish: call the Rust command for the chosen
// destination and record the result (or the failure) in the backups table.
// Used by the History tab's buttons and by scheduled backups, so both make
// exactly the same archive and the same record.

import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type { Project, BackupRecord } from "../types";
import type { StageFileInput } from "./backup-stages";
import type { BackupDestination } from "./backup-schedule";

export type BackupTarget =
  | { kind: "local"; destinationDir: string }
  | { kind: "gdrive-folder"; destinationDir: string }
  | { kind: "gdrive-api"; clientId: string };

export interface SampleSettings {
  /** Include the samples the project uses (Ableton only for now). */
  include: boolean;
  /** Per-backup cap on the samples' total size; `null` = no cap. */
  maxTotalBytes: number | null;
}

export const DEFAULT_SAMPLE_SETTINGS: SampleSettings = {
  include: true,
  maxTotalBytes: 2 * 1024 * 1024 * 1024,
};

export function parseSampleSettings(
  json: string | null | undefined,
): SampleSettings {
  if (!json) return { ...DEFAULT_SAMPLE_SETTINGS };
  try {
    const raw = JSON.parse(json) as Partial<SampleSettings>;
    const max = raw.maxTotalBytes;
    return {
      include: raw.include !== false,
      maxTotalBytes:
        max === null
          ? null
          : typeof max === "number" && max > 0
            ? max
            : DEFAULT_SAMPLE_SETTINGS.maxTotalBytes,
    };
  } catch {
    return { ...DEFAULT_SAMPLE_SETTINGS };
  }
}

/** What the Rust commands' `samples` argument takes: `null` leaves samples
 * out. */
export function toSampleOptions(
  s: SampleSettings | null,
): { maxTotalBytes: number | null } | null {
  return s?.include ? { maxTotalBytes: s.maxTotalBytes } : null;
}

export function providerOf(target: BackupTarget): BackupRecord["provider"] {
  return target.kind === "local" ? "local" : "gdrive";
}

/** Picks how to reach a destination from its saved settings, without asking
 * the user anything. A Drive synced folder wins over the Drive API when both
 * are set up (the same rule as the History tab's button). `null` means the
 * destination isn't set up. */
export function resolveTarget(
  destination: BackupDestination,
  cfg: {
    localDir: string | null | undefined;
    gdriveFolderDir: string | null | undefined;
    gdriveApi: { clientId: string; connected: boolean } | null | undefined;
  },
): BackupTarget | null {
  if (destination === "local") {
    return cfg.localDir
      ? { kind: "local", destinationDir: cfg.localDir }
      : null;
  }
  if (cfg.gdriveFolderDir) {
    return { kind: "gdrive-folder", destinationDir: cfg.gdriveFolderDir };
  }
  if (cfg.gdriveApi?.connected) {
    return { kind: "gdrive-api", clientId: cfg.gdriveApi.clientId };
  }
  return null;
}

interface BackupResult {
  provider: string;
  destination: string;
  sizeBytes: number;
  checksum: string;
  status: "ok" | "partial";
  missingCount: number;
  manifestJson: string;
}

export interface RunBackupDeps {
  invoke?: <T>(cmd: string, args: Record<string, unknown>) => Promise<T>;
  insertBackup: (record: Omit<BackupRecord, "id">) => Promise<void>;
  now?: () => number;
}

export type RunBackupOutcome =
  | { status: "ok" | "partial"; missingCount: number }
  | { status: "failed"; error: string };

/** Backs up one project to one destination and records the outcome. Never
 * throws for a failed backup: the failure is recorded and returned. */
export async function runProjectBackup(
  project: Pick<
    Project,
    "id" | "filePath" | "title" | "lyrics" | "tabs" | "todos"
  >,
  target: BackupTarget,
  stageFiles: StageFileInput[],
  stageKeys: string[],
  samples: SampleSettings | null,
  deps: RunBackupDeps,
): Promise<RunBackupOutcome> {
  const invoke = deps.invoke ?? tauriInvoke;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const provider = providerOf(target);
  const common = {
    filePath: project.filePath,
    title: project.title,
    projectId: project.id,
    lyrics: project.lyrics || null,
    tabs: project.tabs || null,
    todos: project.todos || null,
    files: stageFiles,
    samples: toSampleOptions(samples),
  };

  let result: BackupResult;
  try {
    result =
      target.kind === "gdrive-api"
        ? await invoke<BackupResult>("backup_gdrive", {
            ...common,
            clientId: target.clientId,
          })
        : await invoke<BackupResult>("backup_local", {
            ...common,
            destinationDir: target.destinationDir,
          });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await deps.insertBackup({
      projectId: project.id,
      provider,
      destination: target.kind === "gdrive-api" ? "" : target.destinationDir,
      snapshotAt: now(),
      status: "failed",
      sizeBytes: null,
      checksum: null,
      errorMsg: error,
      manifestJson: null,
      stages: JSON.stringify(stageKeys),
      missingCount: null,
    });
    return { status: "failed", error };
  }

  await deps.insertBackup({
    projectId: project.id,
    provider,
    destination: result.destination,
    snapshotAt: now(),
    status: result.status,
    sizeBytes: result.sizeBytes,
    checksum: result.checksum,
    errorMsg: null,
    manifestJson: result.manifestJson,
    stages: JSON.stringify(stageKeys),
    missingCount: result.missingCount,
  });
  return { status: result.status, missingCount: result.missingCount };
}
