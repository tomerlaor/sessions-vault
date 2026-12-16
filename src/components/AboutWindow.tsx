import { useEffect, useState, useCallback } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import "./AboutWindow.css";

interface Props {
  onClose: () => void;
}

export function AboutWindow({ onClose }: Props) {
  const [version, setVersion] = useState("...");

  useEffect(() => {
    getVersion()
      .then(setVersion)
      .catch(() => setVersion("unknown"));
  }, []);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    },
    [onClose],
  );

  useEffect(() => {
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown]);

  return (
    <div className="about-overlay" onClick={onClose}>
      <div
        className="about-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="about-tracks" aria-hidden="true">
          <div className="about-track" style={{ width: "78%" }} />
          <div className="about-track" style={{ width: "44%" }} />
          <div className="about-track" style={{ width: "63%" }} />
          <div className="about-track" style={{ width: "29%" }} />
          <div className="about-track" style={{ width: "71%" }} />
          <div className="about-track" style={{ width: "50%" }} />
        </div>

        <div className="about-content">
          <svg
            className="about-icon"
            width="48"
            height="48"
            viewBox="106 106 812 812"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
            aria-hidden="true"
          >
            <path
              d="
      M 212.00 566.60
      C 237.70 549.74  267.81 477.20  290.00 482.60
      C 313.81 488.40  334.82 617.91  350.00 600.20
      C 370.82 575.91  372.94 346.20  398.00 356.60
      C 426.94 368.60  474.00 667.40  512.00 667.40
      C 550.00 667.40  597.06 368.60  626.00 356.60
      C 651.06 346.20  653.18 575.91  674.00 600.20
      C 689.18 617.91  710.19 488.40  734.00 482.60
      C 756.19 477.20  786.30 549.74  812.00 566.60"
              stroke="#F2EDE4"
              strokeWidth="52"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>

          <h1 id="about-title" className="about-name">
            Sesh<span>Ki</span>
          </h1>

          <p className="about-version">v{version} · Apache 2.0</p>

          <div className="about-links">
            <button
              className="about-link"
              onClick={() =>
                openUrl("https://www.apache.org/licenses/LICENSE-2.0").catch(
                  console.error,
                )
              }
            >
              License ↗
            </button>
            <button
              className="about-link"
              onClick={() =>
                openUrl("https://github.com/tomerlaor/sessions-vault").catch(
                  console.error,
                )
              }
            >
              GitHub ↗
            </button>
          </div>

          <p className="about-built">Built with Tauri · React · Rust</p>
          <p className="about-copy">© 2026 Tomer Laor</p>
        </div>
      </div>
    </div>
  );
}
