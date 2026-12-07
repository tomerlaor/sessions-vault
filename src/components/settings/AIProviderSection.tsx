import { useEffect, useState } from "react";
import type { AIConfig, AIProvider } from "../../types";
import { OPENAI_MODELS, ANTHROPIC_MODELS, DEFAULT_MODELS } from "../../lib/ai";
import {
  RANKING_ENABLED,
  MIN_LYRICS_CANDIDATE_COUNT,
  MAX_LYRICS_CANDIDATE_COUNT,
  DEFAULT_LYRICS_CANDIDATE_COUNT,
  RANKING_ONLY_WRITER_WARNING,
  friendlyModelName,
  friendlyModelLabel,
} from "../../lib/ai-settings";
import { isRankingOnlyModel } from "../../lib/openrouter-decisions";
import {
  switchAIProvider,
  LOCAL_PROVIDER_DEFAULT_BASE_URL,
} from "../../lib/lyrics-privacy";
import { OpenRouterModelPicker } from "./OpenRouterModelPicker";

interface Props {
  cfg: AIConfig;
  keySaved: boolean;
  // Updates local component state only (mirrors the parent's draft state),
  // for fields — just the API key — that persist on blur rather than on
  // every keystroke.
  setCfg: (next: AIConfig) => void;
  // Persists immediately (writes the keychain/DB row).
  saveCfg: (next: AIConfig) => void;
  onRemoveKey: () => void;
  testing: boolean;
  testResult: "ok" | "error" | null;
  testDurationMs: number | null;
  testErr: string | null;
  onTest: () => void;
  // Advanced is collapsed by default in every real call site; exposed only
  // so tests can render it already open without faking a click.
  initialAdvancedOpen?: boolean;
}

const PROVIDERS: { id: AIProvider; label: string }[] = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "ollama", label: "Ollama" },
  { id: "lmstudio", label: "LM Studio" },
];

function Hint({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.6 }}>
      {children}
    </div>
  );
}

function FieldLabel({
  htmlFor,
  children,
}: {
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <label
      htmlFor={htmlFor}
      style={{
        fontSize: 11,
        fontWeight: 600,
        color: "var(--text-1)",
      }}
    >
      {children}
    </label>
  );
}

function RecommendedBadge() {
  return (
    <span
      style={{
        fontSize: 9,
        fontWeight: 700,
        letterSpacing: "0.04em",
        textTransform: "uppercase",
        color: "var(--accent)",
        border: "1px solid var(--accent)",
        borderRadius: 3,
        padding: "0 4px",
      }}
    >
      Recommended
    </span>
  );
}

export const RANKING_COMING_SOON_ID = "ai-provider-ranking-coming-soon";

function ComingSoonBadge() {
  return (
    <span
      id={RANKING_COMING_SOON_ID}
      style={{
        fontSize: 9,
        fontWeight: 700,
        letterSpacing: "0.04em",
        textTransform: "uppercase",
        color: "var(--text-muted)",
        border: "1px solid var(--line-2)",
        borderRadius: 3,
        padding: "0 4px",
      }}
    >
      Coming soon
    </span>
  );
}

export function removeKeyConfirmMessage(providerLabel: string): string {
  return `Remove the saved ${providerLabel} API key from Keychain? AI features will stop working until you add a new one.`;
}

function WriterWarning({ modelId }: { modelId: string }) {
  if (!isRankingOnlyModel(modelId)) return null;
  return (
    <div role="alert" style={{ fontSize: 11, color: "var(--red)" }}>
      {RANKING_ONLY_WRITER_WARNING}
    </div>
  );
}

// Friendly-name + id caption shown under every model field, with a
// "Recommended" tag when `modelId` is this provider's default.
function ModelCaption({
  modelId,
  isRecommended,
}: {
  modelId: string;
  isRecommended: boolean;
}) {
  if (!modelId) return null;
  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 10,
        color: "var(--text-muted)",
      }}
    >
      <span>{friendlyModelLabel(modelId)}</span>
      {isRecommended && <RecommendedBadge />}
    </div>
  );
}

export default function AIProviderSection({
  cfg,
  keySaved,
  setCfg,
  saveCfg,
  onRemoveKey,
  testing,
  testResult,
  testDurationMs,
  testErr,
  onTest,
  initialAdvancedOpen = false,
}: Props) {
  const [replacingKey, setReplacingKey] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(initialAdvancedOpen);

  // Once a key is (re)saved, drop back to the "✓ Key saved" row.
  useEffect(() => {
    if (keySaved) setReplacingKey(false);
  }, [keySaved]);

  const isOpenRouter = cfg.provider === "openrouter";
  const isCloud =
    cfg.provider === "openai" || cfg.provider === "anthropic" || isOpenRouter;
  const isLocal = cfg.provider === "ollama" || cfg.provider === "lmstudio";

  const providerDefaultModel = DEFAULT_MODELS[cfg.provider];
  const effectiveModel = cfg.model || providerDefaultModel;
  const modelOptions =
    cfg.provider === "openai"
      ? OPENAI_MODELS
      : cfg.provider === "anthropic"
        ? ANTHROPIC_MODELS
        : null;
  const defaultBaseUrl = LOCAL_PROVIDER_DEFAULT_BASE_URL[cfg.provider] ?? "";

  const connectedLabel =
    friendlyModelName(effectiveModel) ?? effectiveModel ?? cfg.provider;
  const testMessage =
    testResult === "ok"
      ? `✓ Connected to ${connectedLabel}${
          testDurationMs != null
            ? ` (${(testDurationMs / 1000).toFixed(1)} s)`
            : ""
        }`
      : testResult === "error"
        ? testErr || "Couldn't connect. Check your key and model, then retry."
        : null;

  const genericModelField = (opts: {
    id: string;
    value: string;
    emptyPlaceholder: string;
    onCommit: (modelId: string) => void;
  }) => (
    <>
      {modelOptions && (
        <datalist id={`${opts.id}-list`}>
          {modelOptions.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      )}
      <input
        id={opts.id}
        className="notes-area ai-field"
        list={modelOptions ? `${opts.id}-list` : undefined}
        placeholder={opts.emptyPlaceholder}
        value={opts.value}
        onChange={(e) => opts.onCommit(e.target.value)}
        style={{
          fontSize: 11,
          padding: "6px 8px",
          height: "auto",
          fontFamily: "var(--font-mono)",
        }}
      />
    </>
  );

  return (
    <section>
      <div style={{ fontSize: 13, fontWeight: 700, color: "var(--text-0)" }}>
        AI provider
      </div>
      <Hint>Powers the lyrics helper and the Tab structure generator.</Hint>
      <div style={{ height: 10 }} />

      {/* Provider segmented control */}
      <div style={{ display: "flex", gap: 4, marginBottom: 12 }}>
        {PROVIDERS.map((p) => (
          <button
            key={p.id}
            className="tb-btn"
            aria-pressed={cfg.provider === p.id}
            style={
              cfg.provider === p.id
                ? {
                    background: "var(--accent)",
                    borderColor: "var(--accent)",
                    color: "#1a0a00",
                    fontWeight: 600,
                  }
                : {}
            }
            onClick={() => saveCfg(switchAIProvider(cfg, p.id))}
          >
            {p.label}
          </button>
        ))}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {/* API key / Server address */}
        {isCloud && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {keySaved && !replacingKey ? (
              <>
                <span
                  style={{
                    fontSize: 11,
                    fontWeight: 600,
                    color: "var(--text-1)",
                  }}
                >
                  API key
                </span>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 11,
                  }}
                >
                  <span style={{ color: "var(--green)" }}>
                    ✓ Key saved in Keychain
                  </span>
                  <button
                    className="tb-btn"
                    style={{ fontSize: 10, padding: "2px 8px" }}
                    onClick={() => setReplacingKey(true)}
                  >
                    Replace
                  </button>
                  <button
                    className="tb-btn"
                    style={{ fontSize: 10, padding: "2px 8px" }}
                    onClick={() => {
                      if (
                        window.confirm(
                          removeKeyConfirmMessage(
                            PROVIDERS.find((p) => p.id === cfg.provider)
                              ?.label ?? cfg.provider,
                          ),
                        )
                      ) {
                        onRemoveKey();
                      }
                    }}
                  >
                    Remove
                  </button>
                </div>
              </>
            ) : (
              <>
                <FieldLabel htmlFor="ai-provider-key">API key</FieldLabel>
                <input
                  id="ai-provider-key"
                  className="notes-area ai-field"
                  type="password"
                  autoFocus={replacingKey}
                  placeholder={
                    cfg.provider === "openai"
                      ? "OpenAI API key (sk-…)"
                      : cfg.provider === "openrouter"
                        ? "OpenRouter API key (sk-or-…)"
                        : "Anthropic API key (sk-ant-…)"
                  }
                  value={cfg.apiKey}
                  onChange={(e) => setCfg({ ...cfg, apiKey: e.target.value })}
                  onBlur={() => {
                    if (!cfg.apiKey) return;
                    saveCfg(cfg);
                    setCfg({ ...cfg, apiKey: "" });
                  }}
                  style={{
                    fontSize: 11,
                    padding: "6px 8px",
                    height: "auto",
                    fontFamily: "var(--font-mono)",
                  }}
                />
              </>
            )}
          </div>
        )}

        {isLocal && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <FieldLabel htmlFor="ai-provider-server">Server address</FieldLabel>
            <input
              id="ai-provider-server"
              className="notes-area ai-field"
              placeholder={defaultBaseUrl}
              value={cfg.baseUrl}
              onChange={(e) => saveCfg({ ...cfg, baseUrl: e.target.value })}
              style={{
                fontSize: 11,
                padding: "6px 8px",
                height: "auto",
                fontFamily: "var(--font-mono)",
              }}
            />
          </div>
        )}

        {/* Model */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <FieldLabel htmlFor="ai-provider-model">Model</FieldLabel>
          {isOpenRouter ? (
            <OpenRouterModelPicker
              id="ai-provider-model"
              value={cfg.model}
              onChange={(model) => saveCfg({ ...cfg, model })}
              placeholder="Search models or type an id…"
            />
          ) : (
            genericModelField({
              id: "ai-provider-model",
              value: cfg.model,
              emptyPlaceholder: modelOptions
                ? "Model name or pick from list…"
                : "Model name (e.g. llama3, mistral)",
              onCommit: (model) => saveCfg({ ...cfg, model }),
            })
          )}
          <ModelCaption
            modelId={effectiveModel}
            isRecommended={effectiveModel === providerDefaultModel}
          />
          <WriterWarning modelId={effectiveModel} />
          <Hint>
            Used for every AI feature unless you change it under Advanced.
          </Hint>
        </div>

        {/* OpenRouter-only privacy checkbox */}
        {isOpenRouter && (
          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
            <label
              htmlFor="ai-provider-privacy"
              style={{
                display: "flex",
                alignItems: "flex-start",
                gap: 8,
                fontSize: 12,
                color: "var(--text-1)",
                cursor: "pointer",
              }}
            >
              <input
                id="ai-provider-privacy"
                type="checkbox"
                checked={cfg.openRouterDenyDataCollection !== false}
                onChange={(e) =>
                  saveCfg({
                    ...cfg,
                    openRouterDenyDataCollection: e.target.checked,
                  })
                }
                style={{
                  accentColor: "var(--accent)",
                  width: 13,
                  height: 13,
                  marginTop: 1,
                }}
              />
              Only use providers that don&apos;t store or train on your prompts
            </label>
            <Hint>Some models may be unavailable.</Hint>
          </div>
        )}

        {/* Test connection */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <button
              className="tb-btn"
              style={{ fontSize: 11, padding: "4px 12px" }}
              disabled={testing}
              onClick={onTest}
            >
              {testing ? "Testing…" : "Test connection"}
            </button>
          </div>
          <div
            aria-live="polite"
            style={{
              fontSize: 11,
              color:
                testResult === "ok"
                  ? "var(--green)"
                  : testResult === "error"
                    ? "var(--red)"
                    : "var(--text-muted)",
              minHeight: 14,
            }}
          >
            {testMessage}
          </div>
        </div>

        {/* Advanced model settings */}
        <div style={{ marginTop: 4 }}>
          <button
            type="button"
            className="tb-btn"
            aria-expanded={advancedOpen}
            aria-controls={advancedOpen ? "ai-provider-advanced" : undefined}
            onClick={() => setAdvancedOpen((v) => !v)}
            style={{ fontSize: 11, padding: "4px 10px" }}
          >
            Advanced model settings {advancedOpen ? "▾" : "▸"}
          </button>

          {advancedOpen && (
            <div
              id="ai-provider-advanced"
              style={{
                marginTop: 10,
                display: "flex",
                flexDirection: "column",
                gap: 14,
              }}
            >
              {/* Per-feature overrides */}
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <FieldLabel htmlFor="ai-provider-lyrics-model">
                  Lyrics suggestions
                </FieldLabel>
                {isOpenRouter ? (
                  <OpenRouterModelPicker
                    id="ai-provider-lyrics-model"
                    value={cfg.lyricsModel ?? ""}
                    onChange={(lyricsModel) => saveCfg({ ...cfg, lyricsModel })}
                    placeholder="Same as default"
                  />
                ) : (
                  genericModelField({
                    id: "ai-provider-lyrics-model",
                    value: cfg.lyricsModel ?? "",
                    emptyPlaceholder: "Same as default",
                    onCommit: (lyricsModel) => saveCfg({ ...cfg, lyricsModel }),
                  })
                )}
                <WriterWarning modelId={cfg.lyricsModel || effectiveModel} />
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <FieldLabel htmlFor="ai-provider-tab-model">
                  Tab structure
                </FieldLabel>
                {isOpenRouter ? (
                  <OpenRouterModelPicker
                    id="ai-provider-tab-model"
                    value={cfg.tabAgentModel ?? ""}
                    onChange={(tabAgentModel) =>
                      saveCfg({ ...cfg, tabAgentModel })
                    }
                    placeholder="Same as default"
                  />
                ) : (
                  genericModelField({
                    id: "ai-provider-tab-model",
                    value: cfg.tabAgentModel ?? "",
                    emptyPlaceholder: "Same as default",
                    onCommit: (tabAgentModel) =>
                      saveCfg({ ...cfg, tabAgentModel }),
                  })
                )}
                <WriterWarning modelId={cfg.tabAgentModel || effectiveModel} />
              </div>

              {/* Suggestion ranking */}
              <div
                style={{
                  padding: 10,
                  border: "1px dashed var(--line-2)",
                  borderRadius: 6,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 700,
                      color: "var(--text-1)",
                    }}
                  >
                    Suggestion ranking
                  </span>
                  {!RANKING_ENABLED && <ComingSoonBadge />}
                </div>
                <label
                  htmlFor="ai-provider-ranking-enabled"
                  style={{
                    display: "flex",
                    alignItems: "flex-start",
                    gap: 8,
                    fontSize: 12,
                    color: "var(--text-1)",
                    cursor: RANKING_ENABLED ? "pointer" : "default",
                  }}
                >
                  <input
                    id="ai-provider-ranking-enabled"
                    type="checkbox"
                    aria-describedby={
                      RANKING_ENABLED ? undefined : RANKING_COMING_SOON_ID
                    }
                    disabled={!RANKING_ENABLED}
                    checked={
                      RANKING_ENABLED ? !!cfg.lyricsRankingEnabled : false
                    }
                    onChange={(e) =>
                      saveCfg({
                        ...cfg,
                        lyricsRankingEnabled: e.target.checked,
                      })
                    }
                    style={{
                      accentColor: "var(--accent)",
                      width: 13,
                      height: 13,
                      marginTop: 1,
                    }}
                  />
                  Rank lyric suggestions with a second model
                </label>
                <Hint>
                  Your lyrics model writes a few options, then the ranking model
                  picks the best one. Slower, sometimes better.
                </Hint>

                {RANKING_ENABLED && cfg.lyricsRankingEnabled && (
                  <>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <FieldLabel htmlFor="ai-provider-ranking-model">
                        Ranking model
                      </FieldLabel>
                      <OpenRouterModelPicker
                        id="ai-provider-ranking-model"
                        value={cfg.lyricsRankingModel ?? ""}
                        onChange={(lyricsRankingModel) =>
                          saveCfg({ ...cfg, lyricsRankingModel })
                        }
                        placeholder="Search models or type an id…"
                      />
                    </div>
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 6,
                      }}
                    >
                      <FieldLabel htmlFor="ai-provider-ranking-count">
                        Options per suggestion
                      </FieldLabel>
                      <input
                        id="ai-provider-ranking-count"
                        type="number"
                        min={MIN_LYRICS_CANDIDATE_COUNT}
                        max={MAX_LYRICS_CANDIDATE_COUNT}
                        className="notes-area ai-field"
                        value={
                          cfg.lyricsCandidateCount ??
                          DEFAULT_LYRICS_CANDIDATE_COUNT
                        }
                        onChange={(e) =>
                          saveCfg({
                            ...cfg,
                            lyricsCandidateCount: Math.min(
                              MAX_LYRICS_CANDIDATE_COUNT,
                              Math.max(
                                MIN_LYRICS_CANDIDATE_COUNT,
                                Number(e.target.value) ||
                                  MIN_LYRICS_CANDIDATE_COUNT,
                              ),
                            ),
                          })
                        }
                        style={{
                          width: 48,
                          fontSize: 11,
                          padding: "4px 6px",
                          height: "auto",
                        }}
                      />
                    </div>
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
