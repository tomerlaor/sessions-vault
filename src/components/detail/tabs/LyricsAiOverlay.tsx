import {
  useState,
  useEffect,
  useLayoutEffect,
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
  consumeGhostPrefix,
  currentCandidateHint,
  cycleCandidateSet,
  cycleShortcutLabel,
  computeCandidateTarget,
  detectHebrewContext,
  determineSuggestionMode,
  EMPTY_CANDIDATE_SET,
  ghostBackdropParts,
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
import {
  getActiveTraceStore,
  recordAiOutcome,
} from "../../../lib/ai-trace/runtime";
import {
  OutcomeSession,
  beginPendingOutcome,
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
const lineCandidatesCache = new LruCache<
  string,
  LyricsLineCandidatesCacheResult
>(50);

export interface LyricsAiOverlayHandle {
  hasSuggestion: () => boolean;
  acceptSuggestion: () => void;
  dismissSuggestion: () => void;
  // Takes the current suggestion off screen WITHOUT recording a dismissal or
  // a style rejection (cursor movement, non-editing chords). Open outcomes
  // resolve as "superseded".
  clearSuggestion: () => void;
  // R5: Alt+]/Alt+[ — cycle through the current line-level mode's
  // candidates (completion/next_line/alternative, inline mode only).
  // Returns whether a cycle actually happened — false for 0/1 candidates
  // and for next_word, so callers (LyricsTab's onKeyDown) know not to
  // preventDefault/swallow the key when there's nothing to cycle.
  cycleNextCandidate: () => boolean;
  cyclePrevCandidate: () => boolean;
  // R7 (#80): the exact text a caret-anchored ghost would insert from here
  // — "" when there's no caret ghost (a range selection, or a popup-only
  // mode like next_word). Already join-correct (smartJoinCompletion / the
  // next_line leading "\n") and already shrunk by whatever prefix the
  // writer has typed so far — always exactly what Tab/→ would insert.
  // LyricsTab's onKeyDown reads this to classify a plain keystroke as
  // consume vs. dismiss without duplicating the join/shrink logic.
  caretGhostText: () => string;
  // R7 (#80): called from the edit itself (onChange/compositionend) with
  // the text that was just inserted at the (former) caret — shrinks the
  // ghost silently on a match, logs "accepted" if that exhausts it, or
  // dismisses on a mismatch. A no-op when there's no caret ghost. Kept
  // separate from onKeyDown so IME commits and a matching paste go through
  // the same rule as a single keystroke (the keydown alone can't tell what
  // either will actually insert).
  consumeOrDismiss: (inserted: string) => void;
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
  scrollLeft: number;
  // R7 (#80): the textarea's computed style, mirrored by LyricsTab on
  // layout/scroll/resize/zoom — the backdrop's typography and box metrics
  // are synced from this rather than hardcoded, so they can't drift.
  mirrorStyle: React.CSSProperties;
  // Whether mirrorStyle reflects a real measurement yet (false only for the
  // first frame or two after mount, before the textarea has been
  // measured). Gates the loading mark's fallback (§4.2).
  mirrorReady: boolean;
  project: Project;
  // R7 (#80) review SF6: returns whether the text actually landed in the
  // textarea — handleAccept below only records an "accepted" outcome when
  // this is true, so a failed/no-op insert is never logged as an accept.
  onInsert: (text: string, mode: LyricSuggestionMode) => boolean;
  // R7 (#80): moves the AI error out of a banner painted over the lyrics
  // and into the Lyrics toolbar's status area — this reports the message
  // (or null when there's nothing to show) up to LyricsTab, which owns
  // that area.
  onErrorChange?: (message: string | null) => void;
  // R7 (#80) review M1: reports whether the backdrop below is about to
  // paint the FULL visible lyric text (not only the ghost) — true only
  // while this component reaches the inline backdrop render below (AI
  // enabled, inline mode, no opt-out, no pending consent, a configured
  // provider). LyricsTab only makes the textarea's own text transparent
  // while this is true, so the AI-off / no-provider / consent-modal states
  // (which render no backdrop at all) keep the textarea as the one and
  // only visible text layer.
  onBackdropVisibleChange?: (visible: boolean) => void;
  // True while an IME composition is in progress in the textarea. The
  // textarea shows its own text then (so the in-progress composition is
  // visible), and the backdrop hides its glyphs so nothing is drawn twice.
  composing?: boolean;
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

// R7 (#80): structural fallback only, used for the first frame or two
// before `mirrorStyle` (the textarea's real computed style, synced by
// LyricsTab) is measured. Every typography/box property here is
// overridden by mirrorStyle once it's ready — this must never be the
// steady-state source of truth, or it drifts under zoom/font changes
// exactly like the bug this PR fixes.
const BACKDROP_FALLBACK_STYLE: React.CSSProperties = {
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
    {
      draft,
      selectionStart,
      selectionEnd,
      scrollTop,
      scrollLeft,
      mirrorStyle,
      mirrorReady,
      project,
      onInsert,
      onErrorChange,
      onBackdropVisibleChange,
      composing = false,
    },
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
    // R7 (#80): the draft prefix (up to the caret) at the moment the
    // current ghost arrived or was cycled to — frozen so the smartJoin /
    // leading-"\n" decision is made once, not re-derived (and potentially
    // flipped) as the caret advances while the writer types a matching
    // prefix. consumedChars is how many characters of that joined ghost
    // have since been typed — caretGhostText below is always
    // joined-ghost.slice(consumedChars).
    const [joinPrefix, setJoinPrefix] = useState("");
    const [consumedChars, setConsumedChars] = useState(0);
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
    // The whole outcome wiring (T3, #91) lives in a pure OutcomeSession so
    // it is unit-testable without React: it owns the tracker, which span is
    // "active" (what Tab/Esc act on — reset on every clear so a stale span
    // from an earlier request can never be accepted), and which trace-store
    // handle each batch was requested with. Writes go through
    // recordAiOutcome with that captured handle (dropped if the log was
    // cleared in between).
    const outcomeSession = useRef(
      new OutcomeSession((record, store) => {
        void recordAiOutcome(record, store);
      }),
    ).current;
    const outcomeTracker = outcomeSession.tracker;

    // The UI is about to clear/replace what it shows: resolve whatever is
    // still open as "superseded" (and forget the active span) so an aborted,
    // empty or failed follow-up request cannot leave the old suggestion to
    // expire at unmount hours later.
    const supersedeOpenSuggestions = useCallback(() => {
      outcomeSession.clear();
    }, [outcomeSession]);

    // Unmount or a project switch that discards this overlay instance
    // (T3, #91): whatever suggestion is still open never got a decision —
    // record it as expired rather than leaving it open forever.
    useEffect(() => {
      return () => {
        outcomeSession.expire();
      };
    }, [project.id, outcomeSession]);

    // R7 (#80): the AI error used to paint a banner over the first line of
    // lyrics. It now reports up to LyricsTab, which renders it in the
    // Lyrics toolbar's status area (same place as "Couldn't save") with a
    // Settings link — never over the text.
    useEffect(() => {
      onErrorChange?.(
        status === "error" ? (errorMsg ?? "AI request failed") : null,
      );
    }, [status, errorMsg, onErrorChange]);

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
        setPopupItems([]);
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
          supersedeOpenSuggestions();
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
            outcomeSession.present({
              spanId,
              store,
              count: options.length,
              surface: "next_word",
              feedbackMode: cfg.feedbackMode,
              trigger: "debounce",
              kinds: options.map((o) =>
                o.kind === "rhyme" ? "rhyme" : "natural",
              ),
            });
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
            const sanitized = sanitizePopupSuggestions(
              result.value.suggestions,
              lineTextBeforeCursor,
              draft,
            );
            outcomeSession.present({
              spanId,
              store,
              count: sanitized.length,
              surface: "popup",
              feedbackMode: cfg.feedbackMode,
              trigger: "debounce",
            });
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

          // Resolve whatever is still on screen before clearing it (T3, #91).
          supersedeOpenSuggestions();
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
                spanId = store ? ctx.spanId : null;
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
                    setJoinPrefix(textBeforeCursor);
                    setConsumedChars(0);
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
              outcomeSession.present({
                spanId,
                store,
                count: 1,
                surface: "ghost",
                feedbackMode: cfg.feedbackMode,
                trigger: "debounce",
              });
              setCandidateSet(singleCandidateSet(suggestion));
              setGhostText(suggestion);
              setCurrentSuggestion(suggestion);
              setJoinPrefix(textBeforeCursor);
              setConsumedChars(0);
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

          // Resolve whatever is still on screen before clearing it (T3, #91).
          supersedeOpenSuggestions();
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
                spanId = store ? ctx.spanId : null;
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
              // candidate_index is the post-ranking DISPLAY order (what Alt+]
              // cycles through), which is what candidateSet.index tracks.
              outcomeSession.present({
                spanId,
                store,
                count: nextSet.candidates.length,
                surface: "ghost",
                feedbackMode: cfg.feedbackMode,
                trigger: "debounce",
              });
              setCandidateSet(nextSet);
              setGhostText(nextSet.candidates[0]);
              setCurrentSuggestion(nextSet.candidates[0]);
              setJoinPrefix(textBeforeCursor);
              setConsumedChars(0);
              setStatus("ready");
              lastSignatureRef.current = signature;
              return;
            }

            supersedeOpenSuggestions();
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
      outcomeSession,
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

    // The bookkeeping half of an accept (outcome + style-event logging,
    // clearing state, triggering a profile regen) — split out from the
    // actual insertion so a full-prefix-consume via typing (R7, #80) can
    // run the SAME bookkeeping without re-inserting text the writer
    // already typed natively.
    const recordAccept = useCallback(
      async (
        text: string,
        mode: LyricSuggestionMode,
        spanId: string | null,
        candidateIndex: number,
      ) => {
        setGhostText("");
        setCurrentSuggestion(null);
        setCandidateSet(EMPTY_CANDIDATE_SET);
        setConsumedChars(0);
        setStatus("idle");
        setPopupItems([]);

        outcomeSession.accept(spanId, candidateIndex);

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
      [project.id, outcomeSession, triggerProfileRegenIfNeeded],
    );

    const handleAccept = useCallback(
      (
        text: string,
        mode: LyricSuggestionMode,
        spanId: string | null,
        candidateIndex: number,
        // R7 (#80): Tab / →-at-end-of-line pass the exact, already-joined
        // (and already-shrunk-by-any-consumed-prefix) caret ghost text, so
        // accept is one native insertAtSelection() call rather than
        // commitDraft()'s full value replace (which wiped undo). Omitted
        // for popup-list clicks (next_word/popup mode/alternative), which
        // have no caret ghost to freeze — those still join live, same as
        // before.
        precomputedInsert?: string,
      ) => {
        // Completion suggestions are raw model text and may need a space
        // added (or not) where they meet what the writer already typed —
        // see src/lib/lyrics-join.ts. next_word suggestions are already
        // normalized via normalizeNextWord before they ever reach here.
        const toInsert =
          precomputedInsert ??
          (mode === "completion"
            ? smartJoinCompletion(draft.slice(0, selectionStart), text)
            : mode === "next_line"
              ? `\n${text}`
              : text);
        // R7 (#80) review SF6: never log an acceptance that didn't
        // actually insert anything.
        if (onInsert(toInsert, mode)) {
          void recordAccept(text, mode, spanId, candidateIndex);
        }
      },
      [draft, selectionStart, onInsert, recordAccept],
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
        setCandidateSet(EMPTY_CANDIDATE_SET);
        setStatus("idle");
        setPopupItems([]);

        // Esc / any other non-Tab keystroke: "dismissed" in BOTH feedback
        // modes — the same gesture gets the same label (T3, #91 review M1).
        // Only an explicit tag choice below upgrades the row to "rejected".
        // Siblings in the set are closed as "not_chosen". Metadata only, no
        // suggestion text.
        const outcomeId = outcomeSession.dismiss(spanId, candidateIndex);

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
            if (outcomeId) outcomeSession.release(outcomeId);
            if (pendingOutcomeIdRef.current === outcomeId) {
              pendingOutcomeIdRef.current = null;
            }
            setPendingOutcomeId(null);
          }, 3000);
        }
      },
      [cfg.feedbackMode, project.id, outcomeSession, outcomeTracker],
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
        setJoinPrefix(draft.slice(0, selectionStart));
        setConsumedChars(0);
        return true;
      },
      [cfg.mode, candidateSet, draft, selectionStart],
    );

    // R7 (#80): the FULL joined ghost (completion's smartJoinCompletion /
    // next_line's leading "\n"), un-shrunk by any consumed prefix — this is
    // what the live region announces, and must NOT change as the writer
    // types a matching prefix (that would re-announce on every keystroke).
    // "" whenever there's no caret-anchored ghost to show: a range
    // selection (§4.1 — the selection highlight would fight it) or a
    // popup-only mode (next_word; alternative/popup items join live at
    // click time in handleAccept instead).
    const fullGhostText =
      selectionStart !== selectionEnd ||
      !ghostText ||
      currentMode === "next_word"
        ? ""
        : currentMode === "completion"
          ? smartJoinCompletion(joinPrefix, ghostText)
          : currentMode === "next_line"
            ? `\n${ghostText}`
            : ghostText;

    // What's actually painted at the caret AND exactly what Tab / the
    // end-of-line arrow / a full prefix-consume would insert right now —
    // fullGhostText with however much the writer has already typed
    // stripped off the front.
    const remainingGhostText = fullGhostText.slice(
      Math.min(consumedChars, fullGhostText.length),
    );

    const showCandidateMeta =
      cfg.mode === "inline" &&
      currentMode !== "next_word" &&
      !!ghostText &&
      (candidateSet.candidates.length > 1 ||
        currentCandidateHint(candidateSet) !== null);

    // R7 (#80): the live region must announce every ghost, including a
    // single passing candidate with no fit hint (previously gated behind
    // showCandidateMeta, so that case was never announced at all).
    const hasAnnouncableGhost =
      cfg.mode === "inline" && currentMode !== "next_word" && !!ghostText;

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
      // R7 (#80): mounted/announced for every ghost — including a single
      // candidate with no fit hint, which showCandidateMeta's badge-gate
      // used to skip announcing entirely (R5 review nit / R8).
      if (!hasAnnouncableGhost) {
        liveRegionMountedRef.current = false;
        setLiveAnnouncement("");
        return;
      }
      const sentence = candidateAnnouncement({
        index: candidateSet.index,
        total: candidateSet.candidates.length,
        // R7 (#80) review nit 3: fullGhostText keeps the join space for a
        // leading-space suggestion (so it concatenates correctly with the
        // text before the caret) — trim it for speech only, so the live
        // region doesn't read "Suggestion:  in the rearview light" with a
        // double space. The insert text (remainingGhostText) is untouched.
        text: fullGhostText.trim(),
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
    }, [hasAnnouncableGhost, candidateSet, fullGhostText]);

    useImperativeHandle(
      ref,
      () => ({
        hasSuggestion: () =>
          (cfg.mode === "inline" || currentMode === "next_word") &&
          !!currentSuggestion,
        caretGhostText: () => remainingGhostText,
        acceptSuggestion: () => {
          if (currentSuggestion && currentMode)
            handleAccept(
              currentSuggestion,
              currentMode,
              outcomeSession.activeSpanId,
              candidateSet.index,
              remainingGhostText || undefined,
            );
        },
        consumeOrDismiss: (inserted: string) => {
          if (!currentSuggestion || !currentMode || !remainingGhostText) {
            return;
          }
          const result = consumeGhostPrefix(remainingGhostText, inserted);
          if (result.outcome === "dismiss") {
            handleReject(
              currentSuggestion,
              currentMode,
              outcomeSession.activeSpanId,
              candidateSet.index,
            );
          } else if (result.outcome === "accept") {
            // The matching character(s) were already typed natively by the
            // edit that triggered this call — record the acceptance, don't
            // insert anything again.
            void recordAccept(
              currentSuggestion,
              currentMode,
              outcomeSession.activeSpanId,
              candidateSet.index,
            );
          } else {
            setConsumedChars((c) => c + inserted.length);
          }
        },
        dismissSuggestion: () => {
          if (currentSuggestion && currentMode) {
            handleReject(
              currentSuggestion,
              currentMode,
              outcomeSession.activeSpanId,
              candidateSet.index,
            );
          } else {
            // Nothing keyboard-actionable is shown (no currentSuggestion), so
            // there is no outcome to decide. Popup rows have no keyboard
            // dismissal path: they stay "open" until a new batch supersedes
            // them or the overlay unmounts (expired), and are decided only by
            // a click. Deliberately does not touch the outcome session.
            setGhostText("");
            setCurrentSuggestion(null);
            setCandidateSet(EMPTY_CANDIDATE_SET);
            setConsumedChars(0);
            setStatus("idle");
          }
        },
        clearSuggestion: () => {
          outcomeSession.clear();
          setGhostText("");
          setCurrentSuggestion(null);
          setCandidateSet(EMPTY_CANDIDATE_SET);
          setConsumedChars(0);
          setStatus("idle");
        },
        cycleNextCandidate: () => cycleCandidate(1),
        cyclePrevCandidate: () => cycleCandidate(-1),
      }),
      [
        cfg.mode,
        currentSuggestion,
        currentMode,
        remainingGhostText,
        handleAccept,
        handleReject,
        recordAccept,
        cycleCandidate,
        candidateSet.index,
        outcomeSession,
      ],
    );

    // R7 (#80) review M1: see the Props comment on onBackdropVisibleChange —
    // true exactly when the inline backdrop render below is reached.
    // useLayoutEffect (not useEffect) so the textarea's own text goes
    // transparent in the same paint as the backdrop that replaces it,
    // rather than flashing visible-then-transparent on mount.
    const backdropVisible =
      cfg.enabled &&
      cfg.mode === "inline" &&
      !project.aiOptOut &&
      !consentProvider &&
      !!aiConfig;
    useLayoutEffect(() => {
      onBackdropVisibleChange?.(backdropVisible);
    }, [backdropVisible, onBackdropVisibleChange]);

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

    // R7 (#80) §4.1/§4.3: a range selection never gets a caret ghost (the
    // textarea's own selection highlight would fight it) — paint the plain
    // draft instead. Collapsed-caret backdrop parts anchor the ghost (and
    // the loading mark) at the caret via ordinary text flow/wrapping,
    // mid-line or on a wrapped visual line, with no pixel measurement.
    const collapsedCaret = selectionStart === selectionEnd;
    const backdropParts = collapsedCaret
      ? ghostBackdropParts(draft, selectionStart, remainingGhostText)
      : null;
    const showLoadingMark =
      collapsedCaret && status === "loading" && !ghostText;
    // §4.2: measurement (mirrorStyle) isn't ready on the first frame or
    // two — fall back to a quiet corner chip rather than paint the
    // zero-width caret marker against stale/default metrics.
    const showLoadingCornerFallback = showLoadingMark && !mirrorReady;
    const showLoadingCaretMark = showLoadingMark && mirrorReady;

    return (
      <>
        {cfg.mode === "inline" && (
          <div
            aria-hidden="true"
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
                ...BACKDROP_FALLBACK_STYLE,
                ...mirrorStyle,
                transform: `translate(${-scrollLeft}px, ${-scrollTop}px)`,
                // R7 (#80) review M1: this backdrop is now the VISIBLE text
                // layer for the lyrics draft — the textarea's own text is
                // made transparent (LyricsTab, gated on
                // onBackdropVisibleChange) whenever this renders, so
                // before/after must paint in the normal lyric colour, not
                // transparent, or the following text would be invisible
                // instead of merely not pushed aside.
                color: composing ? "transparent" : "var(--text-0)",
              }}
            >
              {backdropParts ? (
                <>
                  {backdropParts.before}
                  {showLoadingCaretMark && (
                    // Zero-width inline anchor: the outer span sits in the
                    // text flow right at the caret (so it tracks wrapping
                    // exactly like the ghost run does) but contributes no
                    // width, so the absolutely-positioned ellipsis inside
                    // paints over the caret without shifting `after` or
                    // occupying a character slot in the draft. The U+200B
                    // child gives the outer span an actual line box on the
                    // caret's line (an empty inline-block sits on the
                    // baseline with no height at all, which is what put the
                    // mark on the line below) — lineHeight: "inherit" keeps
                    // that box exactly one text line tall.
                    <span
                      style={{
                        position: "relative",
                        display: "inline-block",
                        width: 0,
                        lineHeight: "inherit",
                        overflow: "visible",
                      }}
                    >
                      {"\u200b"}
                      <span
                        aria-hidden="true"
                        className="lyrics-ghost-loading"
                        style={{
                          position: "absolute",
                          insetInlineStart: 0,
                          top: 0,
                          whiteSpace: "nowrap",
                          color: "var(--text-muted)",
                        }}
                      >
                        …
                      </span>
                    </span>
                  )}
                  {backdropParts.ghost && (
                    <span style={{ color: "var(--ghost-text)" }}>
                      {backdropParts.ghost}
                    </span>
                  )}
                  {backdropParts.after}
                </>
              ) : (
                draft
              )}
            </div>
          </div>
        )}

        {cfg.mode === "inline" && showLoadingCornerFallback && (
          <div
            aria-hidden="true"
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
            Suggesting…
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
          </div>
        )}

        {cfg.mode === "inline" && (
          // R7 (#80): persistent and initially empty for the life of the
          // overlay in inline mode — NOT gated by showCandidateMeta, so a
          // single passing candidate with no fit hint (no visible badge at
          // all) still gets announced (R5 review nit / R8).
          <span
            aria-live="polite"
            aria-atomic="true"
            style={VISUALLY_HIDDEN_STYLE}
          >
            {liveAnnouncement}
          </span>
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
                    outcomeSession.tag(pendingOutcomeId, tag);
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
