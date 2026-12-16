import { useEffect } from "react";
import {
  getBackupSchedule,
  setBackupSchedule,
  getLastSuccessfulBackups,
  getStageSelection,
  getSampleSettings,
  getLocalConfig,
  getGDriveFolderConfig,
  getGDriveConfig,
  insertBackup,
} from "../db/queries/backups";
import { getProjects } from "../db/queries/projects";
import { listFiles } from "../db/queries/project-files";
import { isDue } from "../lib/backup-schedule";
import { runScheduledBackups } from "../lib/scheduled-backup";

/** First check shortly after launch (catches a slot missed while the app was
 * closed), then every few minutes. Backups only run while the app is open. */
const FIRST_CHECK_MS = 60_000;
const CHECK_INTERVAL_MS = 5 * 60_000;

// Module-level so a remount (or React StrictMode's double effect) can never
// start a second run while one is in progress.
let running = false;

export async function checkScheduledBackups(
  nowSecs = Math.floor(Date.now() / 1000),
): Promise<void> {
  if (running) return;
  running = true;
  try {
    const schedule = await getBackupSchedule();
    if (!isDue(schedule, nowSecs)) return;

    // Record the start first, so a crash mid-run doesn't retry in a loop.
    await setBackupSchedule({ ...schedule, lastRunAt: nowSecs });
    const summary = await runScheduledBackups(schedule, nowSecs, {
      getProjects,
      listFiles,
      getLastSuccess: getLastSuccessfulBackups,
      getStageSelection,
      getSampleSettings,
      getTargetConfig: async () => {
        const [local, folder, api] = await Promise.all([
          getLocalConfig(),
          getGDriveFolderConfig(),
          getGDriveConfig(),
        ]);
        return {
          localDir: local?.destination,
          gdriveFolderDir: folder?.destination,
          gdriveApi: api,
        };
      },
      insertBackup,
    });
    // Re-read so settings changed during the run aren't overwritten.
    const latest = await getBackupSchedule();
    await setBackupSchedule({
      ...latest,
      lastRunAt: nowSecs,
      lastRun: summary,
    });
  } catch (e) {
    console.error("scheduled backup failed", e);
  } finally {
    running = false;
  }
}

export function useBackupScheduler(): void {
  useEffect(() => {
    const first = setTimeout(
      () => void checkScheduledBackups(),
      FIRST_CHECK_MS,
    );
    const every = setInterval(
      () => void checkScheduledBackups(),
      CHECK_INTERVAL_MS,
    );
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, []);
}
