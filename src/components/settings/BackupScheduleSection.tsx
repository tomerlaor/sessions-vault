import { useCallback, useEffect, useState } from "react";
import {
  getBackupSchedule,
  setBackupSchedule,
  getSampleSettings,
  setSampleSettings,
} from "../../db/queries/backups";
import { getTags } from "../../db/queries/tags";
import {
  describeSchedule,
  nextRunAt,
  summarizeRun,
  type BackupDestination,
  type BackupSchedule,
  type ScheduleScope,
} from "../../lib/backup-schedule";
import type { SampleSettings } from "../../lib/backup-runner";
import type { Tag } from "../../types";

const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const GIB = 1024 * 1024 * 1024;

const fieldStyle: React.CSSProperties = {
  fontSize: 11,
  padding: "4px 6px",
  height: "auto",
  resize: "none",
};

const rowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  fontSize: 12,
  color: "var(--text-1)",
  flexWrap: "wrap",
};

function fmtTime(secs: number): string {
  return new Date(secs * 1000).toLocaleString([], {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

interface Props {
  /** The section title and hint components SettingsModal already uses. */
  SectionTitle: React.ComponentType<{ children: React.ReactNode }>;
  Hint: React.ComponentType<{ children: React.ReactNode }>;
}

export default function BackupScheduleSection({ SectionTitle, Hint }: Props) {
  const [schedule, setSchedule] = useState<BackupSchedule | null>(null);
  const [samples, setSamples] = useState<SampleSettings | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);

  useEffect(() => {
    void Promise.all([
      getBackupSchedule(),
      getSampleSettings(),
      getTags(),
    ]).then(([s, smp, t]) => {
      setSchedule(s);
      setSamples(smp);
      setTags(t);
    });
  }, []);

  // Re-read before writing so the scheduler's lastRun/lastRunAt (written in
  // the background) and the History tab's project toggles aren't lost.
  const saveSchedule = useCallback(async (patch: Partial<BackupSchedule>) => {
    const latest = await getBackupSchedule();
    const next = { ...latest, ...patch };
    await setBackupSchedule(next);
    setSchedule(next);
  }, []);

  const saveSamples = useCallback(async (next: SampleSettings) => {
    await setSampleSettings(next);
    setSamples(next);
  }, []);

  if (!schedule || !samples) return null;

  const toggleDestination = (d: BackupDestination) => {
    const has = schedule.destinations.includes(d);
    void saveSchedule({
      destinations: has
        ? schedule.destinations.filter((x) => x !== d)
        : [...schedule.destinations, d],
    });
  };

  const setScopeKind = (kind: ScheduleScope["kind"]) => {
    if (kind === schedule.scope.kind) return;
    const scope: ScheduleScope =
      kind === "tag"
        ? { kind: "tag", tag: tags[0]?.name ?? "" }
        : kind === "selected"
          ? { kind: "selected", projectIds: [] }
          : { kind: "all" };
    void saveSchedule({ scope });
  };

  const now = Math.floor(Date.now() / 1000);
  const anchor = schedule.lastRunAt ?? schedule.enabledAt ?? now;
  const next = Math.max(nextRunAt(schedule, anchor), now);

  return (
    <section>
      <SectionTitle>Scheduled backups</SectionTitle>
      <Hint>
        Backs up automatically, using the same backup as the buttons in each
        project&apos;s History tab. Backups only run while SeshKi is open; a
        backup missed while it was closed runs shortly after you open it.
      </Hint>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label style={rowStyle}>
          <input
            type="checkbox"
            checked={schedule.enabled}
            onChange={() =>
              void saveSchedule({
                enabled: !schedule.enabled,
                enabledAt: !schedule.enabled ? now : schedule.enabledAt,
              })
            }
          />
          Back up on a schedule
        </label>

        <div style={rowStyle}>
          <select
            className="notes-area"
            aria-label="How often"
            style={fieldStyle}
            value={schedule.frequency}
            onChange={(e) =>
              void saveSchedule({
                frequency: e.target.value === "weekly" ? "weekly" : "daily",
              })
            }
          >
            <option value="daily">Every day</option>
            <option value="weekly">Every week</option>
          </select>
          {schedule.frequency === "weekly" && (
            <select
              className="notes-area"
              aria-label="Day of the week"
              style={fieldStyle}
              value={schedule.weekday}
              onChange={(e) =>
                void saveSchedule({ weekday: Number(e.target.value) })
              }
            >
              {WEEKDAYS.map((d, i) => (
                <option key={d} value={i}>
                  on {d}
                </option>
              ))}
            </select>
          )}
          <select
            className="notes-area"
            aria-label="Time of day"
            style={fieldStyle}
            value={schedule.hour}
            onChange={(e) =>
              void saveSchedule({ hour: Number(e.target.value) })
            }
          >
            {Array.from({ length: 24 }, (_, h) => (
              <option key={h} value={h}>
                at {String(h).padStart(2, "0")}:00
              </option>
            ))}
          </select>
        </div>

        <div style={rowStyle}>
          <span style={{ color: "var(--text-2)" }}>Back up to:</span>
          <label style={rowStyle}>
            <input
              type="checkbox"
              checked={schedule.destinations.includes("local")}
              onChange={() => toggleDestination("local")}
            />
            Local folder
          </label>
          <label style={rowStyle}>
            <input
              type="checkbox"
              checked={schedule.destinations.includes("gdrive")}
              onChange={() => toggleDestination("gdrive")}
            />
            Google Drive
          </label>
        </div>

        <div style={rowStyle}>
          <span style={{ color: "var(--text-2)" }}>Projects:</span>
          <select
            className="notes-area"
            aria-label="Which projects"
            style={fieldStyle}
            value={schedule.scope.kind}
            onChange={(e) =>
              setScopeKind(e.target.value as ScheduleScope["kind"])
            }
          >
            <option value="all">All projects</option>
            <option value="tag">Projects with a tag</option>
            <option value="selected">Projects I pick</option>
          </select>
          {schedule.scope.kind === "tag" && (
            <select
              className="notes-area"
              aria-label="Tag"
              style={fieldStyle}
              value={schedule.scope.tag}
              onChange={(e) =>
                void saveSchedule({
                  scope: { kind: "tag", tag: e.target.value },
                })
              }
            >
              {tags.length === 0 && <option value="">No tags yet</option>}
              {tags.map((t) => (
                <option key={t.id} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
          {schedule.scope.kind === "selected" && (
            <span style={{ color: "var(--text-3)", fontSize: 11 }}>
              {schedule.scope.projectIds.length} picked. Tick “Include in
              scheduled backups” in a project&apos;s History tab.
            </span>
          )}
        </div>

        <label style={rowStyle}>
          <input
            type="checkbox"
            checked={schedule.skipUnchanged}
            onChange={() =>
              void saveSchedule({ skipUnchanged: !schedule.skipUnchanged })
            }
          />
          Skip projects whose file hasn&apos;t changed since their last backup
        </label>

        <div style={{ fontSize: 11, color: "var(--text-3)", lineHeight: 1.6 }}>
          {schedule.enabled ? (
            <>
              {describeSchedule(schedule)}. Next: {fmtTime(next)}.
              {schedule.destinations.length === 0 &&
                " Pick at least one destination."}
            </>
          ) : (
            "Off."
          )}
          {schedule.lastRun && (
            <div>
              Last run {fmtTime(schedule.lastRun.at)}:{" "}
              {summarizeRun(schedule.lastRun)}
              {schedule.lastRun.errors.map((e) => (
                <div key={e} style={{ color: "#ff5a5a" }}>
                  {e}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      <div style={{ height: 16 }} />
      <SectionTitle>Samples in backups</SectionTitle>
      <Hint>
        Adds the audio files an Ableton project uses. Samples inside the project
        folder are restored beside the Set; samples stored elsewhere go in a
        separate folder in the backup. Applies to manual and scheduled backups.
      </Hint>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <label style={rowStyle}>
          <input
            type="checkbox"
            checked={samples.include}
            onChange={() =>
              void saveSamples({ ...samples, include: !samples.include })
            }
          />
          Include samples
        </label>
        <div style={rowStyle}>
          <span style={{ color: "var(--text-2)" }}>
            Size limit per project:
          </span>
          <select
            className="notes-area"
            aria-label="Sample size limit per project"
            style={fieldStyle}
            value={
              samples.maxTotalBytes == null
                ? "none"
                : String(Math.round(samples.maxTotalBytes / GIB))
            }
            onChange={(e) =>
              void saveSamples({
                ...samples,
                maxTotalBytes:
                  e.target.value === "none"
                    ? null
                    : Number(e.target.value) * GIB,
              })
            }
          >
            {[1, 2, 5, 10, 20].map((g) => (
              <option key={g} value={String(g)}>
                {g} GB
              </option>
            ))}
            <option value="none">No limit</option>
          </select>
        </div>
        <Hint>
          Samples past the limit, missing ones, and anything that isn&apos;t an
          audio file are listed as missing, and the backup shows as partial.
        </Hint>
      </div>
    </section>
  );
}
