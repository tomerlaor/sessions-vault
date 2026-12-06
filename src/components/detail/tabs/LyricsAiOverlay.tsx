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
  applyRankedCandidates,
  buildLyricsCandidatesPrompt,
  buildLyricsSuggestionPrompt,
  buildLyricsPopupPrompt,
  buildNextWordOptionsPrompt,
  candidateAnnouncement,
  candidateIndicatorLabel,
  chorusMirrorLine,
  currentCandidateHint,
  cycleCandidateSet,
  cycleShortcutLabel,
  computeCandidateTarget,
  detectHebrewContext,
  determineSuggestionMode,
  EMPTY_CANDIDATE_SET,
  isHebrew,
  type CandidateSetState,
  lyricsInlinePromptId,
  lyricsPopupPromptId,
  nextWordOptionsPromptId,
  normalizeNextWordOptions,
  PROMPT_VERSION,
  rankLineCandidates,
  sanitizePopupSuggestions,
  singleCandidateSet,
  usesLineCandidates,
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
  requestLyricsLineCandidates,
  withTimeoutSignal,
  timeoutMessage,
  type RunSignature,
  type NextWordOptionsResult,
  type PopupSuggestionsResult,
  type LyricsLineCandidatesCacheResult,
} from "../../../lib/lyrics-ai-request";
import {
  lyricsOverlayOnAIConfigChange,
  pickLocalProvider,
  switchToLocalAIConfig,
} from "../../../lib/lyrics-privacy";
import { traced } from "../../../lib/ai-trace";
import { getActiveTraceStore } from "../../../lib/ai-trace/runtime";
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
const lineCandidatesCache = new LruCache<
  string,
  LyricsLineCandidatesCacheResult
>(50);

export interface LyricsAiOverlayHandle {
  hasSuggestion: () => boolean;
  acceptSuggestion: () => void;
  dismissSuggestion: () => void;
  // R5: Alt+]/Alt+[ — cycle through the current line-level mode's
  // candidates (completion/next_line/alternative, inline mode only).
  // Returns whether a cycle actually happened — false for 0/1 candidates
  // and for next_word, so callers (LyricsTab's onKeyDown) know not to
  // preventDefault/swallow the key when there's nothing to cycle.
  cycleNextCandidate: () => boolean;
  cyclePrevCandidate: () => boolean;
}

interface PopupItem {
  mode: LyricSuggestionMode;
  text: string;
  // Shown instead of the mode name, e.g. "rhyme" for a rhyming next-word option.
  label?: string;
}

interface Props {
  draft: string;
  selectionStart: number;
  selectionEnd: number;
  scrollTop: number;
  project: Project;
  onInsert: (text: string, mode: LyricSuggestionMode) => void;
}

// Mirrors useProjectShortcuts.ts's Mac detection exactly, so the cycle
// shortcut's visible/spoken label agrees with the shortcut's real behavior.
const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform ?? "");

const DEFAULT_CFG: LyricsAIConfig = {
  enabled: false,
  mode: "inline",
  enabledModes: ["completion"],
  feedbackMode: "minimal",
};

// Visually hidden but still reachable by screen readers — used for the
// candidate badge's full spoken sentence so the decorative visible bits
// (the "1/3", the shortcut label) don't also get announced and double-speak.
const VISUALLY_HIDDEN_STYLE: React.CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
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
    // R5: completion/next_line/alternative's validated/ranked candidates
    // (best first). `currentSuggestion`/`ghostText` always mirror
    // `candidateSet.candidates[candidateSet.index]` for these modes — kept
    // as separate state (rather than derived at render time) so
    // handleAccept/Tab can read a single `currentSuggestion` the same way
    // it already does for next_word. Empty/length-1 means "nothing to
    // cycle" — the "1/3" indicator and Alt+]/Alt+[ are no-ops in that case.
    // The set's transitions (apply/cycle/clear) are a pure reducer in
    // lyrics-ai.ts, unit-tested there — this repo has no React testing
    // harness to exercise them as real setState calls.
    const [candidateSet, setCandidateSet] =
      useState<CandidateSetState>(EMPTY_CANDIDATE_SET);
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

    const debouncer = useRef(createDebouncer(800)).current;
    const abortControllerRef = useRef<AbortController | null>(null);
    const lastSignatureRef = useRef<RunSignature | null>(null);
    const tagTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
      undefined,
    );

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
        setGhostText("");
        setCurrentSuggestion(null);
        setCandidateSet(EMPTY_CANDIDATE_SET);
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
          setGhostText("");
          setCurrentSuggestion(null);
          setCandidateSet(EMPTY_CANDIDATE_SET);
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
          setGhostText("");
          setCurrentSuggestion(null);
          setCandidateSet(EMPTY_CANDIDATE_SET);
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
              setStatus("idle");
              return;
            }
            setPopupItems(
              options.map((o) => ({
                mode: "next_word",
                text: o.text,
                label: o.kind === "rhyme" ? "rhyme" : undefined,
              })),
            );
            // Tab accepts the first (most natural) option.
            setCurrentSuggestion(options[0].text);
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
                ctx.span.lang = hebrew ? "he" : "en";
                return requestPopupSuggestions({
                  aiConfig,
                  system,
                  prompt,
                  enabledModes: cfg.enabledModes,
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
            setPopupItems(
              sanitizePopupSuggestions(
                result.value.suggestions,
                lineTextBeforeCursor,
                draft,
              ),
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
        } else if (mode === "completion") {
          // M4 (R5 review, owner decision): completion keeps the ORIGINAL
          // streaming path — see /workspace/evals-1202-r5/review-pr141.md
          // §3 Q1. The structured multi-candidate call made completion
          // ~2.5x slower (TTFT) for no measurable pass-rate gain, so only
          // next_line/alternative (below) use it. No "1/3" indicator, no
          // fit hint, no structured call — candidateSet is always a
          // single-entry set here. rankLineCandidates' completion handling
          // (prefix echo, afterCursor trim, joined-line scoring) stays for
          // a future lazy-alternates follow-up; it's unused by this path.
          const hebrew = detectHebrewContext(baseInput);
          const { store, salt } = await getActiveTraceStore();
          const allow = chorusMirrorLine(draft, selectionStart, false);

          setGhostText("");
          setCurrentSuggestion(null);
          setCandidateSet(EMPTY_CANDIDATE_SET);
          setStatus("loading");
          const { system, prompt } = buildLyricsSuggestionPrompt({
            ...baseInput,
            mode: "completion",
          });
          try {
            const result = await traced(
              {
                feature: "lyrics",
                operation: "stream_suggestion",
                mode: "completion",
                trigger: "debounce",
                projectRef: project.id,
                promptId: lyricsInlinePromptId("completion", hebrew),
                promptVersion: PROMPT_VERSION,
                store,
                salt,
              },
              (ctx) => {
                ctx.span.lang = hebrew ? "he" : "en";
                return requestStreamSuggestion({
                  aiConfig,
                  cacheMode: "completion",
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
            let suggestion = result.value
              ? applyCopyGuard(result.value, "completion", {
                  lyrics: draft,
                  linePrefix: lineTextBeforeCursor,
                  allow,
                })
              : "";
            if (suggestion) {
              // #79: don't let a completion duplicate text the writer
              // already has after the cursor on this line.
              const afterCursor = currentLine.slice(
                lineTextBeforeCursor.length,
              );
              suggestion = trimRepeatedTail(suggestion, afterCursor);
            }
            if (suggestion) {
              setCandidateSet(singleCandidateSet(suggestion));
              setGhostText(suggestion);
              setCurrentSuggestion(suggestion);
              setStatus("ready");
              lastSignatureRef.current = signature;
            } else {
              // A reply that sanitizes down to nothing (e.g. just a stray
              // quote/fence) isn't a real suggestion — go idle rather than
              // "ready" with nothing to show, and don't record the
              // signature so a retry on the same input can still run.
              setGhostText("");
              setCurrentSuggestion(null);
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
        } else if (usesLineCandidates(mode)) {
          // next_line/alternative: one structured call (ai.ts's
          // generateLyricsLineCandidates) asking for several candidates at
          // once, then validate/rank/dedupe locally (lyrics-ai.ts's
          // rankLineCandidates). No streaming fallback — unlike completion,
          // these fire on a deliberate action (finishing a line / selecting
          // text), not on every keystroke, so a plain error is the right
          // outcome on failure.
          const hebrew = detectHebrewContext(baseInput);
          const { store, salt } = await getActiveTraceStore();
          const allow = chorusMirrorLine(
            draft,
            selectionStart,
            mode === "next_line",
          );

          setGhostText("");
          setCurrentSuggestion(null);
          setCandidateSet(EMPTY_CANDIDATE_SET);
          setStatus("loading");
          try {
            const candidateInput = { ...baseInput, mode };
            const { system, prompt } =
              buildLyricsCandidatesPrompt(candidateInput);
            // M2 (R5 review): the decisions "generate, then decide" path's
            // generator is a plain generateText call — it must never see
            // the structured prompt's "return JSON in the candidates
            // array..." instruction, or its reply sanitizes to "{" or a
            // truncated JSON fragment. Build the plain single-line prompt
            // pair here too so ai.ts can pick the right one per path.
            const singleLine = buildLyricsSuggestionPrompt(candidateInput);
            const target = computeCandidateTarget(candidateInput);
            const result = await traced(
              {
                feature: "lyrics",
                operation: "line_candidates",
                mode,
                trigger: "debounce",
                projectRef: project.id,
                promptId: lyricsInlinePromptId(mode, hebrew),
                promptVersion: PROMPT_VERSION,
                store,
                salt,
              },
              (ctx) => {
                ctx.span.lang = hebrew ? "he" : "en";
                return requestLyricsLineCandidates({
                  aiConfig,
                  cacheMode: mode,
                  system,
                  prompt,
                  singleLine,
                  signal,
                  cache: lineCandidatesCache,
                  trace: ctx,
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

            const ranked = rankLineCandidates(
              result.value.candidates.map((c) => c.text),
              {
                mode,
                textBeforeCursor: lineTextBeforeCursor,
                textAfterCursor: currentLine.slice(lineTextBeforeCursor.length),
                lyrics: draft,
                allow,
                target,
              },
            );

            if (ranked.candidates.length > 0) {
              const nextSet = applyRankedCandidates(ranked);
              setCandidateSet(nextSet);
              setGhostText(nextSet.candidates[0]);
              setCurrentSuggestion(nextSet.candidates[0]);
              setStatus("ready");
              lastSignatureRef.current = signature;
              return;
            }

            setGhostText("");
            setCurrentSuggestion(null);
            setStatus("idle");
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
      async (text: string, mode: LyricSuggestionMode) => {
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
        setCandidateSet(EMPTY_CANDIDATE_SET);
        setStatus("idle");
        setPopupItems([]);

        await Promise.all([
          logStyleEvent({
            projectId: null,
            suggestionText: text,
            mode,
            accepted: true,
            tag: null,
          }),
          logStyleEvent({
            projectId: project.id,
            suggestionText: text,
            mode,
            accepted: true,
            tag: null,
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
        triggerProfileRegenIfNeeded,
      ],
    );

    const handleReject = useCallback(
      async (text: string, mode: LyricSuggestionMode) => {
        setGhostText("");
        setCurrentSuggestion(null);
        setCandidateSet(EMPTY_CANDIDATE_SET);
        setStatus("idle");
        setPopupItems([]);

        if (cfg.feedbackMode === "tagged") {
          const [eventId] = await Promise.all([
            logStyleEvent({
              projectId: project.id,
              suggestionText: text,
              mode,
              accepted: false,
              tag: null,
            }),
            logStyleEvent({
              projectId: null,
              suggestionText: text,
              mode,
              accepted: false,
              tag: null,
            }),
          ]);
          setPendingTagEventId(eventId);
          setTagChipVisible(true);
          clearTimeout(tagTimerRef.current);
          tagTimerRef.current = setTimeout(() => {
            setTagChipVisible(false);
            setPendingTagEventId(null);
          }, 3000);
        }
      },
      [cfg.feedbackMode, project.id],
    );

    const cycleCandidate = useCallback(
      (direction: 1 | -1): boolean => {
        if (cfg.mode !== "inline" || candidateSet.candidates.length <= 1) {
          return false;
        }
        const next = cycleCandidateSet(candidateSet, direction);
        setCandidateSet(next);
        setGhostText(next.candidates[next.index]);
        setCurrentSuggestion(next.candidates[next.index]);
        return true;
      },
      [cfg.mode, candidateSet],
    );

    // Mirrors handleAccept's completion-mode join exactly, so what's shown
    // as ghost text here is always what Tab/accept would actually insert.
    const displayGhostText =
      currentMode === "completion"
        ? smartJoinCompletion(draft.slice(0, selectionStart), ghostText)
        : ghostText;

    const showCandidateMeta =
      cfg.mode === "inline" &&
      currentMode !== "next_word" &&
      !!ghostText &&
      (candidateSet.candidates.length > 1 ||
        currentCandidateHint(candidateSet) !== null);

    // R5 review nit (a11y): the aria-live region must mount EMPTY and have
    // its real text set in a follow-up effect — a screen reader can miss
    // content that's already present the instant the live region itself
    // appears, since there's no "change" for it to react to. liveRegionRef
    // tracks whether this particular showing has already gone through that
    // empty-then-filled sequence, so cycling within an already-mounted
    // region (where content changes are picked up normally) just updates
    // the text directly instead of re-blanking it.
    const liveRegionMountedRef = useRef(false);
    const [liveAnnouncement, setLiveAnnouncement] = useState("");
    useEffect(() => {
      if (!showCandidateMeta) {
        liveRegionMountedRef.current = false;
        setLiveAnnouncement("");
        return;
      }
      const sentence = candidateAnnouncement({
        index: candidateSet.index,
        total: candidateSet.candidates.length,
        text: displayGhostText,
        fitHint: currentCandidateHint(candidateSet),
        isMac: IS_MAC,
        includeShortcut: candidateSet.announceShortcut,
      });
      if (!liveRegionMountedRef.current) {
        liveRegionMountedRef.current = true;
        setLiveAnnouncement("");
        const id = setTimeout(() => setLiveAnnouncement(sentence), 0);
        return () => clearTimeout(id);
      }
      setLiveAnnouncement(sentence);
    }, [showCandidateMeta, candidateSet, displayGhostText]);

    useImperativeHandle(
      ref,
      () => ({
        hasSuggestion: () =>
          (cfg.mode === "inline" || currentMode === "next_word") &&
          !!currentSuggestion,
        acceptSuggestion: () => {
          if (currentSuggestion && currentMode)
            handleAccept(currentSuggestion, currentMode);
        },
        dismissSuggestion: () => {
          if (currentSuggestion && currentMode) {
            handleReject(currentSuggestion, currentMode);
          } else {
            setGhostText("");
            setCurrentSuggestion(null);
            setCandidateSet(EMPTY_CANDIDATE_SET);
            setStatus("idle");
          }
        },
        cycleNextCandidate: () => cycleCandidate(1),
        cyclePrevCandidate: () => cycleCandidate(-1),
      }),
      [
        cfg.mode,
        currentSuggestion,
        currentMode,
        handleAccept,
        handleReject,
        cycleCandidate,
      ],
    );

    if (!cfg.enabled) return null;

    if (project.aiOptOut) {
      return (
        <div
          style={{
            position: "absolute",
            insetInlineEnd: 10,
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
            insetInlineEnd: 10,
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

    // R5: the "1/3"-style cycling indicator — only for
    // completion/next_line/alternative's ghost text (next_word's options
    // render as a list below, not as ghost text). null when there's
    // nothing to say (a single candidate), so no indicator renders then.
    const candidateLabel =
      currentMode && currentMode !== "next_word"
        ? candidateIndicatorLabel(
            candidateSet.index,
            candidateSet.candidates.length,
          )
        : null;
    // Whether there's actually something to cycle to — also gates the
    // discoverability shortcut label, so it never appears next to a hidden
    // or single-candidate indicator.
    const canCycleCandidates = candidateLabel !== null;
    const fitHint = currentCandidateHint(candidateSet);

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

        {showCandidateMeta && (
          <div
            style={{
              position: "absolute",
              insetInlineEnd: 10,
              top: 8,
              display: "flex",
              gap: 6,
              alignItems: "center",
              fontSize: 10.5,
              color: "var(--text-muted)",
              pointerEvents: "none",
              zIndex: 5,
            }}
          >
            <span aria-hidden="true" style={{ display: "flex", gap: 6 }}>
              {candidateLabel && <span>{candidateLabel}</span>}
              {canCycleCandidates && <span>{cycleShortcutLabel(IS_MAC)}</span>}
              {fitHint && (
                <span style={{ fontStyle: "italic" }}>
                  {fitHint.rhymeWord ? (
                    <>
                      {"may not rhyme with “"}
                      <bdi>{fitHint.rhymeWord}</bdi>
                      {`”${fitHint.length ? ` and may be too ${fitHint.length}` : ""}`}
                    </>
                  ) : (
                    fitHint.length && `may be too ${fitHint.length}`
                  )}
                </span>
              )}
            </span>
            <span
              aria-live="polite"
              aria-atomic="true"
              style={VISUALLY_HIDDEN_STYLE}
            >
              {liveAnnouncement}
            </span>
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
                    onClick={() => handleAccept(item.text, item.mode)}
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
                  setTagChipVisible(false);
                  setPendingTagEventId(null);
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
