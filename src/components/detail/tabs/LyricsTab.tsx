import {
  useState,
  useMemo,
  useRef,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  useCallback,
  forwardRef,
} from "react";
import {
  createAutosaveController,
  saveFailed,
  saveSucceeded,
  type SaveState,
} from "../../../lib/project-tabs";
import { parseLyricsStructure } from "../../../lib/lyrics-structure";
import { getAIConfigWithoutKey } from "../../../db/queries/ai";
import { clearStyleMemory } from "../../../db/queries/lyrics-ai";
import { resolveFeatureConfig } from "../../../lib/ai";
import { aiBadgeLabel } from "../../../lib/lyrics-privacy";
import {
  caretAnchorAction,
  isAtLineEnd,
  keydownAction,
  lyricsCycleDirection,
} from "../../../lib/lyrics-ai";
import {
  insertAtSelection,
  insertedTextSinceLastEdit,
} from "../../../lib/lyrics-insert";
import type { Project, AIConfig, LyricSuggestionMode } from "../../../types";
import LyricsAiOverlay, { type LyricsAiOverlayHandle } from "./LyricsAiOverlay";

interface Props {
  project: Project;
  onUpdate: (field: string, value: unknown) => void;
  onSaveStateChange?: (state: SaveState) => void;
  onOpenSettings?: () => void;
}

const AUTOSAVE_DELAY_MS = 500;

function saveStatusLabel(state: SaveState): string | null {
  if (state === "saving") return "Saving…";
  if (state === "saved") return "Saved · just now";
  if (state === "error") return "Couldn't save";
  return null;
}

const CHORD_RE =
  /\[([A-G][b#]?(?:sus[24]?(?:maj|min|m|M)?[0-9]*|(?:maj|min|dim|aug|dom|alt|add|m|M)?[0-9]*)(?:[b#][0-9]+)*(?:\/[A-G][b#]?)?)\]/g;

function extractUniqueChords(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(CHORD_RE)) seen.add(m[1]);
  return [...seen];
}

function detectRtl(text: string) {
  return /[֐-׿؀-ۿ]/.test(text);
}

interface Segment {
  chord?: string;
  text: string;
}

function parseChordLine(line: string): Segment[] {
  const parts = line.split(/(\[[^\]]+\])/);
  const result: Segment[] = [];
  let pending: string | undefined;

  for (const part of parts) {
    const m = part.match(/^\[([^\]]+)\]$/);
    if (m) {
      if (pending !== undefined) result.push({ chord: pending, text: "" });
      pending = m[1];
    } else {
      result.push({ chord: pending, text: part });
      pending = undefined;
    }
  }
  if (pending !== undefined) result.push({ chord: pending, text: "" });
  return result;
}

function ChordRow({ line, rtl }: { line: string; rtl: boolean }) {
  const segments = parseChordLine(line);
  const hasChords = segments.some((s) => s.chord);

  if (!hasChords) {
    return (
      <p style={{ margin: "0 0 2px", color: "var(--text-0)" }}>{line || " "}</p>
    );
  }

  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "flex-end",
        marginBottom: 10,
        direction: rtl ? "rtl" : "ltr",
      }}
    >
      {segments.map((seg, i) => (
        <span
          key={i}
          style={{ display: "inline-flex", flexDirection: "column" }}
        >
          <span
            style={{
              fontSize: 11,
              fontWeight: 700,
              lineHeight: "16px",
              color: "#7c9fff",
              minHeight: "16px",
              paddingRight: seg.text ? 2 : 0,
            }}
          >
            {seg.chord ?? ""}
          </span>
          <span
            style={{
              fontSize: 13,
              lineHeight: "22px",
              color: "var(--text-0)",
              whiteSpace: "pre",
            }}
          >
            {seg.text || (seg.chord ? "  " : "")}
          </span>
        </span>
      ))}
    </div>
  );
}

function LyricsView({ text, rtl }: { text: string; rtl: boolean }) {
  const lines = text.split("\n");

  return (
    <div className="lyrics-content" style={{ direction: rtl ? "rtl" : "ltr" }}>
      {lines.map((line, i) => {
        const trimmed = line.trim();

        if (
          /^\[[^\]]+\]$/.test(trimmed) &&
          !/^\[([A-G][b#]?(?:sus[24]?(?:maj|min|m|M)?[0-9]*|(?:maj|min|dim|aug|dom|alt|add|m|M)?[0-9]*)(?:[b#][0-9]+)*(?:\/[A-G][b#]?)?)\]$/.test(
            trimmed,
          )
        ) {
          return (
            <div key={i} className="section">
              {trimmed.slice(1, -1)}
            </div>
          );
        }

        if (/^\(.+\)$/.test(trimmed)) {
          return (
            <div
              key={i}
              style={{
                fontSize: 11,
                fontStyle: "italic",
                color: "var(--text-3)",
                margin: "4px 0",
                userSelect: "none",
              }}
            >
              {trimmed}
            </div>
          );
        }

        return <ChordRow key={i} line={line} rtl={rtl} />;
      })}
    </div>
  );
}

export interface LyricsTabHandle {
  focusEdit: () => void;
}

function LyricsTab(
  { project: p, onUpdate, onSaveStateChange, onOpenSettings }: Props,
  ref: React.Ref<LyricsTabHandle>,
) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("clean");
  const [rtlOverride, setRtlOverride] = useState<boolean | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<LyricsAiOverlayHandle>(null);
  // R7 (#80) §4.4/§6: true between compositionstart/compositionend — gates
  // onChange's consume/dismiss diff so an in-progress IME glyph isn't
  // treated as the final typed character.
  const isComposingRef = useRef(false);
  // True for the duration of handleOverlayInsert's own selection/insert
  // calls (see its comment) — guards two things for that nested,
  // synchronously re-entrant window: onChange's consume/dismiss diff must
  // not re-run for the native "input" event insertAtSelection dispatches,
  // and the caret-moved-away check below (M3) must not mistake the
  // accept's own selection shuffling for the writer moving the caret away.
  const suppressSelectionHandlingRef = useRef(false);
  const [selectionStart, setSelectionStart] = useState(0);
  const [selectionEnd, setSelectionEnd] = useState(0);
  // R7 (#80) review M3: the caret the ghost is valid for (or was last
  // consumed to), tracked outside React state so the comparison in
  // handleCaretObserved is never stale from React's batched-update timing.
  // Updated on every observed selection change, from whichever of
  // onSelect / the document "selectionchange" listener fires first for a
  // given change — document selectionchange is the more robust source
  // (covers paths with no native "select" event, e.g. IME commits in some
  // browsers) but onSelect keeps this in sync even if selectionchange is
  // ever unavailable.
  const lastCaretRef = useRef({ start: 0, end: 0 });
  // The textarea value at the last observed selection, so caret moves that
  // came with an edit (prefix consume, paste, IME, delete) are told apart
  // from a mouse click / arrow move on an unchanged value.
  const lastObservedValueRef = useRef<string | null>(null);
  // True between compositionstart and compositionend — state (not only the
  // ref) so the textarea's own glyphs can be shown again while an IME
  // composition is in progress (the backdrop doesn't include the
  // in-progress composition text).
  const [composing, setComposing] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [scrollLeft, setScrollLeft] = useState(0);
  // R7 (#80): the textarea's computed style, mirrored for the ghost
  // backdrop so its typography/box metrics can't drift from the real
  // thing under zoom or a font change — see the layout effect below.
  const [mirrorStyle, setMirrorStyle] = useState<React.CSSProperties>({});
  const [mirrorReady, setMirrorReady] = useState(false);
  const [contextDraft, setContextDraft] = useState(p.lyricsContext ?? "");
  const [aiConfig, setAiConfig] = useState<AIConfig | null>(null);
  // R7 (#80): the AI error, reported up by the overlay — rendered in the
  // toolbar's status area (below) instead of a banner over the lyrics.
  const [aiErrorMsg, setAiErrorMsg] = useState<string | null>(null);
  // R7 (#80) review M1: whether the overlay's backdrop is currently the
  // visible lyric-text layer — see the textarea's style comment below and
  // LyricsAiOverlay's onBackdropVisibleChange prop comment.
  const [backdropVisible, setBackdropVisible] = useState(false);

  // Follow the project when switching songs.
  useEffect(
    () => setContextDraft(p.lyricsContext ?? ""),
    [p.id, p.lyricsContext],
  );

  // Badge only — never reads the keychain, so it can never prompt for a
  // password just from opening a project.
  useEffect(() => {
    const load = () => getAIConfigWithoutKey().then(setAiConfig);
    load();
    window.addEventListener("lyrics-ai-config-changed", load);
    return () => window.removeEventListener("lyrics-ai-config-changed", load);
  }, []);

  const aiBadge = aiBadgeLabel(
    aiConfig ? resolveFeatureConfig(aiConfig, "lyrics") : null,
  );

  const handleClearSongMemory = () => {
    clearStyleMemory(p.id).then(() => {
      window.dispatchEvent(
        new CustomEvent("lyrics-style-memory-cleared", {
          detail: { projectId: p.id },
        }),
      );
    });
  };

  const saveContext = () => {
    const next = contextDraft.trim();
    if (next !== (p.lyricsContext ?? ""))
      onUpdate("lyricsContext", next || null);
  };

  const text = p.lyrics ?? "";
  const autoRtl = useMemo(() => detectRtl(text || draft), [text, draft]);
  const rtl = rtlOverride !== null ? rtlOverride : autoRtl;

  // R7 (#80) §4.3: mirror the textarea's REAL computed style for the ghost
  // backdrop instead of hardcoding it, so it can't drift under zoom or a
  // font substitution. Re-measures on mount/edit-start, on an RTL toggle
  // (direction/textAlign), and on any resize of the textarea itself
  // (covers window resize and zoom — both change its layout box).
  useLayoutEffect(() => {
    if (!editing) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const sync = () => {
      const cs = window.getComputedStyle(ta);
      setMirrorStyle({
        fontFamily: cs.fontFamily,
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        fontStyle: cs.fontStyle,
        lineHeight: cs.lineHeight,
        letterSpacing: cs.letterSpacing,
        padding: cs.padding,
        boxSizing: cs.boxSizing as React.CSSProperties["boxSizing"],
        // R7 (#80) review nit 7: cs.width is the textarea's full border-box
        // width and does not shrink when a vertical scrollbar appears —
        // clientWidth does (it's content+padding only), so mirroring it
        // keeps the backdrop's wrap points from drifting on a long
        // scrolling song. The backdrop has no border of its own, so its
        // content+padding width under box-sizing: border-box is exactly
        // its `width`, with nothing left to add back for the textarea's
        // (irrelevant here) own border.
        width: `${ta.clientWidth}px`,
        whiteSpace: cs.whiteSpace as React.CSSProperties["whiteSpace"],
        overflowWrap: cs.overflowWrap as React.CSSProperties["overflowWrap"],
        wordWrap: cs.wordWrap as React.CSSProperties["wordWrap"],
        tabSize: cs.tabSize,
        direction: cs.direction as React.CSSProperties["direction"],
        textAlign: cs.textAlign as React.CSSProperties["textAlign"],
      });
      setMirrorReady(true);
    };
    sync();
    const ro = new ResizeObserver(sync);
    ro.observe(ta);
    window.addEventListener("resize", sync);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", sync);
    };
  }, [editing, rtl]);

  const onSaveStateChangeRef = useRef(onSaveStateChange);
  onSaveStateChangeRef.current = onSaveStateChange;
  useEffect(() => {
    onSaveStateChangeRef.current?.(saveState);
  }, [saveState]);

  // Persist a draft, tracked via a ref so the autosave controller (created
  // once) always calls the latest onUpdate for the current project.
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  const persistValue = useRef(async (value: string) => {
    try {
      await onUpdateRef.current("lyrics", value);
      setSaveState(saveSucceeded());
    } catch {
      setSaveState(saveFailed());
    }
  }).current;

  const autosaveRef = useRef(
    createAutosaveController<string>(AUTOSAVE_DELAY_MS, (value) => {
      setSaveState("saving");
      persistValue(value);
    }),
  );

  // Flush any pending autosave when this instance unmounts (e.g. switching
  // tabs away from Lyrics or navigating to another project).
  useEffect(() => () => autosaveRef.current.flush(), []);

  useEffect(() => {
    if (!editing) return;
    const onBeforeUnload = () => autosaveRef.current.flush();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [editing]);

  const knownChords = useMemo(() => extractUniqueChords(draft), [draft]);
  const structure = useMemo(() => parseLyricsStructure(draft), [draft]);
  const wordCount = useMemo(
    () => (draft.trim() ? draft.trim().split(/\s+/).length : 0),
    [draft],
  );

  const commitDraft = (next: string) => {
    setDraft(next);
    setSaveState("dirty");
    autosaveRef.current.schedule(next);
  };

  const startEdit = () => {
    setDraft(text);
    setSaveState("clean");
    setEditing(true);
  };

  useImperativeHandle(ref, () => ({
    focusEdit: () => {
      if (!editing) startEdit();
      requestAnimationFrame(() => textareaRef.current?.focus());
    },
  }));

  const handleDone = () => {
    autosaveRef.current.flush();
    setEditing(false);
  };

  const retrySave = () => {
    setSaveState("saving");
    persistValue(draft);
  };

  // R7 (#80) §4.5: insert via the textarea's own undo stack instead of a
  // commitDraft() full value replace (which wiped native undo — ⌘Z
  // couldn't take back a bad accept without also eating earlier lyric
  // edits). `suggestion` is always the exact literal text to insert —
  // including next_line's leading "\n", already decided by the overlay —
  // so this only has to pick WHERE: the real selection for "alternative",
  // the collapsed caret otherwise (next_line's caret already sits at the
  // line end by the time that mode can trigger). The resulting native
  // "input" event is what the textarea's onChange below reacts to; this
  // does not touch React state itself.
  // R7 (#80) review SF6: returns whether the text actually landed in the
  // textarea, so the overlay (which calls this as onInsert) only logs an
  // "accepted" outcome for a suggestion that was really inserted.
  const handleOverlayInsert = (
    suggestion: string,
    mode: LyricSuggestionMode,
  ): boolean => {
    const ta = textareaRef.current;
    if (!ta) return false;
    ta.focus();
    // R7 (#80) review M3: suppress for the whole accept, not just
    // insertAtSelection — the setSelectionRange below (which, for
    // "alternative", selects the range being replaced) also moves the
    // caret, and without this guard the selectionchange/onSelect handler
    // below would mistake the accept's own selection shuffling for the
    // writer moving the caret away and clear the suggestion mid-accept.
    suppressSelectionHandlingRef.current = true;
    let inserted = false;
    try {
      ta.setSelectionRange(
        selectionStart,
        mode === "alternative" ? selectionEnd : selectionStart,
      );
      // insertAtSelection fires a native "input" event synchronously, which
      // re-enters the textarea's onChange below (same element) while this
      // accept is already underway — suppressed by the same flag so a
      // Tab/→ accept doesn't get re-classified as a (second) full
      // prefix-consume and double-log the acceptance.
      inserted = insertAtSelection(ta, suggestion);
    } finally {
      suppressSelectionHandlingRef.current = false;
    }
    lastCaretRef.current = { start: ta.selectionStart, end: ta.selectionEnd };
    lastObservedValueRef.current = ta.value;
    setSelectionStart(ta.selectionStart);
    setSelectionEnd(ta.selectionEnd);
    return inserted;
  };

  // R7 (#80) review M3: the single place that decides whether an observed
  // selection change takes the ghost down — shared by onSelect and the
  // document "selectionchange" listener below, so a mouse click is judged
  // the same way regardless of which event reports it first.
  const handleCaretObserved = useCallback((start: number, end: number) => {
    const ta = textareaRef.current;
    const value = ta ? ta.value : null;
    const valueChanged =
      lastObservedValueRef.current !== null &&
      value !== null &&
      value !== lastObservedValueRef.current;
    lastObservedValueRef.current = value;
    const action = caretAnchorAction({
      anchorStart: lastCaretRef.current.start,
      newStart: start,
      newEnd: end,
      suppressed: suppressSelectionHandlingRef.current,
      valueChanged,
    });
    lastCaretRef.current = { start, end };
    if (action === "clear") {
      overlayRef.current?.clearSuggestion();
    }
    setSelectionStart(start);
    setSelectionEnd(end);
  }, []);

  // R7 (#80) review M3: document "selectionchange" is the more robust
  // source — a mouse click, a programmatic selection, or (per the UX
  // review's harness finding) an IME commit in some browsers doesn't
  // reliably fire the textarea's own native "select" event, which
  // onSelect alone depends on. Filtered to this textarea so clicking or
  // selecting elsewhere on the page doesn't run this.
  useEffect(() => {
    if (!editing) return;
    const onDocumentSelectionChange = () => {
      const ta = textareaRef.current;
      if (!ta || document.activeElement !== ta) return;
      handleCaretObserved(ta.selectionStart, ta.selectionEnd);
    };
    document.addEventListener("selectionchange", onDocumentSelectionChange);
    return () =>
      document.removeEventListener(
        "selectionchange",
        onDocumentSelectionChange,
      );
  }, [editing, handleCaretObserved]);

  const insertChord = (chord: string) => {
    const el = textareaRef.current;
    if (!el) return;
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const token = `[${chord}]`;
    const next = draft.slice(0, start) + token + draft.slice(end);
    commitDraft(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  return (
    <div className="lyrics-editor">
      <div className="lyrics-toolbar">
        {p.key && <button title="Key">{p.key}</button>}
        {p.bpm && <button title="BPM">{p.bpm} BPM</button>}
        {aiBadge && (
          <span
            title={aiBadge}
            style={{
              fontSize: 10.5,
              padding: "2px 7px",
              borderRadius: 999,
              border: "1px solid var(--line-2)",
              color: "var(--text-3)",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
              maxWidth: 180,
            }}
          >
            {aiBadge}
          </span>
        )}
        {editing && (
          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {structure.length} section{structure.length === 1 ? "" : "s"} ·{" "}
            {wordCount} word{wordCount === 1 ? "" : "s"}
          </span>
        )}
        {editing && saveStatusLabel(saveState) && (
          <span
            className={`lyrics-save-status ${saveState === "error" ? "error" : ""}`}
          >
            {saveStatusLabel(saveState)}
            {saveState === "error" && (
              <button onClick={retrySave} style={{ color: "var(--red)" }}>
                Retry
              </button>
            )}
          </span>
        )}
        {editing && aiErrorMsg && (
          // R7 (#80): the AI error used to paint a banner over the first
          // line of lyrics — it lives here now, same place as "Couldn't
          // save", and never covers the text.
          <span className="lyrics-save-status error">
            ⚠ AI error: {aiErrorMsg}
            {onOpenSettings && (
              <button onClick={onOpenSettings} style={{ color: "var(--red)" }}>
                Settings
              </button>
            )}
          </span>
        )}
        <div style={{ flex: 1 }} />
        {editing && (
          <button
            title="Clear this song's style memory"
            onClick={handleClearSongMemory}
          >
            Clear memory
          </button>
        )}
        {editing && (
          <button
            title={
              p.aiOptOut
                ? "AI is off for this song — click to re-enable"
                : "Don't send this song to AI"
            }
            onClick={() => onUpdate("aiOptOut", !p.aiOptOut)}
            style={p.aiOptOut ? { color: "var(--accent)" } : undefined}
          >
            {p.aiOptOut ? "AI off" : "AI on"}
          </button>
        )}
        <button
          title={rtl ? "Switch to LTR" : "Switch to RTL"}
          onClick={() => setRtlOverride((r) => (r === null ? !autoRtl : !r))}
          style={{ fontFamily: "serif", fontSize: 13, opacity: rtl ? 1 : 0.45 }}
        >
          ←A
        </button>
        <button
          style={{ color: "var(--accent)" }}
          onClick={editing ? handleDone : startEdit}
        >
          {editing ? "Done" : "✎ Edit"}
        </button>
      </div>

      {editing ? (
        <div style={{ display: "flex", flexDirection: "column", flex: 1 }}>
          {knownChords.length > 0 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 6,
                padding: "8px 12px",
                borderBottom: "1px solid var(--line)",
                background: "var(--bg-1)",
              }}
            >
              {knownChords.map((chord) => (
                <button
                  key={chord}
                  onClick={() => insertChord(chord)}
                  style={{
                    padding: "2px 8px",
                    borderRadius: 4,
                    border: "1px solid var(--line)",
                    background: "var(--bg-2)",
                    color: "#7c9fff",
                    fontSize: 11,
                    fontWeight: 700,
                    cursor: "pointer",
                    lineHeight: "18px",
                  }}
                >
                  {chord}
                </button>
              ))}
            </div>
          )}
          <div
            style={{
              padding: "8px 12px",
              borderBottom: "1px solid var(--line)",
              background: "var(--bg-1)",
            }}
          >
            <label
              style={{
                display: "block",
                fontSize: 10,
                fontWeight: 600,
                letterSpacing: 0.4,
                textTransform: "uppercase",
                color: "var(--text-3)",
                marginBottom: 4,
              }}
            >
              Song context — used by the AI
            </label>
            <textarea
              className="notes-area"
              dir="auto"
              rows={2}
              maxLength={500}
              placeholder="What's the song about? Mood, meaning, story — a few short sentences. e.g. A breakup song. Bittersweet and nostalgic. She left in the summer; I'm still in our old apartment."
              value={contextDraft}
              onChange={(e) => setContextDraft(e.target.value)}
              onBlur={saveContext}
              style={{
                width: "100%",
                fontSize: 12,
                padding: "6px 8px",
                height: "auto",
                resize: "vertical",
              }}
            />
          </div>
          <div
            style={{
              position: "relative",
              flex: 1,
              display: "flex",
              flexDirection: "column",
              minHeight: 0,
            }}
          >
            <LyricsAiOverlay
              ref={overlayRef}
              draft={draft}
              selectionStart={selectionStart}
              selectionEnd={selectionEnd}
              scrollTop={scrollTop}
              scrollLeft={scrollLeft}
              mirrorStyle={mirrorStyle}
              mirrorReady={mirrorReady}
              project={p}
              onInsert={handleOverlayInsert}
              onErrorChange={setAiErrorMsg}
              onBackdropVisibleChange={setBackdropVisible}
              composing={composing}
            />
            <textarea
              ref={textareaRef}
              className="description-input lyrics-caret-textarea"
              dir={rtl ? "rtl" : "ltr"}
              style={{
                border: "none",
                borderRadius: 0,
                minHeight: 240,
                flex: 1,
                background: "transparent",
                // R7 (#80) review M1: the backdrop behind this textarea
                // paints the real lyric glyphs (in var(--text-0)) plus the
                // ghost whenever onBackdropVisibleChange reports it's doing
                // so — the textarea's own text is made transparent then, so
                // the ghost's three-run layout actually pushes the
                // following text aside instead of being painted under it.
                // caretColor stays on var(--text-0) always, so the real
                // caret (which only the textarea can draw) stays visible
                // even though its glyphs don't. Falls back to visible text
                // whenever there's no backdrop to show it (AI off, no
                // provider, pending cloud consent) — see the Props comment
                // on LyricsAiOverlay's onBackdropVisibleChange.
                color:
                  backdropVisible && !composing ? "transparent" : undefined,
                caretColor: "var(--text-0)",
                textAlign: rtl ? "right" : "left",
                position: "relative",
                zIndex: 1,
              }}
              value={draft}
              onChange={(e) => {
                const nextValue = e.currentTarget.value;
                // R7 (#80) §4.4/§6: typing, a matching paste, and an IME
                // commit all land here as a plain value change — diff
                // against the previous (collapsed) caret to find what was
                // actually inserted and let the overlay decide consume vs.
                // dismiss. Skipped mid-composition (isComposingRef) — the
                // intermediate, not-yet-committed glyph isn't the decision
                // to make; compositionEnd below re-runs it against the
                // real committed string. Also skipped for a nested
                // accept-triggered insert (suppressSelectionHandlingRef) —
                // see handleOverlayInsert.
                if (
                  !isComposingRef.current &&
                  !suppressSelectionHandlingRef.current
                ) {
                  const inserted = insertedTextSinceLastEdit(
                    draft,
                    selectionStart,
                    nextValue,
                    e.currentTarget.selectionStart,
                  );
                  if (inserted !== null) {
                    overlayRef.current?.consumeOrDismiss(inserted);
                  } else {
                    // R7 (#80) review SF4: a null diff is an edit that
                    // isn't a plain insertion at the prior caret — a
                    // forward-delete, Cmd+X cut, or a context-menu delete.
                    // consumeGhostPrefix has nothing to consume against, so
                    // this is a dismiss, same as Backspace/Delete in
                    // keydownAction (dismissSuggestion() already no-ops
                    // without logging when there's no current suggestion).
                    overlayRef.current?.dismissSuggestion();
                  }
                }
                commitDraft(nextValue);
              }}
              onBlur={() => {
                autosaveRef.current.flush();
                // R7 (#80) review M3: a ghost left anchored to a caret that
                // just left the textarea (focus moved to the song-context
                // box, another tab, ...) is stale — take it down without
                // logging a dismissal, same as a caret move elsewhere.
                overlayRef.current?.clearSuggestion();
              }}
              onCompositionStart={() => {
                isComposingRef.current = true;
                setComposing(true);
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                setComposing(false);
                overlayRef.current?.consumeOrDismiss(e.data);
              }}
              onSelect={(e) =>
                handleCaretObserved(
                  e.currentTarget.selectionStart,
                  e.currentTarget.selectionEnd,
                )
              }
              onScroll={(e) => {
                setScrollTop(e.currentTarget.scrollTop);
                setScrollLeft(e.currentTarget.scrollLeft);
              }}
              onKeyDown={(e) => {
                // While 2+ candidates are showing, Option+[/Option+] (which
                // type typographic quotes on a US Mac keyboard layout) are
                // intercepted here for cycling and can't be typed; any
                // other key falls through to dismissSuggestion() below and
                // then types normally.
                const cycleDir = lyricsCycleDirection(e);
                const cycled =
                  cycleDir === 1
                    ? !!overlayRef.current?.cycleNextCandidate()
                    : cycleDir === -1
                      ? !!overlayRef.current?.cyclePrevCandidate()
                      : false;

                const action = keydownAction(
                  {
                    key: e.key,
                    code: e.code,
                    altKey: e.altKey,
                    ctrlKey: e.ctrlKey,
                    metaKey: e.metaKey,
                    shiftKey: e.shiftKey,
                    isComposing: e.nativeEvent.isComposing,
                    keyCode: e.keyCode,
                  },
                  {
                    hasSuggestion: !!overlayRef.current?.hasSuggestion(),
                    cycled,
                    ghost: overlayRef.current?.caretGhostText() ?? "",
                    atLineEnd: isAtLineEnd(draft, selectionStart),
                    collapsed: selectionStart === selectionEnd,
                    rtl,
                  },
                );

                switch (action) {
                  case "ignore":
                  case "consume":
                    // R7 (#80): a matching keystroke is left to type
                    // natively — the resulting onChange above shrinks the
                    // ghost (or logs the accept, if that exhausts it).
                    return;
                  case "accept":
                    e.preventDefault();
                    overlayRef.current?.acceptSuggestion();
                    return;
                  case "cycle":
                    // S8 (R5 review leftover): the cycle itself already ran
                    // above (so the overlay has already applied the new
                    // candidate) — only a REAL cycle (2+ candidates)
                    // reaches this branch; a no-op attempt (single
                    // candidate/next_word) resolves to "ignore" instead,
                    // so it neither swallows the key nor dismisses the
                    // suggestion.
                    e.preventDefault();
                    return;
                  case "dismiss":
                    overlayRef.current?.dismissSuggestion();
                    return;
                  case "clear":
                    // Cursor movement / a non-editing chord / undo-redo:
                    // take the stale suggestion down without logging a
                    // dismissal.
                    overlayRef.current?.clearSuggestion();
                    return;
                }
              }}
            />
          </div>
          <div
            style={{
              padding: "6px 12px",
              fontSize: 10,
              color: "var(--text-3)",
              borderTop: "1px solid var(--line)",
              background: "var(--bg-1)",
              lineHeight: 1.8,
            }}
          >
            <b style={{ color: "var(--text-2)" }}>[Am]</b> chord above word
            &nbsp;&nbsp;·&nbsp;&nbsp;
            <b style={{ color: "var(--text-2)" }}>[Chorus]</b> section header
            (whole line) &nbsp;&nbsp;·&nbsp;&nbsp;
            <b style={{ color: "var(--text-2)" }}>(remark)</b> italic note
          </div>
        </div>
      ) : text ? (
        <LyricsView text={text} rtl={rtl} />
      ) : (
        <div
          style={{
            color: "var(--text-3)",
            textAlign: "center",
            padding: 32,
            fontSize: 12,
          }}
        >
          No lyrics yet — click ✎ Edit to add.
        </div>
      )}
    </div>
  );
}

export default forwardRef(LyricsTab);
