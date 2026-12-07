import {
  useState,
  useMemo,
  useRef,
  useEffect,
  useImperativeHandle,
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
import { keydownAction, lyricsCycleDirection } from "../../../lib/lyrics-ai";
import type { Project, AIConfig, LyricSuggestionMode } from "../../../types";
import LyricsAiOverlay, { type LyricsAiOverlayHandle } from "./LyricsAiOverlay";

interface Props {
  project: Project;
  onUpdate: (field: string, value: unknown) => void;
  onSaveStateChange?: (state: SaveState) => void;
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
  { project: p, onUpdate, onSaveStateChange }: Props,
  ref: React.Ref<LyricsTabHandle>,
) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("clean");
  const [rtlOverride, setRtlOverride] = useState<boolean | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const overlayRef = useRef<LyricsAiOverlayHandle>(null);
  const [selectionStart, setSelectionStart] = useState(0);
  const [selectionEnd, setSelectionEnd] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [contextDraft, setContextDraft] = useState(p.lyricsContext ?? "");
  const [aiConfig, setAiConfig] = useState<AIConfig | null>(null);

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

  const handleOverlayInsert = (
    suggestion: string,
    mode: LyricSuggestionMode,
  ) => {
    const ta = textareaRef.current;
    const lineEnd = draft.indexOf("\n", selectionStart);
    const insertAt = lineEnd === -1 ? draft.length : lineEnd;
    let next: string;
    if (mode === "completion" || mode === "next_word") {
      next =
        draft.slice(0, selectionStart) +
        suggestion +
        draft.slice(selectionStart);
    } else if (mode === "alternative") {
      next =
        draft.slice(0, selectionStart) + suggestion + draft.slice(selectionEnd);
    } else {
      // next_line: insert after current line
      next =
        draft.slice(0, insertAt) + "\n" + suggestion + draft.slice(insertAt);
    }
    commitDraft(next);
    if (ta) {
      requestAnimationFrame(() => {
        const newCursor =
          mode === "next_line"
            ? insertAt + 1 + suggestion.length
            : selectionStart + suggestion.length;
        ta.focus();
        ta.setSelectionRange(newCursor, newCursor);
      });
    }
  };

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
              project={p}
              onInsert={handleOverlayInsert}
            />
            <textarea
              ref={textareaRef}
              className="description-input"
              dir={rtl ? "rtl" : "ltr"}
              style={{
                border: "none",
                borderRadius: 0,
                minHeight: 240,
                flex: 1,
                background: "transparent",
                textAlign: rtl ? "right" : "left",
                position: "relative",
                zIndex: 1,
              }}
              value={draft}
              onChange={(e) => commitDraft(e.target.value)}
              onBlur={() => autosaveRef.current.flush()}
              onSelect={(e) => {
                setSelectionStart(e.currentTarget.selectionStart);
                setSelectionEnd(e.currentTarget.selectionEnd);
              }}
              onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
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

                const action = keydownAction(e, {
                  hasSuggestion: !!overlayRef.current?.hasSuggestion(),
                  cycled,
                });

                switch (action) {
                  case "ignore":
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
                    // Cursor movement / a non-editing chord: take the stale
                    // suggestion down without logging a dismissal.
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
