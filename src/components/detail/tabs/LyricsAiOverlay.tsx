import {
  useState,
  useEffect,
  useRef,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from "react";
import {
  AI_CONFIG_CHANGED_EVENT,
  getAIConfigFor,
  getAIConfigWithoutKey,
  setAIConfig,
} from "../../../db/queries/ai";
import {
  getLyricsAIConfig,
  setLyricsAIConfig,
  getStyleProfile,
  logStyleEvent,
  updateEventTag,
  countAcceptedEvents,
  getRecentAccepted,
  upsertStyleProfile,
} from "../../../db/queries/lyrics-ai";
import { generateStyleSummary, resolveFeatureConfig } from "../../../lib/ai";
import {
  buildLyricsSuggestionPrompt,
  buildLyricsPopupPrompt,
  buildNextWordOptionsPrompt,
  chorusMirrorLine,
  determineSuggestionMode,
  isHebrew,
  lyricsInlinePromptId,
  lyricsPopupPromptId,
  nextWordOptionsPromptId,
  normalizeNextWordOptions,
  PROMPT_VERSION,
  sanitizePopupSuggestions,
  verifyNextWordRhymes,
} from "../../../lib/lyrics-ai";
import { smartJoinCompletion } from "../../../lib/lyrics-join";
import {
  applyCopyGuard,
  sanitizePartialLyricsOutput,
  trimRepeatedTail,
} from "../../../lib/lyrics-sanitize";
import {
  LruCache,
  createDebouncer,
  shouldRunRequest,
  isBlankContext,
  requestStreamSuggestion,
  requestNextWordOptions,
  requestPopupSuggestions,
  withTimeoutSignal,
  timeoutMessage,
  type RunSignature,
  type NextWordOptionsResult,
  type PopupSuggestionsResult,
} from "../../../lib/lyrics-ai-request";
import {
  lyricsOverlayOnAIConfigChange,
  pickLocalProvider,
  switchToLocalAIConfig,
} from "../../../lib/lyrics-privacy";
import { traced } from "../../../lib/ai-trace";
import {
  getActiveTraceStore,
  recordAiOutcome,
} from "../../../lib/ai-trace/runtime";
import {
  SuggestionOutcomeTracker,
  suggestionId,
  beginPendingOutcome,
  applyTagAndRelease,
} from "../../../lib/ai-trace/outcomes";
import LyricsCloudConsentModal from "../../shared/LyricsCloudConsentModal";
import type {
  Project,
  AIConfig,
  AIProvider,
  LyricsAIConfig,
  LyricSuggestionMode,
  LyricRejectionTag,
} from "../../../types";

// Shared across overlay instances (e.g. switching lyrics tabs/projects) so
// retyping or undoing to a previously-seen prompt never re-hits the AI.
const streamCache = new LruCache<string, string>(50);
const nextWordCache = new LruCache<string, NextWordOptionsResult>(50);
const popupCache = new LruCache<string, PopupSuggestionsResult>(50);

export interface LyricsAiOverlayHandle {
  hasSuggestion: () => boolean;
  acceptSuggestion: () => void;
  dismissSuggestion: () => void;
}

interface PopupItem {
  mode: LyricSuggestionMode;
  text: string;
  // Shown instead of the mode name, e.g. "rhyme" for a rhyming next-word option.
  label?: string;
  // Position among the candidates this request displayed, and the span
  // that produced them (null when tracing was off at request time) —
  // together, suggestionId(spanId, candidateIndex) for ai_outcomes (T3,
  // #91).
  candidateIndex: number;
  spanId: string | null;
}

interface Props {
  draft: string;
  selectionStart: number;
  selectionEnd: number;
  scrollTop: number;
  project: Project;
  onInsert: (text: string, mode: LyricSuggestionMode) => void;
}

const DEFAULT_CFG: LyricsAIConfig = {
  enabled: false,
  mode: "inline",
  enabledModes: ["completion"],
  feedbackMode: "minimal",
};

const BACKDROP_STYLE: React.CSSProperties = {
  fontFamily: "var(--font-sans)",
  fontSize: "12.5px",
  lineHeight: "1.55",
  letterSpacing: "-0.005em",
  padding: "10px 12px",
  whiteSpace: "pre-wrap",
  wordWrap: "break-word",
  width: "100%",
  boxSizing: "border-box",
};

const REJECTION_TAGS: LyricRejectionTag[] = [
  "too_cheesy",
  "good_rhyme",
  "wrong_vibe",
  "other",
];

const LyricsAiOverlay = forwardRef<LyricsAiOverlayHandle, Props>(
  (
    { draft, selectionStart, selectionEnd, scrollTop, project, onInsert },
    ref,
  ) => {
    const [aiConfig, setAiConfig] = useState<AIConfig | null>(null);
    const [consentProvider, setConsentProvider] = useState<AIProvider | null>(
      null,
    );
    const [consentBaseUrl, setConsentBaseUrl] = useState("");
    const [consentBusy, setConsentBusy] = useState(false);
    const [cfg, setCfg] = useState<LyricsAIConfig>(DEFAULT_CFG);
    const cfgRef = useRef(cfg);
    cfgRef.current = cfg;
    const [globalProfile, setGlobalProfile] = useState<string | null>(null);
    const [projectProfile, setProjectProfile] = useState<string | null>(null);

    const [ghostText, setGhostText] = useState("");
    const [currentSuggestion, setCurrentSuggestion] = useState<string | null>(
      null,
    );
    const [currentMode, setCurrentMode] = useState<LyricSuggestionMode | null>(
      null,
    );
    const [status, setStatus] = useState<
      "idle" | "loading" | "streaming" | "ready" | "error"
    >("idle");
    const [errorMsg, setErrorMsg] = useState<string | null>(null);
    const [popupItems, setPopupItems] = useState<PopupItem[]>([]);

    const [tagChipVisible, setTagChipVisible] = useState(false);
    const [pendingTagEventId, setPendingTagEventId] = useState<string | null>(
      null,
    );
    // The ai_outcomes suggestion_id a chosen tag should update (T3, #91) —
    // tracks pendingTagEventId's lyric_style_events row 1:1, but is a
    // separate id (`${spanId}:${candidateIndex}`), not the style event's.
    const [pendingOutcomeId, setPendingOutcomeId] = useState<string | null>(
      null,
    );
    // Ref is the source of truth for "which rejected suggestion the
    // current tag chip belongs to" — the state value is only for the
    // click handler render. A second reject within 3s must release the
    // previous entry, and the callback would otherwise see a stale
    // pendingOutcomeId.
    const pendingOutcomeIdRef = useRef<string | null>(null);

    const debouncer = useRef(createDebouncer(800)).current;
    const abortControllerRef = useRef<AbortController | null>(null);
    const lastSignatureRef = useRef<RunSignature | null>(null);
    const tagTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
      undefined,
    );
    // Pure accept/reject/dismiss/supersede/expire state machine (T3, #91) —
    // keyed by suggestion_id, shared across this overlay instance's whole
    // lifetime so a later batch can supersede an earlier undecided one.
    const outcomeTracker = useRef(new SuggestionOutcomeTracker()).current;
    // The span (if any) behind whatever is currently in currentSuggestion —
    // candidateIndex is always 0 there (the single ghost-text/Tab-accept
    // slot; popup items carry their own spanId/candidateIndex directly).
    const currentSuggestionSpanIdRef = useRef<string | null>(null);

    // Resolves whatever is still open (shown, undecided) in the tracker as
    // "superseded" — called right before a new batch of candidates
    // replaces an old one that was never accepted/rejected/dismissed (T3,
    // #91).
    const supersedeOpenSuggestions = useCallback(() => {
      for (const record of outcomeTracker.supersedeOpen())
        void recordAiOutcome(record);
    }, [outcomeTracker]);

    // Unmount or a project switch that discards this overlay instance
    // (T3, #91): whatever suggestion is still open never got a decision —
    // record it as expired rather than leaving it open forever.
    useEffect(() => {
      return () => {
        for (const record of outcomeTracker.expireOpen())
          void recordAiOutcome(record);
      };
    }, [project.id, outcomeTracker]);

    // The AI config includes the API key, which is read from the OS keychain
    // (and may prompt for the password), so only load it once consent (if
    // needed) is in place.
    const loadAiConfig = useCallback(() => {
      getAIConfigFor("lyrics").then(setAiConfig);
    }, []);

    // The single gate before any cloud request: never read the keychain or
    // call the AI provider while opted out, disabled, or lacking consent.
    const checkAndMaybeLoad = useCallback(
      (lyricsCfg: LyricsAIConfig, cfgNoKey?: AIConfig | null) => {
        const apply = (resolved: AIConfig | null) => {
          const change = lyricsOverlayOnAIConfigChange(
            project.aiOptOut,
            lyricsCfg,
            resolved,
          );
          if (change.action === "reconsent") {
            setConsentProvider(change.provider);
            setConsentBaseUrl(resolved?.baseUrl ?? "");
            setAiConfig(null);
            return;
          }
          setConsentProvider(null);
          if (change.action === "drop") {
            setAiConfig(null);
          } else if (change.action === "use_local") {
            // Local providers need no API key — skip the keychain entirely.
            setAiConfig(resolveFeatureConfig(resolved!, "lyrics"));
          } else {
            loadAiConfig();
          }
        };
        if (cfgNoKey !== undefined) {
          apply(cfgNoKey);
          return;
        }
        getAIConfigWithoutKey().then(apply);
      },
      [project.aiOptOut, loadAiConfig],
    );

    useEffect(() => {
      getLyricsAIConfig().then((lyricsAI) => {
        setCfg(lyricsAI);
        checkAndMaybeLoad(lyricsAI);
      });

      const onCfgChange = (e: Event) => {
        const next = (e as CustomEvent<LyricsAIConfig>).detail;
        setCfg(next);
        checkAndMaybeLoad(next);
      };
      // Provider/key changes come through setAIConfig, not the lyrics
      // config event. Re-run the gate so a Settings provider switch
      // drops a stale loaded key the same way the Tab Agent does.
      const onAiCfgChange = (e: Event) => {
        const nextAi = (e as CustomEvent<AIConfig>).detail;
        checkAndMaybeLoad(cfgRef.current, nextAi ?? null);
      };
      window.addEventListener("lyrics-ai-config-changed", onCfgChange);
      window.addEventListener(AI_CONFIG_CHANGED_EVENT, onAiCfgChange);

      return () => {
        clearTimeout(tagTimerRef.current);
        window.removeEventListener("lyrics-ai-config-changed", onCfgChange);
        window.removeEventListener(AI_CONFIG_CHANGED_EVENT, onAiCfgChange);
      };
    }, [checkAndMaybeLoad]);

    const handleConsentUseCloud = useCallback(async () => {
      if (!consentProvider || consentBusy) return;
      setConsentBusy(true);
      try {
        const next: LyricsAIConfig = {
          ...cfg,
          cloudConsentAt: Date.now(),
          cloudConsentProvider: consentProvider,
        };
        await setLyricsAIConfig(next);
        setCfg(next);
        window.dispatchEvent(
          new CustomEvent("lyrics-ai-config-changed", { detail: next }),
        );
      } finally {
        setConsentBusy(false);
      }
    }, [cfg, consentProvider, consentBusy]);

    const handleConsentSwitchToLocal = useCallback(async () => {
      if (consentBusy) return;
      setConsentBusy(true);
      try {
        const current = (await getAIConfigWithoutKey()) ?? {
          provider: "ollama" as AIProvider,
          apiKey: "",
          baseUrl: "",
          model: "",
        };
        const nextAiCfg = switchToLocalAIConfig(current);
        await setAIConfig(nextAiCfg);
        setConsentProvider(null);
        setAiConfig(nextAiCfg);
        window.dispatchEvent(
          new CustomEvent("lyrics-ai-config-changed", { detail: cfg }),
        );
      } finally {
        setConsentBusy(false);
      }
    }, [cfg, consentBusy]);

    useEffect(() => {
      Promise.all([
        getStyleProfile("global"),
        getStyleProfile(project.id),
      ]).then(([g, p]) => {
        setGlobalProfile(g);
        setProjectProfile(p);
      });
    }, [project.id]);

    // "Clear this song's memory" (Lyrics tab) clears the DB row directly —
    // refresh the in-memory profile this overlay is holding so it stops
    // being used in prompts without waiting for a project switch.
    useEffect(() => {
      const onMemoryCleared = (e: Event) => {
        const { projectId } = (e as CustomEvent<{ projectId: string }>).detail;
        if (projectId === project.id) setProjectProfile(null);
      };
      window.addEventListener("lyrics-style-memory-cleared", onMemoryCleared);
      return () =>
        window.removeEventListener(
          "lyrics-style-memory-cleared",
          onMemoryCleared,
        );
    }, [project.id]);

    useEffect(() => {
      if (!cfg.enabled || !aiConfig || project.aiOptOut) {
        supersedeOpenSuggestions();
        setGhostText("");
        setCurrentSuggestion(null);
        currentSuggestionSpanIdRef.current = null;
        setPopupItems([]);
        setStatus("idle");
        return;
      }

      debouncer.schedule(() => {
        void runRequest();
      });

      async function runRequest() {
        if (!aiConfig) return;
        const mode = determineSuggestionMode(
          draft,
          selectionStart,
          selectionEnd,
          cfg.enabledModes,
        );
        if (!mode) return;

        const textBeforeCursor = draft.slice(0, selectionStart);
        const lineStart = textBeforeCursor.lastIndexOf("\n") + 1;
        const lineEnd = draft.indexOf("\n", selectionStart);
        const currentLine = draft.slice(
          lineStart,
          lineEnd === -1 ? undefined : lineEnd,
        );
        const lineTextBeforeCursor = draft.slice(lineStart, selectionStart);

        if (isBlankContext(draft)) {
          supersedeOpenSuggestions();
          setGhostText("");
          setCurrentSuggestion(null);
          currentSuggestionSpanIdRef.current = null;
          setPopupItems([]);
          setStatus("idle");
          return;
        }

        const signature: RunSignature = { mode, currentLine, draft };
        if (!shouldRunRequest(lastSignatureRef.current, signature)) {
          // Nothing meaningful changed since the last completed request
          // (e.g. the cursor just moved) — leave whatever is showing as-is.
          return;
        }

        const controller = new AbortController();
        abortControllerRef.current = controller;
        const { signal } = controller;
        const isCurrent = () => abortControllerRef.current === controller;

        // Set inside whichever branch's traced() callback runs below — null
        // whenever tracing is off (no store), so later outcome tracking is
        // skipped gracefully (T3, #91) rather than tracking an id nothing
        // will ever persist.
        let spanId: string | null = null;

        setCurrentMode(mode);

        const recentAccepted = await getRecentAccepted(project.id, 5);
        if (!isCurrent()) return;

        const baseInput = {
          lyrics: draft,
          currentLine,
          textBeforeCursor: lineTextBeforeCursor,
          selectionStart,
          selectionEnd,
          title: project.title,
          bpm: project.bpm,
          key: project.key,
          timeSignature: project.timeSignature,
          globalProfile,
          projectProfile,
          recentAccepted,
          songContext: project.lyricsContext,
        };

        if (mode === "next_word" && cfg.mode === "inline") {
          // In popup display mode the popup prompt already lists several
          // next_word options alongside the other modes.
          // Several candidates (one rhyming), shown in the suggestion list.
          // Resolve whatever is still on screen before we clear it, so a
          // later abort/empty/error does not leave the old suggestion to
          // expire at unmount hours later (Engineer review of #140).
          supersedeOpenSuggestions();
          setGhostText("");
          setCurrentSuggestion(null);
          currentSuggestionSpanIdRef.current = null;
          setPopupItems([]);
          setStatus("loading");
          try {
            const { system, prompt } = buildNextWordOptionsPrompt(baseInput);
            const hebrew = isHebrew(draft || currentLine);
            const { store, salt } = await getActiveTraceStore();
            const result = await traced(
              {
                feature: "lyrics",
                operation: "next_word",
                mode: "next_word",
                trigger: "debounce",
                projectRef: project.id,
                promptId: nextWordOptionsPromptId(hebrew),
                promptVersion: PROMPT_VERSION,
                store,
                salt,
              },
              (ctx) => {
                spanId = store ? ctx.spanId : null;
                ctx.span.lang = hebrew ? "he" : "en";
                return requestNextWordOptions({
                  aiConfig,
                  system,
                  prompt,
                  signal,
                  cache: nextWordCache,
                  trace: ctx,
                });
              },
            );
            if (!isCurrent()) return;
            if (result.status === "aborted") {
              setStatus("idle");
              return;
            }
            if (result.status === "timeout") {
              setErrorMsg(timeoutMessage(aiConfig.provider));
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
              return;
            }
            const options = verifyNextWordRhymes(
              normalizeNextWordOptions(
                result.value.options,
                lineTextBeforeCursor,
              ),
              baseInput,
            );
            if (options.length === 0) {
              supersedeOpenSuggestions();
              setStatus("idle");
              return;
            }
            supersedeOpenSuggestions();
            if (spanId) {
              const shownSpanId = spanId;
              options.forEach((_, i) => outcomeTracker.show(shownSpanId, i));
            }
            setPopupItems(
              options.map((o, i) => ({
                mode: "next_word",
                text: o.text,
                label: o.kind === "rhyme" ? "rhyme" : undefined,
                candidateIndex: i,
                spanId,
              })),
            );
            // Tab accepts the first (most natural) option.
            setCurrentSuggestion(options[0].text);
            currentSuggestionSpanIdRef.current = spanId;
            setStatus("ready");
            lastSignatureRef.current = signature;
          } catch (err) {
            if (isCurrent()) {
              setErrorMsg(
                err instanceof Error ? err.message : "AI request failed",
              );
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
            }
          }
        } else if (cfg.mode === "popup") {
          setStatus("loading");
          try {
            const { system, prompt } = buildLyricsPopupPrompt({
              ...baseInput,
              enabledModes: cfg.enabledModes,
            });
            const hebrew = isHebrew(draft || currentLine);
            const { store, salt } = await getActiveTraceStore();
            const result = await traced(
              {
                feature: "lyrics",
                operation: "popup",
                trigger: "debounce",
                projectRef: project.id,
                promptId: lyricsPopupPromptId(hebrew),
                promptVersion: PROMPT_VERSION,
                store,
                salt,
              },
              (ctx) => {
                spanId = store ? ctx.spanId : null;
                ctx.span.lang = hebrew ? "he" : "en";
                return requestPopupSuggestions({
                  aiConfig,
                  system,
                  prompt,
                  signal,
                  cache: popupCache,
                  trace: ctx,
                });
              },
            );
            if (!isCurrent()) return;
            if (result.status === "aborted") {
              setStatus("idle");
              return;
            }
            if (result.status === "timeout") {
              setErrorMsg(timeoutMessage(aiConfig.provider));
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
              return;
            }
            const sanitized = sanitizePopupSuggestions(
              result.value.suggestions,
              lineTextBeforeCursor,
              draft,
            );
            supersedeOpenSuggestions();
            if (spanId) {
              const shownSpanId = spanId;
              sanitized.forEach((_, i) => outcomeTracker.show(shownSpanId, i));
            }
            setPopupItems(
              sanitized.map((item, i) => ({
                ...item,
                candidateIndex: i,
                spanId,
              })),
            );
            setStatus("ready");
            lastSignatureRef.current = signature;
          } catch (err) {
            if (isCurrent()) {
              setErrorMsg(
                err instanceof Error ? err.message : "AI request failed",
              );
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
            }
          }
        } else if (mode !== "next_word") {
          supersedeOpenSuggestions();
          setGhostText("");
          setCurrentSuggestion(null);
          currentSuggestionSpanIdRef.current = null;
          setStatus("loading");
          try {
            const { system, prompt } = buildLyricsSuggestionPrompt({
              ...baseInput,
              mode,
            });
            const hebrew = isHebrew(draft || currentLine);
            const { store, salt } = await getActiveTraceStore();
            const result = await traced(
              {
                feature: "lyrics",
                operation: "stream_suggestion",
                mode,
                trigger: "debounce",
                projectRef: project.id,
                promptId: lyricsInlinePromptId(mode, hebrew),
                promptVersion: PROMPT_VERSION,
                store,
                salt,
              },
              (ctx) => {
                spanId = store ? ctx.spanId : null;
                ctx.span.lang = hebrew ? "he" : "en";
                return requestStreamSuggestion({
                  aiConfig,
                  cacheMode: mode,
                  system,
                  prompt,
                  signal,
                  cache: streamCache,
                  trace: ctx,
                  onToken: (accumulated) => {
                    if (!isCurrent()) return;
                    // A light, streaming-safe sanitize so the ghost text never
                    // flashes a label/quote/fence and then jumps once the full
                    // reply lands — the final value below is still the real
                    // sanitizeLyricsOutput() result, this only smooths the
                    // preview (#79).
                    setGhostText(sanitizePartialLyricsOutput(accumulated));
                    setStatus("streaming");
                  },
                });
              },
            );
            if (!isCurrent()) return;
            if (result.status === "aborted") {
              setGhostText("");
              setStatus("idle");
              return;
            }
            if (result.status === "timeout") {
              setGhostText("");
              setErrorMsg(timeoutMessage(aiConfig.provider));
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
              return;
            }
            // Shared with the eval runner (scripts/lyrics-eval/runner.ts) so
            // what's shown/inserted here is what gets scored there.
            // applyCopyGuard also catches a verbatim repeat of an existing
            // lyric line (R6 review §7.1) — the model's own no-repeat rule
            // can lose to a stronger instruction (e.g. a repeated-chorus
            // note), and the guard is the safety net for that. `allow`
            // exempts the one line the prompt explicitly told it to mirror
            // (sectionContextLine's chorus-mirror wording, lyrics-ai.ts).
            let suggestion = result.value
              ? applyCopyGuard(result.value, mode, {
                  lyrics: draft,
                  linePrefix: lineTextBeforeCursor,
                  allow: chorusMirrorLine(
                    draft,
                    selectionStart,
                    mode === "next_line",
                  ),
                })
              : "";
            if (suggestion && mode === "completion") {
              // #79: don't let a completion duplicate text the writer
              // already has after the cursor on this line.
              const afterCursor = currentLine.slice(
                lineTextBeforeCursor.length,
              );
              suggestion = trimRepeatedTail(suggestion, afterCursor);
            }
            if (suggestion) {
              supersedeOpenSuggestions();
              if (spanId) outcomeTracker.show(spanId, 0);
              setGhostText(suggestion);
              setCurrentSuggestion(suggestion);
              currentSuggestionSpanIdRef.current = spanId;
              setStatus("ready");
              lastSignatureRef.current = signature;
            } else {
              // A reply that sanitizes down to nothing (e.g. just a stray
              // quote/fence) isn't a real suggestion — go idle rather than
              // "ready" with nothing to show, and don't record the
              // signature so a retry on the same input can still run.
              supersedeOpenSuggestions();
              setGhostText("");
              setCurrentSuggestion(null);
              currentSuggestionSpanIdRef.current = null;
              setStatus("idle");
            }
          } catch (err) {
            if (isCurrent()) {
              setGhostText("");
              setErrorMsg(
                err instanceof Error ? err.message : "AI request failed",
              );
              setStatus("error");
              setTimeout(() => {
                setStatus("idle");
                setErrorMsg(null);
              }, 6000);
            }
          }
        }
      }

      return () => {
        debouncer.cancel();
        abortControllerRef.current?.abort();
      };
    }, [
      draft,
      selectionStart,
      selectionEnd,
      cfg,
      aiConfig,
      project.id,
      project.title,
      project.bpm,
      project.key,
      project.timeSignature,
      project.lyricsContext,
      project.aiOptOut,
      globalProfile,
      projectProfile,
      debouncer,
      outcomeTracker,
      supersedeOpenSuggestions,
    ]);

    const triggerProfileRegenIfNeeded = useCallback(
      async (scopeId: string | null) => {
        if (!aiConfig) return;
        const count = await countAcceptedEvents(scopeId);
        if (count > 0 && count % 5 === 0) {
          const { signal, dispose } = withTimeoutSignal(undefined, 8000);
          try {
            const recent = await getRecentAccepted(scopeId, 20);
            const { store, salt } = await getActiveTraceStore();
            const summary = await traced(
              {
                feature: "lyrics",
                operation: "style_summary",
                trigger: "accept_threshold",
                projectRef: scopeId ?? undefined,
                store,
                salt,
              },
              (ctx) =>
                generateStyleSummary(aiConfig, recent, signal, { trace: ctx }),
            );
            const profileId = scopeId ?? "global";
            await upsertStyleProfile(profileId, summary);
            if (scopeId === null) setGlobalProfile(summary);
            else setProjectProfile(summary);
          } catch {
            // A failed regen must not surface as an unhandled rejection from
            // handleAccept — the trace above already recorded the error.
          } finally {
            dispose();
          }
        }
      },
      [aiConfig],
    );

    const handleAccept = useCallback(
      async (
        text: string,
        mode: LyricSuggestionMode,
        spanId: string | null,
        candidateIndex: number,
      ) => {
        // Completion suggestions are raw model text and may need a space
        // added (or not) where they meet what the writer already typed —
        // see src/lib/lyrics-join.ts. next_word suggestions are already
        // normalized via normalizeNextWord before they ever reach here.
        const toInsert =
          mode === "completion"
            ? smartJoinCompletion(draft.slice(0, selectionStart), text)
            : text;
        onInsert(toInsert, mode);
        setGhostText("");
        setCurrentSuggestion(null);
        currentSuggestionSpanIdRef.current = null;
        setStatus("idle");
        setPopupItems([]);

        if (spanId) {
          const { accepted, superseded } =
            outcomeTracker.acceptAndSupersedeSiblings(
              suggestionId(spanId, candidateIndex),
            );
          if (accepted) void recordAiOutcome(accepted);
          for (const record of superseded) void recordAiOutcome(record);
        }

        await Promise.all([
          logStyleEvent({
            projectId: null,
            suggestionText: text,
            mode,
            accepted: true,
            tag: null,
            spanId,
          }),
          logStyleEvent({
            projectId: project.id,
            suggestionText: text,
            mode,
            accepted: true,
            tag: null,
            spanId,
          }),
        ]);

        await triggerProfileRegenIfNeeded(null);
        await triggerProfileRegenIfNeeded(project.id);
      },
      [
        draft,
        selectionStart,
        onInsert,
        project.id,
        outcomeTracker,
        triggerProfileRegenIfNeeded,
      ],
    );

    const handleReject = useCallback(
      async (
        text: string,
        mode: LyricSuggestionMode,
        spanId: string | null,
        candidateIndex: number,
      ) => {
        setGhostText("");
        setCurrentSuggestion(null);
        currentSuggestionSpanIdRef.current = null;
        setStatus("idle");
        setPopupItems([]);

        // Written unconditionally, in both feedback modes — metadata only,
        // no suggestion text (T3, #91). Only the "tagged" mode can later
        // upgrade this same row to "rejected" with a reason via the tag
        // chip below; "minimal" mode has no such gesture, so it stays
        // "dismissed".
        let outcomeId: string | null = null;
        if (spanId) {
          outcomeId = suggestionId(spanId, candidateIndex);
          const kind = cfg.feedbackMode === "tagged" ? "rejected" : "dismissed";
          const { decided, superseded } =
            outcomeTracker.decideAndSupersedeSiblings(outcomeId, kind);
          if (decided) void recordAiOutcome(decided);
          for (const record of superseded) void recordAiOutcome(record);
        }

        if (cfg.feedbackMode === "tagged") {
          const [eventId] = await Promise.all([
            logStyleEvent({
              projectId: project.id,
              suggestionText: text,
              mode,
              accepted: false,
              tag: null,
              spanId,
            }),
            logStyleEvent({
              projectId: null,
              suggestionText: text,
              mode,
              accepted: false,
              tag: null,
              spanId,
            }),
          ]);
          setPendingTagEventId(eventId);
          pendingOutcomeIdRef.current = beginPendingOutcome(
            outcomeTracker,
            pendingOutcomeIdRef.current,
            outcomeId,
          );
          setPendingOutcomeId(pendingOutcomeIdRef.current);
          setTagChipVisible(true);
          clearTimeout(tagTimerRef.current);
          tagTimerRef.current = setTimeout(() => {
            setTagChipVisible(false);
            setPendingTagEventId(null);
            if (outcomeId) outcomeTracker.release(outcomeId);
            if (pendingOutcomeIdRef.current === outcomeId) {
              pendingOutcomeIdRef.current = null;
            }
            setPendingOutcomeId(null);
          }, 3000);
        }
      },
      [cfg.feedbackMode, project.id, outcomeTracker],
    );

    useImperativeHandle(
      ref,
      () => ({
        hasSuggestion: () =>
          (cfg.mode === "inline" || currentMode === "next_word") &&
          !!currentSuggestion,
        acceptSuggestion: () => {
          if (currentSuggestion && currentMode)
            handleAccept(
              currentSuggestion,
              currentMode,
              currentSuggestionSpanIdRef.current,
              0,
            );
        },
        dismissSuggestion: () => {
          if (currentSuggestion && currentMode) {
            handleReject(
              currentSuggestion,
              currentMode,
              currentSuggestionSpanIdRef.current,
              0,
            );
          } else {
            setGhostText("");
            setCurrentSuggestion(null);
            setStatus("idle");
          }
        },
      }),
      [cfg.mode, currentSuggestion, currentMode, handleAccept, handleReject],
    );

    if (!cfg.enabled) return null;

    if (project.aiOptOut) {
      return (
        <div
          style={{
            position: "absolute",
            right: 10,
            top: 8,
            fontSize: 11,
            color: "var(--text-3)",
            pointerEvents: "none",
            zIndex: 5,
          }}
        >
          AI off for this song
        </div>
      );
    }

    if (consentProvider) {
      return (
        <LyricsCloudConsentModal
          provider={consentProvider}
          localProvider={pickLocalProvider(consentProvider)}
          localBaseUrl={consentBaseUrl}
          busy={consentBusy}
          onUseCloud={handleConsentUseCloud}
          onSwitchToLocal={handleConsentSwitchToLocal}
          onDismiss={() => setConsentProvider(null)}
        />
      );
    }

    if (!aiConfig) {
      return (
        <div
          style={{
            position: "absolute",
            right: 10,
            top: 8,
            fontSize: 11,
            color: "var(--text-3)",
            pointerEvents: "none",
            zIndex: 5,
          }}
        >
          AI suggestions on — configure a provider in Settings
        </div>
      );
    }

    // Mirrors handleAccept's completion-mode join exactly, so what's shown
    // here as ghost text is always what Tab/accept would actually insert.
    const displayGhostText =
      currentMode === "completion"
        ? smartJoinCompletion(draft.slice(0, selectionStart), ghostText)
        : ghostText;

    return (
      <>
        {cfg.mode === "inline" && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              overflow: "hidden",
              pointerEvents: "none",
              zIndex: 0,
            }}
          >
            <div
              style={{
                ...BACKDROP_STYLE,
                transform: `translateY(-${scrollTop}px)`,
                color: "transparent",
              }}
            >
              {draft}
              {status === "loading" && !ghostText && (
                <span style={{ color: "var(--accent)", opacity: 0.4 }}>…</span>
              )}
              {ghostText && (
                <span style={{ color: "var(--accent)", opacity: 0.4 }}>
                  {displayGhostText}
                </span>
              )}
            </div>
          </div>
        )}

        {(cfg.mode === "popup" || currentMode === "next_word") &&
          (status === "loading" || status === "ready") && (
            <div
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                top: "100%",
                marginTop: 4,
                zIndex: 20,
                background: "var(--bg-2)",
                border: "1px solid var(--line-2)",
                borderRadius: 8,
                boxShadow: "0 8px 24px rgba(0,0,0,0.4)",
                overflow: "hidden",
              }}
            >
              {status === "loading" && (
                <div
                  style={{
                    padding: "10px 12px",
                    fontSize: 12,
                    color: "var(--text-3)",
                  }}
                >
                  Thinking…
                </div>
              )}
              {status === "ready" &&
                popupItems.map((item, i) => (
                  <button
                    key={i}
                    onClick={() =>
                      handleAccept(
                        item.text,
                        item.mode,
                        item.spanId,
                        item.candidateIndex,
                      )
                    }
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 10,
                      padding: "9px 12px",
                      textAlign: "left",
                      borderBottom:
                        i < popupItems.length - 1
                          ? "1px solid var(--line)"
                          : "none",
                      background: "transparent",
                    }}
                  >
                    <span
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        letterSpacing: "0.06em",
                        textTransform: "uppercase",
                        color: "var(--accent)",
                        flexShrink: 0,
                        paddingTop: 2,
                      }}
                    >
                      {item.label ?? item.mode.replace("_", " ")}
                    </span>
                    <span
                      style={{
                        fontSize: 12.5,
                        color: "var(--text-0)",
                        lineHeight: 1.5,
                      }}
                    >
                      {item.text}
                    </span>
                  </button>
                ))}
            </div>
          )}

        {status === "error" && (
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              top: 0,
              padding: "5px 10px",
              fontSize: 11,
              color: "#ff7a7a",
              background: "rgba(255,60,60,0.08)",
              borderBottom: "1px solid rgba(255,60,60,0.2)",
              pointerEvents: "none",
              zIndex: 5,
            }}
          >
            ⚠ AI error: {errorMsg ?? "request failed"} — check Settings → AI
            Assistant
          </div>
        )}

        {tagChipVisible && (
          <div
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: -34,
              display: "flex",
              gap: 5,
              padding: "5px 12px",
              background: "var(--bg-1)",
              borderTop: "1px solid var(--line)",
              zIndex: 20,
            }}
          >
            {REJECTION_TAGS.map((tag) => (
              <button
                key={tag}
                onClick={async () => {
                  if (pendingTagEventId)
                    await updateEventTag(pendingTagEventId, tag);
                  if (pendingOutcomeId) {
                    const record = applyTagAndRelease(
                      outcomeTracker,
                      pendingOutcomeId,
                      tag,
                    );
                    if (record) void recordAiOutcome(record);
                  }
                  pendingOutcomeIdRef.current = null;
                  setTagChipVisible(false);
                  setPendingTagEventId(null);
                  setPendingOutcomeId(null);
                }}
                style={{
                  fontSize: 10.5,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: "var(--bg-2)",
                  border: "1px solid var(--line-2)",
                  color: "var(--text-2)",
                }}
              >
                {tag.replace("_", " ")}
              </button>
            ))}
          </div>
        )}
      </>
    );
  },
);

LyricsAiOverlay.displayName = "LyricsAiOverlay";
export default LyricsAiOverlay;
