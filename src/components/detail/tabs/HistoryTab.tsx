import { useState, useEffect, useCallback } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  getBackups,
  insertBackup,
  getLocalConfig,
  setLocalConfig,
  getGDriveConfig,
  getGDriveFolderConfig,
  getStageSelection,
  setStageSelection,
  getSampleSettings,
  setSampleSettings,
  getBackupSchedule,
  setBackupSchedule,
} from "../../../db/queries/backups";
import { listFiles } from "../../../db/queries/project-files";
import {
  stageKey,
  groupFilesByStage,
  resolveStageSelection,
  parseMissing,
  toStageFileInput,
  type StageFileInput,
} from "../../../lib/backup-stages";
import {
  runProjectBackup,
  type BackupTarget,
  type SampleSettings,
} from "../../../lib/backup-runner";
import {
  toggleSelectedProject,
  type BackupSchedule,
} from "../../../lib/backup-schedule";
import RestoreWizard from "./RestoreWizard";
import type {
  Project,
  ProjectFile,
  BackupRecord,
  StageGroup,
} from "../../../types";

interface Props {
  project: Project;
  /** Called whenever RestoreWizard mounts/unmounts, so an ancestor drawer can
   * avoid closing out from under an open wizard or an in-flight restore. */
  onRestoreWizardOpenChange?: (open: boolean) => void;
}

// What to run once the stage picker (if shown) is confirmed.
type PendingBackup = BackupTarget;

function fmt(secs: number) {
  return new Date(secs * 1000).toLocaleString([], {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function fmtSize(bytes: number | null) {
  if (bytes == null) return "—";
  if (bytes < 1e6) return `${(bytes / 1e3).toFixed(0)} KB`;
  if (bytes < 1e9) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${(bytes / 1e9).toFixed(2)} GB`;
}

function fileName(destination: string) {
  if (!destination) return null;
  // Last path component works for both local paths and GDrive file IDs
  const part = destination.split(/[/\\]/).pop() ?? destination;
  return part;
}

function destinationLabel(b: BackupRecord) {
  if (!b.destination) return null;
  // GDrive API returns a file ID (no slashes) — not a useful display path
  if (
    b.provider === "gdrive" &&
    !b.destination.includes("/") &&
    !b.destination.includes("\\")
  ) {
    return `Drive file ID: ${b.destination}`;
  }
  return b.destination;
}

const STATUS_COLOR: Record<BackupRecord["status"], string> = {
  ok: "#5cd18b",
  partial: "#e8b339",
  failed: "#ff5a5a",
};

export default function HistoryTab({
  project: p,
  onRestoreWizardOpenChange,
}: Props) {
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [rememberedStages, setRememberedStages] = useState<string[] | null>(
    null,
  );
  const [localBusy, setLocalBusy] = useState(false);
  const [gdriveBusy, setGdriveBusy] = useState(false);
  const [gdriveReady, setGdriveReady] = useState(false);
  const [localErr, setLocalErr] = useState<string | null>(null);
  const [gdriveErr, setGdriveErr] = useState<string | null>(null);
  const [expandedMissing, setExpandedMissing] = useState<string | null>(null);
  const [restoring, setRestoring] = useState<BackupRecord | null>(null);

  useEffect(() => {
    onRestoreWizardOpenChange?.(restoring !== null);
  }, [restoring, onRestoreWizardOpenChange]);

  const [pending, setPending] = useState<PendingBackup | null>(null);
  const [selectedStages, setSelectedStages] = useState<Set<string>>(new Set());
  const [sampleSettings, setSampleSettingsState] =
    useState<SampleSettings | null>(null);
  const [includeSamples, setIncludeSamples] = useState(true);
  const [schedule, setSchedule] = useState<BackupSchedule | null>(null);

  const stageGroups = groupFilesByStage(files);
  const isAbleton = /\.als$/i.test(p.filePath);

  const reload = useCallback(async () => {
    const [bs, gc, gf, fs, remembered, samples, sched] = await Promise.all([
      getBackups(p.id),
      getGDriveConfig(),
      getGDriveFolderConfig(),
      listFiles(p.id),
      getStageSelection(),
      getSampleSettings(),
      getBackupSchedule(),
    ]);
    setBackups(bs);
    setGdriveReady(!!gc?.connected || !!gf?.destination);
    setFiles(fs);
    setRememberedStages(remembered);
    setSampleSettingsState(samples);
    setSchedule(sched);
  }, [p.id]);

  useEffect(() => {
    reload();
  }, [reload]);

  // ── Shared backup execution ──────────────────────────────────────────────

  const runBackup = useCallback(
    async (
      target: PendingBackup,
      stageFiles: StageFileInput[],
      samples: SampleSettings | null,
    ) => {
      const busySetter = target.kind === "local" ? setLocalBusy : setGdriveBusy;
      const errSetter = target.kind === "local" ? setLocalErr : setGdriveErr;

      errSetter(null);
      busySetter(true);
      try {
        const outcome = await runProjectBackup(
          p,
          target,
          stageFiles,
          [...selectedStages],
          samples,
          { insertBackup },
        );
        if (outcome.status === "failed") errSetter(outcome.error);
      } catch (e) {
        errSetter(e instanceof Error ? e.message : String(e));
      } finally {
        busySetter(false);
        await reload();
      }
    },
    [p, reload, selectedStages],
  );

  const startBackup = useCallback(
    async (target: PendingBackup) => {
      const samples = sampleSettings ?? (await getSampleSettings());
      // Samples are only read from Ableton Sets, so only those get the choice.
      if (stageGroups.length === 0 && !isAbleton) {
        await runBackup(target, [], samples);
        return;
      }
      setSelectedStages(
        new Set(resolveStageSelection(stageGroups, rememberedStages)),
      );
      setIncludeSamples(samples.include);
      setPending(target);
    },
    [stageGroups, rememberedStages, runBackup, sampleSettings, isAbleton],
  );

  const confirmStagePicker = useCallback(async () => {
    if (!pending) return;
    const target = pending;
    setPending(null);
    await setStageSelection([...selectedStages]);
    const base = sampleSettings ?? (await getSampleSettings());
    const samples = { ...base, include: isAbleton && includeSamples };
    // Remember the choice, as the stage selection is remembered.
    if (isAbleton && base.include !== includeSamples) {
      await setSampleSettings({ ...base, include: includeSamples });
    }
    const stageFiles = files
      .filter((f) => selectedStages.has(stageKey(f)))
      .map(toStageFileInput);
    await runBackup(target, stageFiles, samples);
  }, [
    pending,
    selectedStages,
    files,
    runBackup,
    sampleSettings,
    includeSamples,
    isAbleton,
  ]);

  const inSchedule =
    schedule?.scope.kind === "selected" &&
    schedule.scope.projectIds.includes(p.id);

  const toggleInSchedule = useCallback(async () => {
    const latest = await getBackupSchedule();
    const next = {
      ...latest,
      scope: toggleSelectedProject(latest.scope, p.id, !inSchedule),
    };
    await setBackupSchedule(next);
    setSchedule(next);
  }, [p.id, inSchedule]);

  const toggleStage = (key: string) => {
    setSelectedStages((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // ── Local ────────────────────────────────────────────────────────────────

  const handleLocalBackup = useCallback(async () => {
    setLocalErr(null);
    let cfg = await getLocalConfig();
    if (!cfg?.destination) {
      const sel = await open({
        directory: true,
        multiple: false,
        title: "Select backup folder",
      });
      if (!sel) return;
      const path =
        typeof sel === "string" ? sel : (sel as { path: string }).path;
      if (!path) return;
      cfg = { destination: path };
      await setLocalConfig(cfg);
    }
    await startBackup({ kind: "local", destinationDir: cfg.destination });
  }, [startBackup]);

  // ── Google Drive ─────────────────────────────────────────────────────────

  const handleGDriveBackup = useCallback(async () => {
    setGdriveErr(null);
    const [folderCfg, apiCfg] = await Promise.all([
      getGDriveFolderConfig(),
      getGDriveConfig(),
    ]);

    if (!folderCfg?.destination && !apiCfg?.connected) {
      setGdriveErr("Google Drive not configured — open Settings to set it up.");
      return;
    }

    try {
      if (folderCfg?.destination) {
        await startBackup({
          kind: "gdrive-folder",
          destinationDir: folderCfg.destination,
        });
      } else {
        // The backend refreshes and holds the OAuth tokens itself.
        await startBackup({ kind: "gdrive-api", clientId: apiCfg!.clientId });
      }
    } catch (e) {
      setGdriveErr(e instanceof Error ? e.message : String(e));
    }
  }, [startBackup]);

  // ── Render ───────────────────────────────────────────────────────────────

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {pending && (
        <div
          style={{
            background: "var(--bg-2)",
            border: "1px solid var(--line)",
            borderRadius: 5,
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div className="field-label">Choose what to back up</div>
          {stageGroups.map((g: StageGroup) => (
            <label
              key={g.key}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                color: "var(--text-1)",
              }}
            >
              <input
                type="checkbox"
                checked={selectedStages.has(g.key)}
                onChange={() => toggleStage(g.key)}
              />
              <span style={{ flex: 1 }}>{g.label}</span>
              <span style={{ color: "var(--text-3)", fontSize: 11 }}>
                {g.count} file{g.count === 1 ? "" : "s"} ·{" "}
                {fmtSize(g.totalBytes)}
              </span>
            </label>
          ))}
          {isAbleton && (
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12,
                color: "var(--text-1)",
              }}
            >
              <input
                type="checkbox"
                checked={includeSamples}
                onChange={() => setIncludeSamples((v) => !v)}
              />
              <span style={{ flex: 1 }}>Samples used by the project</span>
              {sampleSettings?.maxTotalBytes != null && (
                <span style={{ color: "var(--text-3)", fontSize: 11 }}>
                  up to {fmtSize(sampleSettings.maxTotalBytes)}
                </span>
              )}
            </label>
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 4 }}>
            <button className="tb-btn primary" onClick={confirmStagePicker}>
              Back up now
            </button>
            <button className="tb-btn" onClick={() => setPending(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {/* Local */}
        <button
          className="tb-btn"
          style={{ justifyContent: "center", padding: "7px 12px" }}
          disabled={localBusy || !!pending}
          onClick={handleLocalBackup}
        >
          {localBusy ? "Backing up…" : "Back Up Locally"}
        </button>
        {localErr && (
          <div style={{ fontSize: 11, color: "#ff5a5a" }}>{localErr}</div>
        )}

        {/* GDrive */}
        {gdriveReady ? (
          <>
            <button
              className="tb-btn primary"
              style={{ justifyContent: "center", padding: "7px 12px" }}
              disabled={gdriveBusy || !!pending}
              onClick={handleGDriveBackup}
            >
              {gdriveBusy ? "Uploading…" : "Back Up to Google Drive"}
            </button>
            {gdriveErr && (
              <div style={{ fontSize: 11, color: "#ff5a5a" }}>{gdriveErr}</div>
            )}
          </>
        ) : (
          <div
            style={{ fontSize: 11, color: "var(--text-3)", padding: "4px 2px" }}
          >
            Google Drive not connected — configure in{" "}
            <b style={{ color: "var(--text-2)" }}>Settings</b>.
          </div>
        )}

        {schedule?.scope.kind === "selected" && (
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              fontSize: 12,
              color: "var(--text-2)",
              padding: "2px",
            }}
          >
            <input
              type="checkbox"
              checked={inSchedule}
              onChange={() => void toggleInSchedule()}
            />
            Include in scheduled backups
            {!schedule.enabled && (
              <span style={{ color: "var(--text-3)", fontSize: 11 }}>
                (schedule is off)
              </span>
            )}
          </label>
        )}
      </div>

      {backups.length > 0 && (
        <>
          <div className="field-label">Backup history</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {backups.map((b) => {
              const missing = parseMissing(b.manifestJson);
              return (
                <div
                  key={b.id}
                  style={{
                    background: "var(--bg-2)",
                    border: "1px solid var(--line)",
                    borderRadius: 5,
                    padding: "8px 10px",
                  }}
                >
                  {/* Top row: status + provider + timestamp + size */}
                  <div
                    style={{ display: "flex", alignItems: "center", gap: 8 }}
                  >
                    <div
                      style={{
                        width: 7,
                        height: 7,
                        borderRadius: "50%",
                        flexShrink: 0,
                        background: STATUS_COLOR[b.status],
                      }}
                    />
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--text-3)",
                        flexShrink: 0,
                        width: 42,
                        textTransform: "uppercase",
                        fontWeight: 600,
                        letterSpacing: "0.04em",
                      }}
                    >
                      {b.provider === "gdrive" ? "Drive" : "Local"}
                    </div>
                    <div
                      style={{ flex: 1, fontSize: 11, color: "var(--text-2)" }}
                    >
                      {b.errorMsg ? (
                        <span style={{ color: "#ff5a5a" }}>{b.errorMsg}</span>
                      ) : (
                        fmt(b.snapshotAt)
                      )}
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: "var(--text-3)",
                        flexShrink: 0,
                      }}
                    >
                      {fmtSize(b.sizeBytes)}
                    </div>
                  </div>

                  {/* Bottom row: zip filename + full path */}
                  {b.status !== "failed" && b.destination && (
                    <div
                      style={{
                        marginTop: 5,
                        paddingLeft: 15,
                        display: "flex",
                        flexDirection: "column",
                        gap: 2,
                      }}
                    >
                      <div
                        style={{
                          fontSize: 11,
                          color: "var(--text-1)",
                          fontFamily: "var(--font-mono)",
                          fontWeight: 500,
                        }}
                      >
                        {fileName(b.destination)}
                      </div>
                      <div
                        style={{
                          fontSize: 10,
                          color: "var(--text-3)",
                          fontFamily: "var(--font-mono)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        title={destinationLabel(b) ?? ""}
                      >
                        {destinationLabel(b)}
                      </div>
                      <button
                        className="tb-btn"
                        style={{
                          fontSize: 10,
                          padding: "2px 6px",
                          alignSelf: "flex-start",
                          marginTop: 2,
                        }}
                        onClick={() => {
                          // Tell the drawer synchronously, so there's no frame
                          // where Escape can still close it before the effect runs.
                          onRestoreWizardOpenChange?.(true);
                          setRestoring(b);
                        }}
                      >
                        Restore…
                      </button>
                    </div>
                  )}

                  {/* Missing files, for partial backups */}
                  {b.status === "partial" && !!b.missingCount && (
                    <div style={{ marginTop: 5, paddingLeft: 15 }}>
                      <button
                        className="tb-btn"
                        style={{ fontSize: 10, padding: "2px 6px" }}
                        onClick={() =>
                          setExpandedMissing(
                            expandedMissing === b.id ? null : b.id,
                          )
                        }
                      >
                        {b.missingCount} file
                        {b.missingCount === 1 ? "" : "s"} missing
                      </button>
                      {expandedMissing === b.id && (
                        <div
                          style={{
                            marginTop: 4,
                            display: "flex",
                            flexDirection: "column",
                            gap: 2,
                          }}
                        >
                          {missing.map((m, i) => (
                            <div
                              key={i}
                              style={{ fontSize: 10, color: "var(--text-3)" }}
                              title={m.originalPath}
                            >
                              {fileName(m.originalPath)} — {m.reason}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}

      {restoring && (
        <RestoreWizard
          project={p}
          backup={restoring}
          onClose={() => setRestoring(null)}
        />
      )}
    </div>
  );
}
