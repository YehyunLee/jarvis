/**
 * Terminator T-800 style acquisition display.
 * Closed by default — only mounts when chrome.acquisition is on.
 */

import "./hud-acquisition.scss";

export type AcquisitionCandidate = {
  id: string;
  score: string;
  active: boolean;
};

export type HudAcquisitionProps = {
  visible: boolean;
  scanMode: string;
  sizeNote: string;
  fitProb: number | null;
  priority: string;
  defense: string;
  match: string;
  candidates: AcquisitionCandidate[];
};

const ANALYSIS_LINES = [
  "ANALYSIS · STRUCTURE",
  "MASS DENSITY · CALC",
  "MATERIAL · ORGANIC",
  "THREAT INDEX · EVAL",
  "LOCOMOTION · BIPED",
  "TARGETING SOLUTION",
];

export function HudAcquisition({
  visible,
  scanMode,
  sizeNote,
  fitProb,
  priority,
  defense,
  match,
  candidates,
}: HudAcquisitionProps) {
  if (!visible) return null;

  const locked = match === "LOCK" || match === "MATCH";
  const conf =
    fitProb != null ? `${(fitProb * 100) | 0}.${((fitProb * 1000) | 0) % 10}` : "—";

  return (
    <aside
      className={`hud-t800-acquire ${locked ? "locked" : ""}`}
      aria-label="Terminator acquisition"
    >
      <header className="t800-head">
        <span className="t800-brand">CYBERDYNE SYSTEMS</span>
        <span className="t800-mode">T-800 · VISION</span>
      </header>

      <div className="t800-schematic" aria-hidden>
        <svg viewBox="0 0 120 160" className="t800-wire">
          {/* Wireframe humanoid — Terminator analysis silhouette */}
          <ellipse cx="60" cy="22" rx="14" ry="16" />
          <line x1="60" y1="38" x2="60" y2="88" />
          <line x1="60" y1="52" x2="28" y2="78" />
          <line x1="60" y1="52" x2="92" y2="78" />
          <line x1="60" y1="88" x2="36" y2="138" />
          <line x1="60" y1="88" x2="84" y2="138" />
          <circle cx="60" cy="22" r="3" className="t800-eye" />
          <path d="M46 18 L74 18 M48 28 L72 28" className="t800-scan" />
          {[0, 1, 2, 3, 4].map((i) => (
            <line
              key={i}
              className="t800-grid"
              x1="12"
              y1={48 + i * 18}
              x2="108"
              y2={48 + i * 18}
            />
          ))}
        </svg>
        <div className="t800-brackets">
          <i className="tl" />
          <i className="tr" />
          <i className="bl" />
          <i className="br" />
        </div>
        <div className="t800-scanline" />
      </div>

      <div className="t800-readout">
        <div className="t800-row">
          <em>SCAN</em>
          <strong>{scanMode}</strong>
        </div>
        <div className="t800-row">
          <em>SUBJ</em>
          <strong>{sizeNote}</strong>
        </div>
        <div className="t800-row">
          <em>FIT</em>
          <strong>{conf}%</strong>
        </div>
        <div className="t800-row">
          <em>PRI</em>
          <strong>{priority}</strong>
        </div>
        <div className="t800-row">
          <em>DEF</em>
          <strong>{defense}</strong>
        </div>
      </div>

      <div className="t800-scroll" aria-hidden>
        {[...ANALYSIS_LINES, ...ANALYSIS_LINES].map((line, i) => (
          <span key={`${line}-${i}`}>{line}</span>
        ))}
      </div>

      <div className={`t800-match ${locked ? "on" : ""}`}>{match}</div>

      <div className="t800-cands">
        <div className="t800-cands-label">POSSIBLE MATCH</div>
        {candidates.map((c) => (
          <div key={c.id} className={`t800-cand ${c.active ? "active" : ""}`}>
            <span>{c.id}</span>
            <em>{c.score}</em>
          </div>
        ))}
      </div>
    </aside>
  );
}
