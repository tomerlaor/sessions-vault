import { eq, desc, ne, max } from "drizzle-orm";
import { nanoid } from "nanoid";
import { getDb } from "../client";
import { backups, backupConfigs, backupRestores } from "../schema";
import { invoke } from "@tauri-apps/api/core";
import type {
  BackupRecord,
  BackupRestore,
  LocalConfig,
  GDriveConfig,
} from "../../types";
import {
  parseSampleSettings,
  type SampleSettings,
} from "../../lib/backup-runner";
import { parseSchedule, type BackupSchedule } from "../../lib/backup-schedule";

export async function getBackups(projectId: string): Promise<BackupRecord[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backups)
    .where(eq(backups.projectId, projectId))
    .orderBy(desc(backups.snapshotAt));
  return rows.map((r) => ({
    ...r,
    provider: r.provider as BackupRecord["provider"],
    status: r.status as BackupRecord["status"],
  }));
}

export async function insertBackup(
  record: Omit<BackupRecord, "id">,
): Promise<void> {
  const db = await getDb();
  await db.insert(backups).values({ ...record, id: nanoid() });
}

export async function getLocalConfig(): Promise<LocalConfig | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, "local"));
  if (!rows[0]) return null;
  return JSON.parse(rows[0].configJson) as LocalConfig;
}

export async function setLocalConfig(config: LocalConfig): Promise<void> {
  const db = await getDb();
  await db
    .insert(backupConfigs)
    .values({ id: "local", configJson: JSON.stringify(config) })
    .onConflictDoUpdate({
      target: backupConfigs.id,
      set: { configJson: JSON.stringify(config) },
    });
}

async function readGDriveRow(): Promise<{
  clientId?: string;
  connected?: boolean;
} | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, "gdrive"));
  if (!rows[0]) return null;
  return JSON.parse(rows[0].configJson);
}

// Drive settings without any credentials: those stay in the Rust backend.
// Configs saved before the `connected` flag existed ask the backend, which
// checks for a stored refresh token without reading it (no keychain prompt).
export async function getGDriveConfig(): Promise<GDriveConfig | null> {
  const row = await readGDriveRow();
  if (!row) return null;
  const connected =
    typeof row.connected === "boolean"
      ? row.connected
      : await invoke<boolean>("gdrive_connected");
  return { clientId: row.clientId ?? "", connected };
}

export async function isGDriveConnected(): Promise<boolean> {
  return (await getGDriveConfig())?.connected ?? false;
}

export async function setGDriveConfig(config: GDriveConfig): Promise<void> {
  const db = await getDb();
  const json = JSON.stringify(config);
  await db
    .insert(backupConfigs)
    .values({ id: "gdrive", configJson: json })
    .onConflictDoUpdate({
      target: backupConfigs.id,
      set: { configJson: json },
    });
}

// Runs the OAuth flow in the backend, which keeps the client secret and
// tokens; only the client ID and a connected flag are saved here.
export async function connectGDrive(
  clientId: string,
  clientSecret: string,
): Promise<void> {
  await invoke("gdrive_connect", { clientId, clientSecret });
  await setGDriveConfig({ clientId, connected: true });
}

export async function disconnectGDrive(): Promise<void> {
  await invoke("gdrive_disconnect");
  await setGDriveConfig({ clientId: "", connected: false });
}

export async function getStageSelection(): Promise<string[] | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, "stage-selection"));
  if (!rows[0]) return null;
  const parsed = JSON.parse(rows[0].configJson) as { keys?: string[] };
  return parsed.keys ?? null;
}

export async function setStageSelection(keys: string[]): Promise<void> {
  const db = await getDb();
  await db
    .insert(backupConfigs)
    .values({ id: "stage-selection", configJson: JSON.stringify({ keys }) })
    .onConflictDoUpdate({
      target: backupConfigs.id,
      set: { configJson: JSON.stringify({ keys }) },
    });
}

export async function getBackupRestores(
  backupId: string,
): Promise<BackupRestore[]> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupRestores)
    .where(eq(backupRestores.backupId, backupId))
    .orderBy(desc(backupRestores.restoredAt));
  return rows;
}

export async function insertBackupRestore(
  record: Omit<BackupRestore, "id">,
): Promise<void> {
  const db = await getDb();
  await db.insert(backupRestores).values({ ...record, id: nanoid() });
}

export async function getGDriveFolderConfig(): Promise<LocalConfig | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, "gdrive-folder"));
  if (!rows[0]) return null;
  return JSON.parse(rows[0].configJson) as LocalConfig;
}

export async function setGDriveFolderConfig(
  config: LocalConfig,
): Promise<void> {
  const db = await getDb();
  await db
    .insert(backupConfigs)
    .values({ id: "gdrive-folder", configJson: JSON.stringify(config) })
    .onConflictDoUpdate({
      target: backupConfigs.id,
      set: { configJson: JSON.stringify(config) },
    });
}

async function readConfigRow(id: string): Promise<string | null> {
  const db = await getDb();
  const rows = await db
    .select()
    .from(backupConfigs)
    .where(eq(backupConfigs.id, id));
  return rows[0]?.configJson ?? null;
}

async function writeConfigRow(id: string, json: string): Promise<void> {
  const db = await getDb();
  await db
    .insert(backupConfigs)
    .values({ id, configJson: json })
    .onConflictDoUpdate({
      target: backupConfigs.id,
      set: { configJson: json },
    });
}

export async function getSampleSettings(): Promise<SampleSettings> {
  return parseSampleSettings(await readConfigRow("samples"));
}

export async function setSampleSettings(s: SampleSettings): Promise<void> {
  await writeConfigRow("samples", JSON.stringify(s));
}

export async function getBackupSchedule(): Promise<BackupSchedule> {
  return parseSchedule(await readConfigRow("schedule"));
}

export async function setBackupSchedule(s: BackupSchedule): Promise<void> {
  await writeConfigRow("schedule", JSON.stringify(s));
}

/** Unix seconds of each project's last ok or partial backup per provider,
 * keyed `${projectId}:${provider}`. */
export async function getLastSuccessfulBackups(): Promise<Map<string, number>> {
  const db = await getDb();
  const rows = await db
    .select({
      projectId: backups.projectId,
      provider: backups.provider,
      at: max(backups.snapshotAt),
    })
    .from(backups)
    .where(ne(backups.status, "failed"))
    .groupBy(backups.projectId, backups.provider);
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.at != null) out.set(`${r.projectId}:${r.provider}`, Number(r.at));
  }
  return out;
}
