# Scheduled Backups and Samples in Backups

**Date:** 2026-12-16
**Spec:** `docs/REQUIREMENTS_1.md` §3.4 (scheduled daily/weekly trigger; scope "per-project or everything tagged X"; "entire project, or project file only (no samples/renders)")
**Builds on:** #34 (stage backup + manifest, PR 1 and PR 2: restore/verify)
**Out of scope:** encryption (#49), new providers (Dropbox/S3), retention/pruning, incremental upload, on-change trigger, version history (#48)

## Context (checked in code on `dev` @ 24d7d51)

- Backups are started only by the History tab's "Back Up Locally" / "Back Up to Google Drive" buttons, one project at a time. Nothing runs on a schedule.
- The frontend owns the flow: it picks the target (local folder, Drive synced folder, or Drive API), calls `backup_local` / `backup_gdrive`, and writes the `backups` row.
- `zip_project` includes the `.als`, its `.dawmgr/` sidecar, lyrics/tabs/todos text, and the chosen stage files. It never includes samples.
- `parser::ableton::inspect_media` already walks each `SampleRef > FileRef`, resolves it (absolute `Path`, then `RelativePath` against the Set's folder), never probes network paths, and counts missing/external samples. It never returns the paths.

## Design

### 1. Samples in the backup zip (Rust)

- Refactor `inspect_media` into `collect_samples(path) -> Option<Vec<SampleRef>>` (`original`, `resolved`, `network`, `external`). `inspect_media` now counts from that list, with the same results as before (existing tests unchanged).
- New `zip_project_with_samples(..., samples: Option<&SampleOptions>)`. `SampleOptions { max_total_bytes: Option<u64> }`; `None` means no samples (the old behaviour). `backup_local` / `backup_gdrive` take an optional `samples` argument, so older callers are unaffected.
- Archive layout:
  - Samples inside the project folder: `project/<path relative to the Set's folder>`, e.g. `project/Samples/Imported/kick.wav`. Restoring `project/` gives a folder that opens in Live with its samples found through `RelativePath`.
  - Samples elsewhere (Core Library, packs, other drives): `samples/external/<name>`, with names made unique like stage files.
  - Manifest entries use `stage: "sample"`. The schema version doesn't change, and restore needs no changes because it already extracts every manifest entry.
- Rules (each sample not added goes into `manifest.missing` with `stage: "sample"`, and the backup is `partial`):
  - network/UNC path: never probed (same rule as `inspect_media`)
  - not found on disk
  - not an audio file (wav/aif/aiff/mp3/flac/m4a/ogg). An `.als` can come from anyone and point at any file, so only audio files are copied into a backup.
  - would push the total past `max_total_bytes`; later, smaller samples can still fit
  - the Set can't be read: one missing entry, "could not read the project's sample list"
- Only Ableton `.als` is handled. Other DAWs get no samples and no missing entries.
- Duplicates (two references to the same file) are added once. Samples inside the `.dawmgr` sidecar are already in the zip and are skipped.

### 2. Scheduled backups (frontend)

- `backup_configs` gets two new rows, so no migration is needed:
  - `schedule`: `{enabled, frequency: daily|weekly, hour, weekday, destinations: (local|gdrive)[], scope: all | tag(name) | selected(projectIds), skipUnchanged, enabledAt, lastRunAt, lastRun}`
  - `samples`: `{include, maxTotalBytes}`
- `lib/backup-runner.ts`: `runProjectBackup` is taken out of `HistoryTab` and is now used by both the buttons and the scheduler, so a scheduled backup makes the same zip and the same `backups` row. `resolveTarget` picks the Drive synced folder over the Drive API, the same rule as the button.
- `lib/backup-schedule.ts` holds the pure rules: `nextRunAt` (local time), `isDue`, `selectProjects`, `needsBackup`.
- `lib/scheduled-backup.ts`: `runScheduledBackups` backs up each project in scope to each set-up destination, one after another. Each project gets its remembered stage selection, falling back to the default rule (stem sets over 1 GB left out). It returns a summary (ok / partial / failed / unchanged / destinations not set up / first errors).
- `hooks/useBackupScheduler.ts` (mounted in `App`): checks 1 minute after launch, then every 5 minutes. `lastRunAt` is written before the run starts, so a crash can't make it loop. A module-level guard prevents two runs at once.
- When it runs:
  - The first run is the first slot after the schedule is turned on, never immediately.
  - A slot missed while the app was closed runs once, at the next check after launch.
  - Nothing runs while the app is closed.
- Skip unchanged (on by default): a destination is skipped when the project file's `modifiedAt` is not newer than the last ok/partial backup there. A lyrics-only edit doesn't count as a change (known limit).
- UI:
  - Settings → "Scheduled backups": on/off, daily or weekly, day, hour, destinations, projects (all / with a tag / picked), skip unchanged, next run, last run summary.
  - Settings → "Samples in backups": on/off and a size limit per project (1 / 2 / 5 / 10 / 20 GB or none).
  - History tab: "Include in scheduled backups" checkbox when the scope is "Projects I pick", and a "Samples used by the project" checkbox in the backup picker for Ableton projects. It is remembered the same way the stage choice is.

## Defaults (each listed as a decision in the PR)

- The schedule is off. When turned on: daily at 03:00, local folder only, all projects, skip unchanged.
- Samples are included, with a 2 GB cap per project.

## Tests

- **Rust:**
  - Samples are left out unless asked for.
  - Inside, outside, missing, not-audio and network samples, with the bytes checked in the zip.
  - The size limit.
  - An unreadable Set, and a non-Ableton project.
  - A restore round-trip puts the samples back beside the Set.
  - The existing `inspect_media` tests still pass unchanged.
- **Vitest (`tests/backup-schedule.test.ts`):**
  - Parsing and repairing stored settings.
  - `nextRunAt`, daily and weekly, also run under `TZ=America/New_York` and `Asia/Jerusalem`.
  - `isDue`: first slot, catch-up once, off, no destinations.
  - Scope selection and skip-unchanged.
  - `resolveTarget` priority.
  - `runProjectBackup` success and failure.
  - `runScheduledBackups` end to end with fake dependencies.
