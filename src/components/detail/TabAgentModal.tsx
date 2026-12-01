import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import {
  AI_CONFIG_CHANGED_EVENT,
  getAIConfigFor,
  getAIConfigWithoutKey,
  setAIConfig,
} from "../../db/queries/ai";
import {
  generateTabStructure,
  chatWithTabAgent,
  resolveFeatureConfig,
} from "../../lib/ai";
import { traced } from "../../lib/ai-trace";
import { getActiveTraceStore } from "../../lib/ai-trace/runtime";
import { parseLyricsStructure } from "../../lib/lyrics-structure";
import {
  isCloudProvider,
  pickLocalProvider,
  resolveConsentConfirm,
  resolveTabAgentLoad,
  shouldStartWizardOnLocalConfigChange,
  switchToLocalAIConfig,
  tabAgentOnAIConfigChange,
} from "../../lib/lyrics-privacy";
import TabAgentCloudConsentModal from "../shared/TabAgentCloudConsentModal";
import type {
  Project,
  TabPart,
  Instrument,
  AIConfig,
  AIProvider,
} from "../../types";

interface Props {
  project: Project;
  onInsert: (parts: TabPart[]) => void;
  onClose: () => void;
}

type Step =
  | "loading"
  | "opted-out"
  | "no-config"
  | "load-error"
  | "needs-consent"
  | "confirm"
  | "section"
  | "instruments"
  | "chords"
  | "bars"
  | "timesig"
  | "style"
  | "preview"
  | "generating"
  | "error";

interface WizardState {
  sectionName: string;
  instruments: Instrument[];
  chords: string;
  bars: number;
  timeSignature: string;
  styleNote: string;
}

interface AgentMessage {
  role: "agent" | "user";
  text: string;
}

const INSTRUMENTS: Instrument[] = ["guitar", "bass", "drums"];

function Bubble({ msg }: { msg: AgentMessage }) {
  return (
    <div className={`agent-bubble ${msg.role}`}>
      {msg.role === "agent" && <span className="agent-avatar">✦</span>}
      <div className="agent-bubble-text">{msg.text}</div>
    </div>
  );
}

export default function TabAgentModal({ project, onInsert, onClose }: Props) {
  const [step, setStep] = useState<Step>("loading");
  const stepRef = useRef(step);
  stepRef.current = step;
  const [aiCfg, setAiCfg] = useState<AIConfig | null>(null);
  const [consentProvider, setConsentProvider] = useState<AIProvider | null>(
    null,
  );
  const [consentBaseUrl, setConsentBaseUrl] = useState("");
  const [consentBusy, setConsentBusy] = useState(false);
  const [messages, setMessages] = useState<AgentMessage[]>([]);
  const [wizard, setWizard] = useState<WizardState>({
    sectionName: "",
    instruments: ["guitar", "bass", "drums"],
    chords: "",
    bars: 8,
    timeSignature: project.timeSignature ?? "4/4",
    styleNote: "",
  });
  const [preview, setPreview] = useState<TabPart[]>([]);
  const [errorMsg, setErrorMsg] = useState("");
  const [lyricsHint, setLyricsHint] = useState<
    { name: string; chords: string }[]
  >([]);
  const [chatInput, setChatInput] = useState("");
  const [chatSending, setChatSending] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);
  // One AbortController per real mount: aborted on close/unmount so a
  // generate or chat call in flight doesn't keep running (or get traced as
  // "ok") after the user has already left. Created inside the effect, not
  // as the useRef initializer — React StrictMode mounts, cleans up, and
  // re-mounts the same component instance (same ref) during dev; a
  // controller built once outside the effect would already be aborted by
  // the first cleanup by the time the second mount's handlers read it.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;
    return () => controller.abort();
  }, []);

  const addAgent = (text: string) =>
    setMessages((m) => [...m, { role: "agent", text }]);
  const addUser = (text: string) =>
    setMessages((m) => [...m, { role: "user", text }]);

  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [messages, chatSending]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // While the consent modal is up, let it handle Esc via onDismiss —
      // it calls onClose itself, so handling it here too would double-fire.
      if (step === "needs-consent") return;
      if (e.key === "Escape") {
        // Consumed here; the app-level Esc (leave project view) must skip it.
        // Capture phase so this runs before App's bubble-phase window listener.
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handler, true);
    return () => window.removeEventListener("keydown", handler, true);
  }, [onClose, step]);

  // Begins the guided wizard once a usable AIConfig is in hand — called
  // from the initial mount load and from the consent modal's "Use cloud" /
  // "Switch to local" actions.
  const startWizard = () => {
    const sections = parseLyricsStructure(project.lyrics);
    setLyricsHint(sections);

    if (sections.length > 0) {
      addAgent(
        `Here is the song structure I identified:\n` +
          sections
            .map((s) => `• ${s.name}${s.chords ? ` — ${s.chords}` : ""}`)
            .join("\n") +
          `\n\nShall I proceed with creating the tab structure?`,
      );
      setStep("confirm");
    } else {
      addAgent(
        "Let's build a tab structure. What's the name of this section? (e.g. Verse, Chorus, Bridge)",
      );
      setStep("section");
    }
  };

  const applyResolvedConfig = (cfg: AIConfig) => {
    if (!cfg.apiKey && isCloudProvider(cfg.provider)) {
      setStep("no-config");
      return;
    }
    setAiCfg(cfg);
    startWizard();
  };

  // Mirrors LyricsAiOverlay.checkAndMaybeLoad: never read the keychain or
  // call the AI provider while opted out or lacking cloud consent.
  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      try {
        if (project.aiOptOut) {
          if (!cancelled) setStep("opted-out");
          return;
        }

        const cfgNoKey = await getAIConfigWithoutKey();
        if (cancelled) return;
        const decision = resolveTabAgentLoad(project, cfgNoKey);

        if (decision.kind === "opted_out") {
          if (!cancelled) setStep("opted-out");
          return;
        }
        if (decision.kind === "needs_consent") {
          if (!cancelled) {
            setConsentProvider(decision.provider);
            setConsentBaseUrl(cfgNoKey?.baseUrl ?? "");
            setStep("needs-consent");
          }
          return;
        }
        if (decision.kind === "no_config") {
          if (!cancelled) setStep("no-config");
          return;
        }
        if (!decision.readKeychain) {
          // Local providers need no API key — skip the keychain entirely.
          // (decision.kind === "ok" only when cfgNoKey is non-null.)
          if (!cancelled) {
            applyResolvedConfig(resolveFeatureConfig(cfgNoKey!, "tabAgent"));
          }
          return;
        }
        const cfg = await getAIConfigFor("tabAgent");
        if (cancelled) return;
        if (!cfg) {
          setStep("no-config");
          return;
        }
        applyResolvedConfig(cfg);
      } catch {
        // Never leave the modal stuck on "Analysing your project…".
        if (!cancelled) setStep("load-error");
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
    // Mount-only: the modal remounts on every open, and the cancelled flag
    // ignores late results after unmount, including StrictMode's double-invoke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // If Settings revokes Tab Agent consent (or switches provider) while this
  // modal is already open, drop the loaded config immediately so no further
  // cloud request can go out with a stale key.
  useEffect(() => {
    const onCfg = (e: Event) => {
      const next = (e as CustomEvent<AIConfig>).detail;
      const change = tabAgentOnAIConfigChange(project, next);
      if (change.action === "reconsent") {
        setAiCfg(null);
        setConsentProvider(change.provider);
        setConsentBaseUrl(next?.baseUrl ?? "");
        setStep("needs-consent");
        return;
      }
      if (change.action === "opted_out") {
        setAiCfg(null);
        setStep("opted-out");
        return;
      }
      if (change.action === "no_config") {
        setAiCfg(null);
        setStep("no-config");
        return;
      }
      if (change.action === "use_local") {
        const resolved = resolveFeatureConfig(next, "tabAgent");
        setAiCfg(resolved);
        // Only start the wizard from a pre-wizard step. Mid-wizard (e.g.
        // "section") must not post another greeting or reset the flow.
        if (shouldStartWizardOnLocalConfigChange(stepRef.current)) {
          startWizard();
        }
      }
    };
    window.addEventListener(AI_CONFIG_CHANGED_EVENT, onCfg);
    return () => window.removeEventListener(AI_CONFIG_CHANGED_EVENT, onCfg);
    // startWizard/project.lyrics are read from the render that subscribed;
    // the current step is read via stepRef. Resubscribing every render
    // would drop the listener unnecessarily.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  const handleConsentUseCloud = async () => {
    if (consentBusy || !consentProvider) return;
    setConsentBusy(true);
    try {
      const current = await getAIConfigWithoutKey();
      if (!current) {
        setStep("no-config");
        return;
      }
      // The provider may have changed (e.g. via Settings in another
      // window) while this dialog was open — bind consent to the provider
      // it actually showed, never to whatever is live now (#112 item 1).
      const decision = resolveConsentConfirm(consentProvider, current);
      if (decision.action === "reconsent") {
        setConsentProvider(decision.provider);
        setConsentBaseUrl(current.baseUrl ?? "");
        return;
      }
      if (decision.action === "use_local") {
        applyResolvedConfig(resolveFeatureConfig(current, "tabAgent"));
        setConsentProvider(null);
        return;
      }
      const next: AIConfig = {
        ...current,
        tabAgentCloudConsentAt: Date.now(),
        tabAgentCloudConsentProvider: decision.provider,
      };
      await setAIConfig(next);
      setConsentProvider(null);
      const cfg = await getAIConfigFor("tabAgent");
      if (!cfg) {
        setStep("no-config");
        return;
      }
      applyResolvedConfig(cfg);
    } catch {
      setStep("load-error");
    } finally {
      setConsentBusy(false);
    }
  };

  const handleConsentSwitchToLocal = async () => {
    if (consentBusy) return;
    setConsentBusy(true);
    try {
      const current = await getAIConfigWithoutKey();
      if (!current) {
        setStep("no-config");
        return;
      }
      const next = switchToLocalAIConfig(current);
      // setAIConfig broadcasts AI_CONFIG_CHANGED_EVENT synchronously
      // while step is still needs-consent, so the listener starts the
      // wizard and posts the opening message once. Do not start it here
      // or the greeting would appear twice.
      await setAIConfig(next);
      setConsentProvider(null);
    } catch {
      setStep("load-error");
    } finally {
      setConsentBusy(false);
    }
  };

  const goToInstruments = (sectionName: string, chords: string) => {
    const next = { ...wizard, sectionName, chords };
    setWizard(next);
    addUser(sectionName);
    addAgent(
      `Which instruments should I generate for this section? Toggle on or off below.`,
    );
    setStep("instruments");
  };

  const goToChords = () => {
    addUser(wizard.instruments.join(", "));
    if (wizard.chords) {
      addAgent(
        `I'll use the chords from your lyrics: ${wizard.chords}\n\nFeel free to edit them below, or confirm to continue.`,
      );
    } else {
      addAgent(`What's the chord progression? (e.g. Am – F – C – G)`);
    }
    setStep("chords");
  };

  const goToBars = (chords: string) => {
    setWizard((w) => ({ ...w, chords }));
    addUser(chords || "(none)");
    addAgent(`How many bars should this section be?`);
    setStep("bars");
  };

  const goToTimeSig = (bars: number) => {
    setWizard((w) => ({ ...w, bars }));
    addUser(`${bars} bars`);
    if (project.timeSignature) {
      addAgent(
        `Your project is set to ${project.timeSignature}. Confirm or change the time signature below.`,
      );
    } else {
      addAgent(`What's the time signature?`);
    }
    setStep("timesig");
  };

  const goToStyle = (timeSig: string) => {
    setWizard((w) => ({ ...w, timeSignature: timeSig }));
    addUser(timeSig);
    addAgent(
      `Any playing feel or style notes? (optional — e.g. "palm muted", "arpeggiated", "funk groove")\nLeave blank to skip.`,
    );
    setStep("style");
  };

  const goToPreview = (styleNote: string) => {
    const finalWizard = { ...wizard, styleNote };
    setWizard(finalWizard);
    addUser(styleNote || "(none)");

    const instList = finalWizard.instruments
      .map(
        (i) =>
          `${finalWizard.sectionName} ${i.charAt(0).toUpperCase() + i.slice(1)}`,
      )
      .join(", ");
    addAgent(
      `Ready to generate!\n\n` +
        `Section: ${finalWizard.sectionName}\n` +
        `Parts: ${instList}\n` +
        `Chords: ${finalWizard.chords || "(none)"}\n` +
        `Bars: ${finalWizard.bars} × ${finalWizard.timeSignature}` +
        (finalWizard.styleNote ? `\nStyle: ${finalWizard.styleNote}` : ""),
    );
    setStep("preview");
  };

  const handleGenerate = async () => {
    if (!aiCfg || project.aiOptOut) return;
    setStep("generating");
    addAgent("Generating your tab structure…");
    const signal = abortRef.current!.signal;
    try {
      const { store, salt } = await getActiveTraceStore();
      const result = await traced(
        {
          feature: "tab_agent",
          operation: "tab_structure",
          trigger: "manual",
          projectRef: project.id,
          store,
          salt,
        },
        (ctx) =>
          generateTabStructure(
            aiCfg,
            {
              sectionName: wizard.sectionName,
              instruments: wizard.instruments,
              chords: wizard.chords,
              bars: wizard.bars,
              timeSignature: wizard.timeSignature,
              styleNote: wizard.styleNote,
            },
            signal,
            { trace: ctx },
          ),
      );

      const parts: TabPart[] = result.parts.map((p) => ({
        id: crypto.randomUUID(),
        name: p.name,
        instrument: p.instrument,
        content: p.content,
      }));

      setPreview(parts);
      addAgent(`Done! Here's a preview of the generated structure.`);
      setStep("preview");
    } catch (e) {
      if (signal.aborted) return; // modal closed mid-request
      setErrorMsg(e instanceof Error ? e.message : String(e));
      setStep("error");
    }
  };

  const handleInsert = () => {
    onInsert(preview);
    onClose();
  };

  const sendFreeformMessage = async () => {
    const text = chatInput.trim();
    if (!text || !aiCfg || chatSending || project.aiOptOut) return;
    setChatInput("");
    addUser(text);
    setChatSending(true);
    try {
      const sectionCtx =
        lyricsHint.length > 0
          ? `\nProject sections:\n${lyricsHint.map((s) => `• ${s.name}${s.chords ? ` — ${s.chords}` : ""}`).join("\n")}`
          : "";
      const wizardCtx = wizard.sectionName
        ? `\nCurrent tab in progress: section="${wizard.sectionName}", instruments=${wizard.instruments.join(", ")}, chords="${wizard.chords}", bars=${wizard.bars}, time=${wizard.timeSignature}${wizard.styleNote ? `, style="${wizard.styleNote}"` : ""}`
        : "";
      const system = `You are a music tab structure assistant embedded in a DAW project manager.
When the user asks you to generate a tab, produce ASCII tablature following these rules exactly:
- Guitar (6 strings, high→low): e B G D A E — one string per line, bar lines with |
- Bass (4 strings, high→low): G D A E — one string per line, bar lines with |
- Drums: rows BD SN HH (add OH CY if useful), bar lines with |, dashes for empty beats
- Use ONLY dashes for empty beats — do NOT fill in any fret numbers
- Start each instrument block with // Section Instrument (e.g. // Verse Guitar)
- Include the chord progression as a comment: // chords: Am – F – C – G
- Use the exact chords, section name, number of bars, time signature, and style the user specifies

If the user asks a question rather than requesting generation, answer concisely.${sectionCtx}${wizardCtx}`;
      const history: { role: "user" | "assistant"; content: string }[] =
        messages.map((m) => ({
          role: m.role === "agent" ? "assistant" : "user",
          content: m.text,
        }));
      history.push({ role: "user", content: text });
      const signal = abortRef.current!.signal;
      const { store, salt } = await getActiveTraceStore();
      const reply = await traced(
        {
          feature: "tab_agent",
          operation: "tab_chat",
          trigger: "user_send",
          projectRef: project.id,
          store,
          salt,
        },
        (ctx) =>
          chatWithTabAgent(aiCfg, system, history, signal, { trace: ctx }),
      );
      if (signal.aborted) return; // modal closed mid-request
      addAgent(reply);
    } catch (e) {
      if (abortRef.current!.signal.aborted) return; // modal closed mid-request
      addAgent(`Error: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setChatSending(false);
    }
  };

  const hasStepControls =
    step !== "loading" &&
    step !== "opted-out" &&
    step !== "no-config" &&
    step !== "load-error" &&
    step !== "needs-consent" &&
    step !== "generating";
  const composeDisabled =
    step === "loading" ||
    step === "opted-out" ||
    step === "no-config" ||
    step === "load-error" ||
    step === "needs-consent" ||
    step === "generating";

  return createPortal(
    <div
      className="agent-overlay"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="agent-modal">
        {/* Header */}
        <div className="agent-header">
          <span className="agent-title">✦ Tab Structure Generator</span>
          <button
            onClick={onClose}
            style={{ color: "var(--text-3)", padding: "2px 6px" }}
          >
            ✕
          </button>
        </div>

        {/* Chat history */}
        <div className="agent-chat" ref={chatRef}>
          {step === "loading" && (
            <div className="agent-thinking">Analysing your project…</div>
          )}

          {step === "opted-out" && (
            <div className="agent-bubble agent">
              <span className="agent-avatar">✦</span>
              <div className="agent-bubble-text">
                AI off for this song. Turn it back on from the Lyrics tab to use
                the Tab Agent.
              </div>
            </div>
          )}

          {step === "needs-consent" && (
            <div className="agent-bubble agent">
              <span className="agent-avatar">✦</span>
              <div className="agent-bubble-text">
                The Tab Agent is set to use a cloud AI provider. Choose how to
                proceed in the dialog.
              </div>
            </div>
          )}

          {step === "no-config" && (
            <div className="agent-bubble agent">
              <span className="agent-avatar">✦</span>
              <div className="agent-bubble-text">
                No AI provider configured yet. Open{" "}
                <b>Settings → AI Assistant</b> to add your API key or local
                runner URL, then come back.
              </div>
            </div>
          )}

          {step === "load-error" && (
            <div className="agent-bubble agent">
              <span className="agent-avatar">✦</span>
              <div className="agent-bubble-text">
                Couldn't load AI settings. Open <b>Settings → AI Assistant</b>{" "}
                and try again.
              </div>
            </div>
          )}

          {messages.map((msg, i) => (
            <Bubble key={i} msg={msg} />
          ))}

          {(step === "generating" || chatSending) && (
            <div className="agent-thinking">
              {chatSending ? "Thinking…" : "Calling AI…"}
            </div>
          )}
        </div>

        {/* Step controls — guided shortcuts, changes per step */}
        {hasStepControls && (
          <div className="agent-input-area">
            {step === "confirm" && (
              <div style={{ display: "flex", gap: 8 }}>
                <button
                  className="tb-btn primary"
                  style={{ flex: 1, justifyContent: "center" }}
                  onClick={() => {
                    addUser("Yes, proceed");
                    addAgent("Which section would you like to start with?");
                    setStep("section");
                  }}
                >
                  Proceed →
                </button>
                <button
                  className="tb-btn"
                  onClick={() => {
                    addUser("Let me pick a different section");
                    addAgent(
                      "No problem — which section would you like to create tabs for?",
                    );
                    setStep("section");
                  }}
                >
                  Customize
                </button>
              </div>
            )}

            {step === "section" && (
              <SectionStep
                hints={lyricsHint}
                onConfirm={(name, chords) => goToInstruments(name, chords)}
              />
            )}

            {step === "instruments" && (
              <InstrumentsStep
                selected={wizard.instruments}
                onChange={(insts) =>
                  setWizard((w) => ({ ...w, instruments: insts }))
                }
                onConfirm={goToChords}
              />
            )}

            {step === "chords" && (
              <ChordsStep initial={wizard.chords} onConfirm={goToBars} />
            )}

            {step === "bars" && (
              <BarsStep initial={wizard.bars} onConfirm={goToTimeSig} />
            )}

            {step === "timesig" && (
              <TimeSigStep
                initial={wizard.timeSignature}
                onConfirm={goToStyle}
              />
            )}

            {step === "style" && <StyleStep onConfirm={goToPreview} />}

            {step === "preview" && preview.length === 0 && (
              <button
                className="tb-btn primary"
                style={{ width: "100%", justifyContent: "center" }}
                onClick={handleGenerate}
              >
                ✦ Generate structure
              </button>
            )}

            {step === "preview" && preview.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {preview.map((pt, i) => (
                  <div key={i} className="agent-preview-part">
                    <div className="agent-preview-label">{pt.name}</div>
                    <pre className="agent-preview-content">{pt.content}</pre>
                  </div>
                ))}
                <button
                  className="tb-btn primary"
                  style={{
                    width: "100%",
                    justifyContent: "center",
                    marginTop: 4,
                  }}
                  onClick={handleInsert}
                >
                  Insert into Tab
                </button>
              </div>
            )}

            {step === "error" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div
                  style={{
                    fontSize: 11,
                    color: "var(--red)",
                    background: "rgba(255,90,90,0.08)",
                    border: "1px solid rgba(255,90,90,0.3)",
                    borderRadius: 6,
                    padding: "8px 10px",
                  }}
                >
                  {errorMsg}
                </div>
                <button className="tb-btn" onClick={() => setStep("preview")}>
                  ← Try again
                </button>
              </div>
            )}
          </div>
        )}

        {/* Compose bar — always visible */}
        <div className="agent-compose">
          <input
            className="agent-text-input"
            placeholder="Ask anything… (e.g. 'add a bridge section with funk feel')"
            value={chatInput}
            disabled={chatSending || composeDisabled}
            onChange={(e) => setChatInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                sendFreeformMessage();
              }
            }}
          />
          <button
            className="agent-send-btn"
            disabled={!chatInput.trim() || chatSending || composeDisabled}
            onClick={sendFreeformMessage}
          >
            {chatSending ? "…" : "↑"}
          </button>
        </div>
      </div>

      {step === "needs-consent" && consentProvider && (
        <TabAgentCloudConsentModal
          provider={consentProvider}
          localProvider={pickLocalProvider(consentProvider)}
          localBaseUrl={consentBaseUrl}
          busy={consentBusy}
          onUseCloud={handleConsentUseCloud}
          onSwitchToLocal={handleConsentSwitchToLocal}
          onDismiss={onClose}
        />
      )}
    </div>,
    document.body,
  );
}

/* ── Step sub-components ── */

function SectionStep({
  hints,
  onConfirm,
}: {
  hints: { name: string; chords: string }[];
  onConfirm: (name: string, chords: string) => void;
}) {
  const [custom, setCustom] = useState("");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {hints.map((h) => (
        <button
          key={h.name}
          className="agent-choice-btn"
          onClick={() => onConfirm(h.name, h.chords)}
        >
          <span style={{ fontWeight: 600 }}>{h.name}</span>
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {h.chords && (
              <span style={{ color: "var(--text-3)", fontSize: 11 }}>
                {h.chords}
              </span>
            )}
            <span style={{ color: "var(--accent)", fontSize: 13 }}>→</span>
          </span>
        </button>
      ))}
      <div style={{ display: "flex", gap: 6 }}>
        <input
          className="agent-text-input"
          placeholder="Custom section name…"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && custom.trim())
              onConfirm(custom.trim(), "");
          }}
        />
        <button
          className="tb-btn primary"
          disabled={!custom.trim()}
          onClick={() => onConfirm(custom.trim(), "")}
        >
          →
        </button>
      </div>
    </div>
  );
}

function InstrumentsStep({
  selected,
  onChange,
  onConfirm,
}: {
  selected: Instrument[];
  onChange: (i: Instrument[]) => void;
  onConfirm: () => void;
}) {
  const toggle = (inst: Instrument) =>
    onChange(
      selected.includes(inst)
        ? selected.filter((i) => i !== inst)
        : [...selected, inst],
    );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 6 }}>
        {INSTRUMENTS.map((inst) => (
          <button
            key={inst}
            className="tb-btn"
            style={
              selected.includes(inst)
                ? {
                    background: "var(--accent)",
                    borderColor: "var(--accent)",
                    color: "#1a0a00",
                    fontWeight: 600,
                  }
                : {}
            }
            onClick={() => toggle(inst)}
          >
            {inst.charAt(0).toUpperCase() + inst.slice(1)}
          </button>
        ))}
      </div>
      <button
        className="tb-btn primary"
        disabled={selected.length === 0}
        style={{ alignSelf: "flex-start" }}
        onClick={onConfirm}
      >
        Confirm →
      </button>
    </div>
  );
}

function ChordsStep({
  initial,
  onConfirm,
}: {
  initial: string;
  onConfirm: (c: string) => void;
}) {
  const [val, setVal] = useState(initial);
  return (
    <div style={{ display: "flex", gap: 6 }}>
      <input
        className="agent-text-input"
        placeholder="e.g. Am – F – C – G"
        value={val}
        onChange={(e) => setVal(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") onConfirm(val.trim());
        }}
      />
      <button className="tb-btn primary" onClick={() => onConfirm(val.trim())}>
        →
      </button>
    </div>
  );
}

function BarsStep({
  initial,
  onConfirm,
}: {
  initial: number;
  onConfirm: (n: number) => void;
}) {
  const [raw, setRaw] = useState(String(initial));
  const OPTIONS = [4, 8, 12, 16];
  const parsed = parseInt(raw, 10);
  const valid = !Number.isNaN(parsed) && parsed >= 1 && parsed <= 64;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 6 }}>
        {OPTIONS.map((n) => (
          <button
            key={n}
            className="tb-btn"
            style={
              valid && parsed === n
                ? {
                    background: "var(--accent)",
                    borderColor: "var(--accent)",
                    color: "#1a0a00",
                    fontWeight: 600,
                  }
                : {}
            }
            onClick={() => setRaw(String(n))}
          >
            {n}
          </button>
        ))}
        <input
          type="number"
          min={1}
          max={64}
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
          style={{
            width: 56,
            background: "var(--bg-2)",
            border: "1px solid var(--line)",
            borderRadius: 4,
            padding: "4px 8px",
            fontSize: 12,
            color: "var(--text-0)",
            textAlign: "center",
          }}
        />
      </div>
      <button
        className="tb-btn primary"
        style={{ alignSelf: "flex-start" }}
        disabled={!valid}
        onClick={() => onConfirm(parsed)}
      >
        Confirm →
      </button>
    </div>
  );
}

function TimeSigStep({
  initial,
  onConfirm,
}: {
  initial: string;
  onConfirm: (s: string) => void;
}) {
  const [val, setVal] = useState(initial);
  const OPTIONS = ["4/4", "3/4", "6/8", "12/8", "5/4", "7/8"];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {OPTIONS.map((s) => (
          <button
            key={s}
            className="tb-btn"
            style={
              val === s
                ? {
                    background: "var(--accent)",
                    borderColor: "var(--accent)",
                    color: "#1a0a00",
                    fontWeight: 600,
                  }
                : {}
            }
            onClick={() => setVal(s)}
          >
            {s}
          </button>
        ))}
      </div>
      <button
        className="tb-btn primary"
        style={{ alignSelf: "flex-start" }}
        onClick={() => onConfirm(val)}
      >
        Confirm →
      </button>
    </div>
  );
}

function StyleStep({ onConfirm }: { onConfirm: (s: string) => void }) {
  const [val, setVal] = useState("");
  const SUGGESTIONS = [
    "palm muted",
    "arpeggiated",
    "strummed",
    "funk groove",
    "fingerpicked",
  ];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {SUGGESTIONS.map((s) => (
          <button
            key={s}
            className="tb-btn"
            style={
              val === s
                ? { background: "var(--bg-3)", color: "var(--text-0)" }
                : {}
            }
            onClick={() => setVal((v) => (v === s ? "" : s))}
          >
            {s}
          </button>
        ))}
      </div>
      <div style={{ display: "flex", gap: 6 }}>
        <input
          className="agent-text-input"
          placeholder="Custom style note… (optional)"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") onConfirm(val.trim());
          }}
        />
        <button
          className="tb-btn primary"
          onClick={() => onConfirm(val.trim())}
        >
          →
        </button>
      </div>
    </div>
  );
}
