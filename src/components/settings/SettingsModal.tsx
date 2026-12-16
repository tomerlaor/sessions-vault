import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import {
  getLocalConfig,
  setLocalConfig,
  isGDriveConnected,
  connectGDrive,
  disconnectGDrive,
  getGDriveFolderConfig,
  setGDriveFolderConfig,
} from "../../db/queries/backups";
import { deleteSecret } from "../../lib/keychain";
import {
  getAIConfigWithoutKey,
  getAIKey,
  hasAIKey,
  setAIConfig,
} from "../../db/queries/ai";
import {
  getLyricsAIConfig,
  setLyricsAIConfig,
  clearStyleMemory,
} from "../../db/queries/lyrics-ai";
import { getAiActivityConfig } from "../../db/queries/ai-trace";
import { testAIConnection } from "../../lib/ai";
import { freshAIConfig } from "../../lib/ai-migration";
import { traced } from "../../lib/ai-trace";
import {
  clearAiActivityLog,
  getActiveTraceStore,
  getAiActivityLogCount,
  setKeepAiActivityLog,
} from "../../lib/ai-trace/runtime";
import {
  decideDisableToggle,
  formatEntryCount,
} from "../../lib/ai-trace/settings-log-ui";
import {
  needsCloudConsent,
  pickLocalProvider,
  revokeLyricsCloudConsent,
  revokeTabAgentCloudConsent,
  switchToLocalAIConfig,
} from "../../lib/lyrics-privacy";
import CloudConsentSection from "./CloudConsentSection";
import AIProviderSection from "./AIProviderSection";
import type {
  LocalConfig,
  AIConfig,
  LyricsAIConfig,
  AiActivityConfig,
} from "../../types";
import LyricsAiSettings from "./LyricsAiSettings";
import LyricsCloudConsentModal from "../shared/LyricsCloudConsentModal";
import Icon from "../shared/Icon";
import BackupScheduleSection from "./BackupScheduleSection";

interface Props {
  onClose: () => void;
}

function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 10,
        fontWeight: 700,
        letterSpacing: "0.08em",
        textTransform: "uppercase",
        color: "var(--text-3)",
        marginBottom: 10,
      }}
    >
      {children}
    </div>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <div
      style={{
        fontSize: 11,
        color: "var(--text-3)",
        lineHeight: 1.6,
        marginBottom: 10,
      }}
    >
      {children}
    </div>
  );
}

function FolderRow({
  path,
  onPick,
  label,
}: {
  path: string | null;
  onPick: () => void;
  label: string;
}) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
      <div
        style={{
          flex: 1,
          fontSize: 11,
          color: path ? "var(--text-2)" : "var(--text-3)",
          fontFamily: "var(--font-mono)",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {path ?? "Not set"}
      </div>
      <button
        className="tb-btn"
        style={{ fontSize: 11, padding: "4px 10px", flexShrink: 0 }}
        onClick={onPick}
      >
        {path ? "Change…" : label}
      </button>
    </div>
  );
}

export default function SettingsModal({ onClose }: Props) {
  const [localCfg, setLocalCfg] = useState<LocalConfig | null>(null);
  const [gdriveFolderCfg, setGDriveFolderCfg] = useState<LocalConfig | null>(
    null,
  );
  const [gdriveConnected, setGdriveConnected] = useState(false);
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectErr, setConnectErr] = useState<string | null>(null);
  const [detectedPaths, setDetectedPaths] = useState<string[]>([]);

  const [aiCfg, setAiCfg] = useState<AIConfig>(freshAIConfig);
  const [lyricsAICfg, setLyricsAICfgState] = useState<LyricsAIConfig>({
    enabled: false,
    mode: "inline",
    enabledModes: ["completion"],
    feedbackMode: "minimal",
  });
  const [pendingLyricsCfg, setPendingLyricsCfg] =
    useState<LyricsAIConfig | null>(null);
  // Off by default — opt-in, metadata only (tracing T2, #90).
  const [aiActivityCfg, setAiActivityCfgState] = useState<AiActivityConfig>({
    keepAiActivityLog: false,
  });
  const [aiActivityCount, setAiActivityCount] = useState(0);
  const [confirmDisableLog, setConfirmDisableLog] = useState(false);
  const [logDeletedFeedback, setLogDeletedFeedback] = useState(false);
  const [clearingLog, setClearingLog] = useState(false);
  const [clearedFeedback, setClearedFeedback] = useState(false);
  // Shown instead of "Log deleted"/"Cleared" when clearAll() couldn't fully
  // delete the rows (DELETEs failed, VACUUM failed after retries, or rows
  // remained) — H2, #118.
  const [logErrorFeedback, setLogErrorFeedback] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<"ok" | "error" | null>(null);
  const [aiTestErr, setAiTestErr] = useState<string | null>(null);
  const [aiTestDurationMs, setAiTestDurationMs] = useState<number | null>(null);

  // Existence check only: never reads the secret, so it can't prompt.
  useEffect(() => {
    hasAIKey(aiCfg.provider).then(setKeySaved, () => setKeySaved(false));
  }, [aiCfg.provider]);

  useEffect(() => {
    Promise.all([
      getLocalConfig(),
      getGDriveFolderConfig(),
      isGDriveConnected(),
      invoke<string[]>("detect_gdrive_paths"),
      getAIConfigWithoutKey(),
      getLyricsAIConfig(),
      getAiActivityConfig(),
      getAiActivityLogCount(),
    ]).then(([lc, gf, gc, paths, ai, lyricsAI, aiActivity, logCount]) => {
      setLocalCfg(lc);
      setGDriveFolderCfg(gf);
      setGdriveConnected(gc);
      setDetectedPaths(paths);
      if (ai) setAiCfg(ai);
      setLyricsAICfgState(lyricsAI);
      setAiActivityCfgState(aiActivity);
      setAiActivityCount(logCount);
    });
  }, []);

  const pickFolder = useCallback(
    async (title: string): Promise<string | null> => {
      const sel = await open({ directory: true, multiple: false, title });
      if (!sel) return null;
      return typeof sel === "string" ? sel : (sel as { path: string }).path;
    },
    [],
  );

  const handleLocalFolder = useCallback(async () => {
    const path = await pickFolder("Select local backup folder");
    if (!path) return;
    const cfg: LocalConfig = { destination: path };
    await setLocalConfig(cfg);
    setLocalCfg(cfg);
  }, [pickFolder]);

  const handleGDriveFolder = useCallback(async () => {
    const path = await pickFolder("Select your Google Drive synced folder");
    if (!path) return;
    const cfg: LocalConfig = { destination: path };
    await setGDriveFolderConfig(cfg);
    setGDriveFolderCfg(cfg);
  }, [pickFolder]);

  const handleConnect = useCallback(async () => {
    if (!clientId.trim() || !clientSecret.trim()) {
      setConnectErr("Both fields are required");
      return;
    }
    setConnectErr(null);
    setConnecting(true);
    try {
      await connectGDrive(clientId.trim(), clientSecret.trim());
      setGdriveConnected(true);
      setClientId("");
      setClientSecret("");
    } catch (e) {
      setConnectErr(e instanceof Error ? e.message : String(e));
    } finally {
      setConnecting(false);
    }
  }, [clientId, clientSecret]);

  const handleDisconnect = useCallback(async () => {
    await disconnectGDrive();
    setGdriveConnected(false);
  }, []);

  const handleSaveAI = useCallback(async (next: AIConfig) => {
    setAiCfg(next);
    setAiTestResult(null);
    await setAIConfig(next);
    if (next.apiKey) setKeySaved(true);
  }, []);

  const handleRemoveKey = useCallback(async () => {
    await deleteSecret(`ai.apikey.${aiCfg.provider}`);
    setKeySaved(false);
    setAiTestResult(null);
  }, [aiCfg.provider]);

  const commitLyricsConfig = useCallback(async (next: LyricsAIConfig) => {
    setLyricsAICfgState(next);
    await setLyricsAIConfig(next);
    window.dispatchEvent(
      new CustomEvent("lyrics-ai-config-changed", { detail: next }),
    );
  }, []);

  const handleLyricsAIChange = useCallback(
    async (next: LyricsAIConfig) => {
      if (
        next.enabled &&
        needsCloudConsent(
          aiCfg.provider,
          next.cloudConsentAt,
          next.cloudConsentProvider,
        )
      ) {
        setPendingLyricsCfg(next);
        return;
      }
      await commitLyricsConfig(next);
    },
    [aiCfg.provider, commitLyricsConfig],
  );

  const handleConsentUseCloud = useCallback(async () => {
    if (!pendingLyricsCfg) return;
    await commitLyricsConfig({
      ...pendingLyricsCfg,
      cloudConsentAt: Date.now(),
      cloudConsentProvider: aiCfg.provider,
    });
    setPendingLyricsCfg(null);
  }, [pendingLyricsCfg, commitLyricsConfig, aiCfg.provider]);

  const handleConsentSwitchToLocal = useCallback(async () => {
    if (!pendingLyricsCfg) return;
    const nextAiCfg = switchToLocalAIConfig(aiCfg);
    await handleSaveAI(nextAiCfg);
    await commitLyricsConfig(pendingLyricsCfg);
    setPendingLyricsCfg(null);
  }, [pendingLyricsCfg, aiCfg, handleSaveAI, commitLyricsConfig]);

  const handleRevokeLyricsConsent = useCallback(async () => {
    await commitLyricsConfig(revokeLyricsCloudConsent(lyricsAICfg));
  }, [lyricsAICfg, commitLyricsConfig]);

  const handleRevokeTabAgentConsent = useCallback(async () => {
    await handleSaveAI(revokeTabAgentCloudConsent(aiCfg));
  }, [aiCfg, handleSaveAI]);

  const handleClearGlobalMemory = useCallback(async () => {
    await clearStyleMemory(null);
  }, []);

  const handleTestAI = useCallback(async () => {
    setAiTesting(true);
    setAiTestResult(null);
    setAiTestErr(null);
    setAiTestDurationMs(null);
    const t0 = Date.now();
    try {
      // The key is only read from the keychain when actually needed.
      const apiKey = aiCfg.apiKey || (await getAIKey(aiCfg.provider));
      const { store, salt } = await getActiveTraceStore();
      await traced(
        { feature: "settings", operation: "test_connection", store, salt },
        (ctx) => testAIConnection({ ...aiCfg, apiKey }, { trace: ctx }),
      );
      setAiTestResult("ok");
      setAiTestDurationMs(Date.now() - t0);
    } catch (e) {
      setAiTestResult("error");
      setAiTestErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAiTesting(false);
    }
  }, [aiCfg]);

  const handleToggleKeepAiActivityLog = useCallback(
    async (nextChecked: boolean) => {
      if (!nextChecked) {
        // Refresh before deciding: `aiActivityCount` can be stale (e.g. an
        // AI call logged an entry since the count was last fetched), and a
        // stale 0 would skip the "Turn off and delete N entries?" confirm
        // it should show (UX nit, #118).
        const freshCount = await getAiActivityLogCount();
        setAiActivityCount(freshCount);
        if (
          decideDisableToggle(false, freshCount).action === "confirm_disable"
        ) {
          setConfirmDisableLog(true);
          return;
        }
        setConfirmDisableLog(false);
        setAiActivityCfgState({ keepAiActivityLog: false });
        const { ok } = await setKeepAiActivityLog(false);
        setAiActivityCount(0);
        if (!ok) {
          setLogErrorFeedback(true);
          setTimeout(() => setLogErrorFeedback(false), 2000);
        }
        return;
      }
      setConfirmDisableLog(false);
      setAiActivityCfgState({ keepAiActivityLog: true });
      await setKeepAiActivityLog(true);
      // Refresh so "Clear log" isn't stuck disabled on a stale 0 right
      // after turning logging back on (UX nit, #118).
      setAiActivityCount(await getAiActivityLogCount());
    },
    [],
  );

  const handleCancelDisableLog = useCallback(() => {
    setConfirmDisableLog(false);
  }, []);

  const handleConfirmDisableLog = useCallback(async () => {
    setConfirmDisableLog(false);
    setAiActivityCfgState({ keepAiActivityLog: false });
    const { ok } = await setKeepAiActivityLog(false);
    setAiActivityCount(0);
    if (ok) {
      setLogDeletedFeedback(true);
      setTimeout(() => setLogDeletedFeedback(false), 2000);
    } else {
      setLogErrorFeedback(true);
      setTimeout(() => setLogErrorFeedback(false), 2000);
    }
  }, []);

  const handleClearAiActivityLog = useCallback(async () => {
    setClearingLog(true);
    try {
      const { ok } = await clearAiActivityLog();
      // Re-fetch rather than assuming 0 — if the clear failed, rows may
      // still be there and the count/Clear-button state should say so
      // (H2, #118).
      setAiActivityCount(await getAiActivityLogCount());
      if (ok) {
        setClearedFeedback(true);
        setTimeout(() => setClearedFeedback(false), 2000);
      } else {
        setLogErrorFeedback(true);
        setTimeout(() => setLogErrorFeedback(false), 2000);
      }
    } finally {
      setClearingLog(false);
    }
  }, []);

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 300,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(0,0,0,0.55)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: 460,
          maxHeight: "80vh",
          background: "var(--bg-1)",
          border: "1px solid var(--line-2)",
          borderRadius: 10,
          boxShadow: "0 16px 48px rgba(0,0,0,0.5)",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            padding: "14px 16px",
            borderBottom: "1px solid var(--line)",
            flexShrink: 0,
          }}
        >
          <Icon
            name="settings"
            size={14}
            style={{ marginRight: 8, color: "var(--text-2)" }}
          />
          <span style={{ fontWeight: 600, fontSize: 14, flex: 1 }}>
            Settings
          </span>
          <button
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "var(--text-3)",
              padding: 4,
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>

        <div
          style={{
            padding: 20,
            display: "flex",
            flexDirection: "column",
            gap: 24,
            overflowY: "auto",
          }}
        >
          {/* ── Local backup ── */}
          <section>
            <SectionTitle>Local backup</SectionTitle>
            <Hint>
              Backups are saved as ZIP files in this folder. Choose any local
              drive or external disk.
            </Hint>
            <FolderRow
              path={localCfg?.destination ?? null}
              onPick={handleLocalFolder}
              label="Choose folder…"
            />
          </section>

          <div style={{ height: 1, background: "var(--line)" }} />

          {/* ── Google Drive ── */}
          <section>
            <SectionTitle>Google Drive</SectionTitle>

            {/* Option 1: Desktop app */}
            <div style={{ marginBottom: 16 }}>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--text-1)",
                  marginBottom: 6,
                }}
              >
                Option 1 — Google Drive desktop app
              </div>
              <Hint>
                If you have <b>Google Drive for Desktop</b> installed, it syncs
                a local folder on your Mac. Pick that folder and backups will
                appear in your Drive automatically — no API setup needed.
              </Hint>

              {detectedPaths.length > 0 ? (
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    marginBottom: 8,
                  }}
                >
                  {detectedPaths.map((p) => {
                    const isActive = gdriveFolderCfg?.destination === p;
                    const email = p.match(/GoogleDrive-([^/]+)/)?.[1] ?? p;
                    return (
                      <div
                        key={p}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: 8,
                          background: isActive ? "var(--bg-3)" : "var(--bg-2)",
                          border: `1px solid ${isActive ? "var(--accent)" : "var(--line)"}`,
                          borderRadius: 6,
                          padding: "8px 10px",
                        }}
                      >
                        <div
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: "50%",
                            background: "#5cd18b",
                            flexShrink: 0,
                          }}
                        />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              color: "var(--text-1)",
                            }}
                          >
                            {email}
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
                          >
                            {p}
                          </div>
                        </div>
                        {isActive ? (
                          <span
                            style={{
                              fontSize: 10,
                              color: "var(--accent)",
                              fontWeight: 600,
                            }}
                          >
                            Active
                          </span>
                        ) : (
                          <button
                            className="tb-btn"
                            style={{ fontSize: 11, padding: "3px 8px" }}
                            onClick={async () => {
                              const cfg = { destination: p };
                              await setGDriveFolderConfig(cfg);
                              setGDriveFolderCfg(cfg);
                            }}
                          >
                            Use this
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--text-3)",
                    marginBottom: 8,
                    padding: "8px 10px",
                    background: "var(--bg-2)",
                    border: "1px solid var(--line)",
                    borderRadius: 6,
                  }}
                >
                  No active Google Drive sync detected on this machine.
                </div>
              )}

              <FolderRow
                path={gdriveFolderCfg?.destination ?? null}
                onPick={handleGDriveFolder}
                label="Choose folder manually…"
              />
            </div>

            {/* Divider */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                margin: "4px 0 16px",
              }}
            >
              <div style={{ flex: 1, height: 1, background: "var(--line)" }} />
              <span
                style={{
                  fontSize: 10,
                  color: "var(--text-3)",
                  textTransform: "uppercase",
                  letterSpacing: "0.06em",
                }}
              >
                or
              </span>
              <div style={{ flex: 1, height: 1, background: "var(--line)" }} />
            </div>

            {/* Option 2: OAuth API */}
            <div>
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: "var(--text-1)",
                  marginBottom: 6,
                }}
              >
                Option 2 — Google Drive API
              </div>
              <Hint>
                Uploads backups directly via the Google Drive API. Requires
                OAuth credentials from Google Cloud Console:
              </Hint>
              <ol
                style={{
                  margin: "0 0 12px 16px",
                  padding: 0,
                  fontSize: 11,
                  color: "var(--text-2)",
                  lineHeight: 1.8,
                }}
              >
                <li>
                  Go to <b>console.cloud.google.com</b> and create a project
                </li>
                <li>
                  Enable the <b>Google Drive API</b> for that project
                </li>
                <li>
                  Navigate to <b>APIs &amp; Services → Credentials</b>
                </li>
                <li>
                  Click <b>Create Credentials → OAuth client ID</b>
                </li>
                <li>
                  Choose <b>Desktop app</b> as the application type
                </li>
                <li>
                  Copy the <b>Client ID</b> and <b>Client Secret</b> below
                </li>
              </ol>

              {gdriveConnected ? (
                <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                  <div
                    style={{
                      width: 8,
                      height: 8,
                      borderRadius: "50%",
                      background: "#5cd18b",
                      flexShrink: 0,
                    }}
                  />
                  <span
                    style={{ fontSize: 12, color: "var(--text-2)", flex: 1 }}
                  >
                    Connected
                  </span>
                  <button
                    className="tb-btn"
                    style={{ fontSize: 11, padding: "4px 10px" }}
                    onClick={handleDisconnect}
                  >
                    Disconnect
                  </button>
                </div>
              ) : (
                <div
                  style={{ display: "flex", flexDirection: "column", gap: 8 }}
                >
                  <input
                    className="notes-area"
                    placeholder="Client ID"
                    value={clientId}
                    onChange={(e) => setClientId(e.target.value)}
                    style={{
                      fontSize: 11,
                      padding: "6px 8px",
                      height: "auto",
                      resize: "none",
                      fontFamily: "var(--font-mono)",
                    }}
                  />
                  <input
                    className="notes-area"
                    placeholder="Client Secret"
                    type="password"
                    value={clientSecret}
                    onChange={(e) => setClientSecret(e.target.value)}
                    style={{
                      fontSize: 11,
                      padding: "6px 8px",
                      height: "auto",
                      resize: "none",
                      fontFamily: "var(--font-mono)",
                    }}
                  />
                  {connectErr && (
                    <div style={{ fontSize: 11, color: "#ff5a5a" }}>
                      {connectErr}
                    </div>
                  )}
                  <button
                    className="tb-btn primary"
                    style={{
                      fontSize: 11,
                      padding: "5px 12px",
                      alignSelf: "flex-start",
                    }}
                    disabled={connecting}
                    onClick={handleConnect}
                  >
                    {connecting ? "Opening browser…" : "Connect Google Drive"}
                  </button>
                </div>
              )}
            </div>
          </section>

          <div style={{ height: 1, background: "var(--line)" }} />

          {/* ── Scheduled backups and samples ── */}
          <BackupScheduleSection SectionTitle={SectionTitle} Hint={Hint} />

          <div style={{ height: 1, background: "var(--line)" }} />

          {/* ── AI provider ── */}
          <section>
            <AIProviderSection
              cfg={aiCfg}
              keySaved={keySaved}
              setCfg={setAiCfg}
              saveCfg={handleSaveAI}
              onRemoveKey={handleRemoveKey}
              testing={aiTesting}
              testResult={aiTestResult}
              testDurationMs={aiTestDurationMs}
              testErr={aiTestErr}
              onTest={handleTestAI}
            />

            <div
              style={{
                height: 1,
                background: "var(--line)",
                margin: "14px 0 10px",
              }}
            />

            <CloudConsentSection
              lyricsProvider={lyricsAICfg.cloudConsentProvider}
              lyricsGrantedAt={lyricsAICfg.cloudConsentAt}
              tabAgentProvider={aiCfg.tabAgentCloudConsentProvider}
              tabAgentGrantedAt={aiCfg.tabAgentCloudConsentAt}
              onRevokeLyrics={handleRevokeLyricsConsent}
              onRevokeTabAgent={handleRevokeTabAgentConsent}
            />

            <div
              style={{
                height: 1,
                background: "var(--line)",
                margin: "14px 0 10px",
              }}
            />

            <label
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={aiActivityCfg.keepAiActivityLog}
                onChange={(e) =>
                  handleToggleKeepAiActivityLog(e.target.checked)
                }
                style={{
                  accentColor: "var(--accent)",
                  width: 13,
                  height: 13,
                  marginTop: 2,
                }}
              />
              <span style={{ fontSize: 12, color: "var(--text-1)" }}>
                Keep AI activity log
              </span>
            </label>
            {confirmDisableLog && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  fontSize: 11,
                  marginTop: 6,
                }}
              >
                <span style={{ color: "var(--text-2)" }}>
                  Turn off and delete {formatEntryCount(aiActivityCount)}?
                </span>
                <button
                  className="tb-btn"
                  style={{ fontSize: 10, padding: "2px 8px" }}
                  onClick={handleConfirmDisableLog}
                >
                  Delete
                </button>
                <button
                  className="tb-btn"
                  style={{ fontSize: 10, padding: "2px 8px" }}
                  onClick={handleCancelDisableLog}
                >
                  Cancel
                </button>
              </div>
            )}
            {logDeletedFeedback && (
              <div
                style={{ fontSize: 11, color: "var(--green)", marginTop: 6 }}
              >
                Log deleted
              </div>
            )}
            {logErrorFeedback && (
              <div style={{ fontSize: 11, color: "var(--red)", marginTop: 6 }}>
                Couldn&apos;t delete the log. Try again.
              </div>
            )}
            <Hint>
              Saves a local record of each AI request: when it ran and how long
              it took, which feature, song, provider and model, token counts and
              estimated cost, and whether it succeeded (with a short error note
              if not). If a suggestion was shown, it also records whether you
              accepted, dismissed or rejected it, any feedback tag you chose,
              and roughly how quickly you decided. It never stores the text of
              your lyrics, tabs, chats or prompts. Stays on this Mac, in the
              app&apos;s config folder (ai-traces.db), and is never included in
              backups. Turning this off deletes the existing log. Off by
              default.
            </Hint>
            {aiActivityCfg.keepAiActivityLog && (
              <button
                className="tb-btn"
                style={{ fontSize: 11, padding: "4px 12px" }}
                disabled={clearingLog || aiActivityCount === 0}
                onClick={handleClearAiActivityLog}
              >
                {clearingLog
                  ? "Clearing…"
                  : clearedFeedback
                    ? "Cleared"
                    : "Clear log"}
              </button>
            )}
          </section>

          <div style={{ height: 1, background: "var(--line)" }} />

          {/* ── Lyrics AI ── */}
          <section>
            <SectionTitle>Lyrics AI</SectionTitle>
            <Hint>
              AI-powered autocomplete and brainstorm suggestions while writing
              lyrics. Uses your AI assistant settings above.
            </Hint>
            <LyricsAiSettings
              cfg={lyricsAICfg}
              onChange={handleLyricsAIChange}
              onClearGlobalMemory={handleClearGlobalMemory}
            />
          </section>
        </div>
      </div>

      {pendingLyricsCfg && (
        <LyricsCloudConsentModal
          provider={aiCfg.provider}
          localProvider={pickLocalProvider(aiCfg.provider)}
          localBaseUrl={aiCfg.baseUrl}
          onUseCloud={handleConsentUseCloud}
          onSwitchToLocal={handleConsentSwitchToLocal}
          onDismiss={() => setPendingLyricsCfg(null)}
        />
      )}
    </div>
  );
}
