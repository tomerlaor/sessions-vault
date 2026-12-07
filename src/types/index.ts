export interface ProjectMetadata {
  filePath: string;
  fileHash: string;
  daw: string;
  dawVersion: string | null;
  bpm: number | null;
  key: string | null;
  timeSignature: string | null;
  trackCount: number | null;
  durationSecs: number | null;
  sizeBytes: number;
  createdAt: number;
  modifiedAt: number;
}

export type Instrument = "guitar" | "bass" | "drums";

export type CellValue =
  { kind: "fret"; value: string } | { kind: "annotation"; value: string };

export interface TabGrid {
  strings: string[];
  colCount: number;
  cells: Record<string, CellValue>; // key: `${stringIdx}:${colIdx}`
}

export type AIProvider =
  "openai" | "anthropic" | "openrouter" | "ollama" | "lmstudio";

export type AIFeature = "lyrics" | "tabAgent";

// Pre-#143 mechanism, replaced by lyricsRankingEnabled/lyricsRankingModel
// below. No longer read by the Settings UI or migrateAIConfig's output, but
// the type stays (and scripts/ai-cli.ts still sets it) so existing/legacy
// configs and the CLI keep compiling.
export type LyricsDecisionsMode = "auto" | "on" | "off";

// OpenRouter only (see src/lib/openrouter.ts resolveReasoningParam). "off"
// (the default — undefined means "off") sends reasoning:{effort:"none"}
// when the model's catalog entry allows it; "provider-default" sends
// nothing and leaves the provider's own default reasoning behavior in
// place. The named efforts aren't surfaced in Settings — they exist so
// scripts/ai-cli.ts --reasoning can run reasoning-level experiments.
export type LyricsReasoningSetting =
  "off" | "provider-default" | "minimal" | "low" | "medium" | "high";

export interface AIConfig {
  provider: AIProvider;
  apiKey: string;
  baseUrl: string;
  model: string;
  // Optional per-feature overrides; fall back to `model` when empty.
  lyricsModel?: string;
  tabAgentModel?: string;
  // OpenRouter only. Missing/undefined means true (deny data collection/training).
  openRouterDenyDataCollection?: boolean;
  // OpenRouter decisions models (see src/lib/openrouter-decisions.ts) can't
  // generate text, so when the effective lyrics model is one, a separate
  // chat model generates candidates for it to rank. Optional — defaults
  // apply (see DEFAULT_MODELS.openrouter / DEFAULT_LYRICS_CANDIDATE_COUNT in
  // src/lib/ai.ts, and "auto" here).
  lyricsGeneratorModel?: string;
  lyricsCandidateCount?: number;
  lyricsDecisionsMode?: LyricsDecisionsMode;
  // #143 "Suggestion ranking" (Settings → AI provider → Advanced). Off by
  // default and ignored at runtime unless RANKING_ENABLED (src/lib/
  // ai-settings.ts) is also true — see isRankingActive in src/lib/ai.ts.
  // lyricsRankingModel is where migrateAIConfig (src/lib/ai-migration.ts)
  // moves a pre-#143 ranking-only model it finds in `model`/`lyricsModel`,
  // so it's preserved but dormant rather than lost.
  lyricsRankingEnabled?: boolean;
  lyricsRankingModel?: string;
  // Unix ms when the user consented to sending Tab Agent data (section name,
  // chords, instruments/bars/time signature, optional style note, chat
  // history) to a cloud provider. Separate from LyricsAIConfig.cloudConsentAt
  // — the R2 disclosure lists exactly what is sent, and Tab Agent's payload
  // is not the lyrics payload. Missing for local providers or if never
  // granted. A timestamp without tabAgentCloudConsentProvider is treated as
  // stale and must be re-granted (safe default for older configs).
  tabAgentCloudConsentAt?: number;
  // The cloud provider named in the Tab Agent disclosure when consent was
  // granted. Consent is re-asked if the current provider differs.
  tabAgentCloudConsentProvider?: AIProvider;
  // Applied to lyrics calls only (stream, next_word, popup, decisions
  // generators) and the style summary — never the Tab Agent, tab structure,
  // or testAIConnection. See src/lib/ai.ts buildProvider.
  lyricsReasoning?: LyricsReasoningSetting;
}

export interface TabPart {
  id: string;
  name: string;
  instrument: Instrument;
  content: string;
  grid?: TabGrid;
}

export interface Project {
  id: string;
  filePath: string;
  fileHash: string | null;
  title: string;
  daw: string;
  dawVersion: string | null;
  bpm: number | null;
  key: string | null;
  timeSignature: string | null;
  trackCount: number | null;
  sizeBytes: number;
  status: "draft" | "mixed" | "released" | "archived";
  rating: number | null;
  notes: string | null;
  lyrics: string | null;
  todos: string | null;
  tabs: string | null;
  lyricsContext: string | null;
  aiOptOut: boolean;
  durationSecs: number | null;
  createdAt: number;
  modifiedAt: number;
  lastScannedAt: number;
  tags?: string[];
}

export interface BackupRecord {
  id: string;
  projectId: string;
  provider: "local" | "gdrive";
  destination: string;
  snapshotAt: number;
  status: "ok" | "partial" | "failed";
  sizeBytes: number | null;
  checksum: string | null;
  errorMsg: string | null;
  manifestJson: string | null;
  stages: string | null;
  missingCount: number | null;
}

export interface ManifestFile {
  archivePath: string;
  originalPath: string;
  stage: string | null;
  exportType: string | null;
  versionLabel: string | null;
  isFinal: boolean;
  sizeBytes: number;
  sha256: string;
  mtime: number;
}

export interface ManifestMissing {
  originalPath: string;
  stage: string | null;
  reason: string;
}

export interface Manifest {
  schema: number;
  project: { id: string; title: string; alsPath: string };
  createdAt: number;
  appVersion: string;
  files: ManifestFile[];
  missing: ManifestMissing[];
}

export interface StageGroup {
  key: string;
  label: string;
  count: number;
  totalBytes: number;
}

export interface VerifyFileResult {
  archivePath: string;
  originalPath: string;
  status: "ok" | "missing" | "corrupt";
  expectedSha256: string;
  actualSha256: string | null;
}

export interface VerifyReport {
  okCount: number;
  missingCount: number;
  corruptCount: number;
  files: VerifyFileResult[];
}

export type RestoredFileStatus =
  "ok" | "mismatch" | "conflict" | "rejected" | "missing_in_archive" | "error";

export interface RestoredFile {
  archivePath: string;
  restoredPath: string | null;
  stage: string | null;
  versionLabel: string | null;
  isFinal: boolean;
  status: RestoredFileStatus;
  detail: string | null;
}

export interface RestoreOutcome {
  restoredTo: string;
  okCount: number;
  mismatchCount: number;
  conflictCount: number;
  rejectedCount: number;
  errorCount: number;
  files: RestoredFile[];
}

export interface BackupRestore {
  id: string;
  backupId: string;
  restoredTo: string;
  restoredAt: number;
  okCount: number;
  mismatchCount: number;
  errorCount: number;
  errorMsg: string | null;
}

export interface LocalConfig {
  destination: string;
}

// Non-sensitive Drive settings. The client secret and OAuth tokens are held
// by the Rust backend only and never reach the webview.
export interface GDriveConfig {
  clientId: string;
  connected: boolean;
}

export interface Tag {
  id: string;
  name: string;
  color: string;
}

export interface WatchedFolder {
  id: string;
  path: string;
  addedAt: number;
}

export type LyricSuggestionMode =
  "completion" | "alternative" | "next_line" | "next_word";
export type LyricFeedbackMode = "minimal" | "tagged";
export type LyricDisplayMode = "inline" | "popup";
export type LyricRejectionTag =
  "too_cheesy" | "good_rhyme" | "wrong_vibe" | "other";

export interface LyricsAIConfig {
  enabled: boolean;
  mode: LyricDisplayMode;
  enabledModes: LyricSuggestionMode[];
  feedbackMode: LyricFeedbackMode;
  // Unix ms when the user consented to sending lyrics to a cloud provider.
  // Missing for local providers (no consent needed) or if never granted.
  // A timestamp without cloudConsentProvider is treated as stale and must
  // be re-granted (safe default for older configs).
  cloudConsentAt?: number;
  // The cloud provider named in the lyrics disclosure when consent was
  // granted. Consent is re-asked if the current provider differs.
  cloudConsentProvider?: AIProvider;
}

// The opt-in, metadata-only AI activity log (tracing T2, #90). Off by
// default — no span is ever written until the user turns this on. Stored
// the same way as LyricsAIConfig (a backup_configs JSON row), not tied to
// the lyrics feature.
export interface AiActivityConfig {
  keepAiActivityLog: boolean;
}

export type ProjectFileKind = "mix_project" | "master_project" | "export";
export type ExportType =
  "mix" | "master" | "stems" | "instrumental" | "alternate";

export interface ProjectFile {
  id: string;
  projectId: string;
  kind: ProjectFileKind;
  exportType: ExportType | null;
  filePath: string;
  fileName: string;
  sizeBytes: number;
  versionLabel: string;
  fileDate: number;
  isFinal: boolean;
  linkedProjectId: string | null;
  sampleRate: number | null;
  bitDepth: number | null;
  channels: number | null;
  durationSecs: number | null;
  peakDb: number | null;
  clipped: boolean;
  lossy: boolean;
  mediaMissingCount: number | null;
  mediaExternalCount: number | null;
  note: string | null;
  createdAt: number;
}
