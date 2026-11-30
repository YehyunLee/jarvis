import React, { useRef, useState, useEffect, useCallback, useMemo } from "react";
import "./App.scss";
import "./styles/jarvis-hud.scss";
import ARScene, { ARSceneHandles } from "./components/ar-scene/ARScene";
import { ToolExecutor } from "./components/tool-executor/ToolExecutor";
import { ToolCall } from "./lib/tool-buffer";
import { agentWSClient } from "./lib/agent-ws-client";
import { StatusOrb } from "./components/status-orb/StatusOrb";
import { VoiceAgentProvider } from "./contexts/VoiceAgentContext";
import { AgentCatalogProvider, agentCaptionTag, useAgentCatalog } from "./lib/agent-soul";
import {
  hasVoiceCredentials,
  readVoiceCredentials,
  readVoiceProvider,
  writeVoiceCredentials,
  writeVoiceProvider,
  type VoiceCredentials,
  type VoiceProviderId,
} from "./lib/voice-providers";
import {
  clearHudChrome,
  getHudChrome,
  hudAgentLog,
  setHudChrome,
  updateGauges,
  updateSensor,
} from "./lib/hud-bus";
import {
  useAcquisitionPanel,
  useBiometricsPanel,
  useGaugePanel,
  useHudChrome,
  usePerceptionPanel,
  useSensorPanel,
  useSpeechCaption,
  useSystemReadout,
} from "./hooks/use-hud-panels";
import { HudSpeechCaption } from "./components/hud-speech-caption/HudSpeechCaption";
import { HudDetectionBoxes } from "./components/hud-detection-boxes/HudDetectionBoxes";
import { HudAcquisition } from "./components/hud-acquisition/HudAcquisition";
import { HudSystemReadout } from "./components/hud-system-readout/HudSystemReadout";
import { HudDraggable } from "./components/hud-draggable/HudDraggable";
import {
  startFocusTracker,
  stopFocusTracker,
} from "./lib/vision/focus-tracker";
import { JarvisShell } from "./components/shell/JarvisShell";

// ─── Error Boundary ───────────────────────────────────────────────────────────

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ color: "#ff4444", padding: 40, fontFamily: "monospace" }}>
          <h2>Runtime error</h2>
          <pre>{this.state.error.message}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}

function WsIndicator() {
  const [connected, setConnected] = useState(agentWSClient.isConnected());

  useEffect(() => {
    const id = setInterval(() => setConnected(agentWSClient.isConnected()), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: "0.75rem",
        color: connected ? "#00ffea" : "#ff4444",
        fontFamily: "monospace",
      }}
    >
      <div
        style={{
          width: 8,
          height: 8,
          borderRadius: "50%",
          background: connected ? "#00ffea" : "#ff4444",
          boxShadow: connected ? "0 0 6px #00ffea" : "0 0 6px #ff4444",
        }}
      />
      {connected ? "BACKEND CONNECTED" : "CONNECTING…"}
    </div>
  );
}

function LandingScreen({ onStart }: { onStart: () => void }) {
  return (
    <div
      onClick={onStart}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 10,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        background: "radial-gradient(ellipse at 50% 30%, #1a0033 0%, #0f0020 70%, #000 100%)",
        overflow: "hidden",
        cursor: "pointer",
      }}
    >
      <h1
        style={{
          fontFamily: 'Orbitron, "Space Mono", monospace',
          fontWeight: 900,
          fontSize: "clamp(1.6rem, 5vw, 2.8rem)",
          color: "#00fff7",
          textShadow: "0 0 16px #00fff7, 0 0 32px #ff00ea",
          letterSpacing: "0.08em",
          marginBottom: 16,
          textAlign: "center",
          position: "relative",
          zIndex: 2,
          pointerEvents: "none",
        }}
      >
        {agentCaptionTag()}{" "}
        <span style={{ color: "#ff00ea", textShadow: "0 0 16px #00fff7, 0 0 32px #ff00ea" }}>
          AR ASSISTANT
        </span>
      </h1>

      <p
        style={{
          fontFamily: "monospace",
          fontSize: "0.8rem",
          color: "rgba(0,255,247,0.75)",
          marginBottom: 28,
          textAlign: "center",
          maxWidth: 420,
          lineHeight: 1.5,
          zIndex: 2,
          position: "relative",
          pointerEvents: "none",
        }}
      >
        One camera setup — phone, desktop, and smart TV browsers.
      </p>

      <div style={{ position: "relative", zIndex: 2, marginBottom: 40, pointerEvents: "none" }}>
        <WsIndicator />
      </div>

      <button
        onClick={onStart}
        style={{
          position: "relative",
          zIndex: 2,
          padding: "14px 48px",
          background: "transparent",
          border: "2px solid #00fff7",
          borderRadius: 8,
          color: "#00fff7",
          fontFamily: 'Orbitron, "Space Mono", monospace',
          fontWeight: 700,
          fontSize: "1rem",
          letterSpacing: "0.12em",
          cursor: "pointer",
          boxShadow: "0 0 24px #00fff7, inset 0 0 12px rgba(0,255,247,0.1)",
          textShadow: "0 0 8px #00fff7",
        }}
      >
        START
      </button>
    </div>
  );
}

function CameraMinimap({ stream, visible }: { stream: MediaStream | null; visible: boolean }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  // Keep the <video> mounted so toggling visibility reattaches cleanly
  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    if (el.srcObject !== stream) {
      el.srcObject = stream;
    }
    if (stream && visible) {
      el.play().catch(() => {
        /* autoplay can reject until a gesture; ignore */
      });
    }
  }, [stream, visible]);

  if (!stream) return null;

  return (
    <div
      className="hud-float-layer"
      style={{ display: visible ? "block" : "none" }}
      aria-hidden={!visible}
    >
      <HudDraggable id="minimap" defaultPos={{ x: 72, y: 72 }}>
        <div className="jarvis-minimap">
          <div className="jarvis-minimap-frame" aria-hidden>
            <span className="tl" />
            <span className="tr" />
            <span className="bl" />
            <span className="br" />
          </div>
          <div className="jarvis-minimap-label">EGO · RGB</div>
          <video ref={videoRef} autoPlay playsInline muted />
        </div>
      </HudDraggable>
    </div>
  );
}

type ActiveHUDProps = {
  onOpenConfig: () => void;
  provider: VoiceProviderId;
  credentials: VoiceCredentials;
  hasCredentials: boolean;
  onProviderChange: (id: VoiceProviderId) => void;
  onCredentialsChange: (creds: VoiceCredentials) => void;
  cameraStream: MediaStream | null;
};

function ActiveHUD({
  onOpenConfig,
  provider,
  credentials,
  hasCredentials,
  onProviderChange,
  onCredentialsChange,
  cameraStream,
}: ActiveHUDProps) {
  const ticks = useMemo(
    () => Array.from({ length: 11 }, (_, i) => 8 + i * 8),
    []
  );
  const chrome = useHudChrome();
  const { state: perception } = usePerceptionPanel();
  const { state: acquisition } = useAcquisitionPanel();
  const { state: sensor } = useSensorPanel();
  const { state: gauges } = useGaugePanel();
  const { state: biometrics } = useBiometricsPanel();
  const systemReadout = useSystemReadout();
  const speechCaption = useSpeechCaption();
  const locked =
    biometrics.faces > 0 ||
    acquisition.match === "LOCK" ||
    perception.track === "LOCK";

  const candidates = useMemo(() => {
    if (biometrics.faces <= 0) {
      return [
        { id: "SCAN…", score: "—", active: false },
        { id: "NO SUBJ", score: "0.00", active: false },
      ];
    }
    // only what the recogniser actually reported — no invented runners-up
    return [
      {
        id: biometrics.faceId,
        score: biometrics.confidence != null ? biometrics.confidence.toFixed(2) : "—",
        active: true,
      },
    ];
  }, [biometrics.faces, biometrics.faceId, biometrics.confidence]);

  // Side rails = this machine's real memory / CPU, polled only while they're shown
  useEffect(() => {
    if (!chrome.gauges) return;
    let alive = true;
    const poll = async () => {
      try {
        const r = await fetch("/host/metrics").then((x) => x.json());
        const m = r?.metrics;
        if (!alive || !m) return;
        updateGauges({
          memPct: 100 - m.memory.percent, // rail runs top → bottom; marker high = busy
          cpuPct: 100 - m.cpu.percent,
          memLabel: `MEM ${Math.round(m.memory.percent)}%`,
          cpuLabel: `CPU ${Math.round(m.cpu.percent)}%`,
        });
      } catch {
        if (alive) updateGauges({ memLabel: "MEM —", cpuLabel: "CPU —" });
      }
    };
    void poll();
    const id = setInterval(poll, 4000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [chrome.gauges]);

  // Face detector → crosshair only (no mesh overlay)
  useEffect(() => {
    if (!cameraStream) {
      stopFocusTracker();
      return;
    }
    let cancelled = false;
    startFocusTracker(cameraStream).catch((err) => {
      if (!cancelled) console.warn("[focus]", err);
    });
    return () => {
      cancelled = true;
      stopFocusTracker();
    };
  }, [cameraStream]);

  // Agent panels/logs stay closed until the user asks — never inherit stale chrome
  useEffect(() => {
    clearHudChrome();
  }, []);

  // B = toggle detection boxes mode
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) {
        return;
      }
      if (e.key === "b" || e.key === "B") {
        e.preventDefault();
        const next = !getHudChrome().boxes;
        setHudChrome({ boxes: next });
        hudAgentLog(next ? "BOXES · ON" : "BOXES · OFF", "sys");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    updateSensor(
      {
        sensor: chrome.minimap ? "RGB · PIP" : "RGB",
        keys: hasCredentials ? "ARMED" : "NEED",
      },
      { surface: false }
    );
  }, [chrome.minimap, hasCredentials]);

  return (
    <div
      className={`jarvis-hud ${locked ? "locked" : ""} ${
        chrome.threat ? "threat" : ""
      }`}
    >
      <div className="jarvis-hud-atmosphere" aria-hidden />
      <div className="jarvis-hud-grid" aria-hidden />

      <div className="jarvis-hud-corners" aria-hidden>
        <span className="tl" />
        <span className="tr" />
        <span className="bl" />
        <span className="br" />
      </div>

      <HudDraggable id="compass" defaultPos={{ x: 28, y: 2 }} className="hud-drag-compass">
        <div className="jarvis-hud-compass" aria-hidden={false}>
          <div className="ticks">
            {Array.from({ length: 41 }, (_, i) => (
              <i key={i} />
            ))}
          </div>
          <span className="needle">
            {chrome.threat ? "THREAT · HDG" : "HDG 000 · STAB"}
            {locked ? " · LOCK" : ""}
          </span>
        </div>
      </HudDraggable>

      {chrome.perception && (
        <HudDraggable id="perception" defaultPos={{ x: 2, y: 8 }}>
          <div className="jarvis-hud-perception show">
            <div className="ph-rule">
              <i />
              <i />
              <i />
            </div>
            <div className="ph-title">PERCEPTION</div>
            <div className="ph-row">
              <span>MODE</span>
              <strong>{perception.mode}</strong>
            </div>
            <div className="ph-row">
              <span>PIPELINE</span>
              <strong>{perception.pipeline}</strong>
            </div>
            <div className="ph-row">
              <span>FPS</span>
              <strong>{perception.fps || "—"}</strong>
            </div>
            <div className={`ph-row ${perception.track === "IDLE" ? "warn" : ""}`}>
              <span>TRACK</span>
              <strong>{perception.track}</strong>
            </div>
            <div className="ph-row">
              <span>FACES</span>
              <strong>{perception.faces}</strong>
            </div>
            <div className="ph-row">
              <span>EXPR</span>
              <strong>{perception.expression}</strong>
            </div>
            <div className="ph-row">
              <span>POSE</span>
              <strong>{perception.pose}</strong>
            </div>
          </div>
        </HudDraggable>
      )}

      {chrome.biometrics && biometrics.faces > 0 && (
        <HudDraggable id="biometrics" defaultPos={{ x: 38, y: 10 }}>
          <div className="jarvis-hud-bio show">
            <div className="bio-title">BIOMETRIC</div>
            <div>
              ID <strong>{biometrics.faceId}</strong>
            </div>
            <div>
              EXPR <strong>{biometrics.expression}</strong>
            </div>
            <div>
              POSE <strong>{biometrics.pose}</strong>
            </div>
            <div>
              CONF{" "}
              <strong>
                {biometrics.confidence != null
                  ? biometrics.confidence.toFixed(2)
                  : "—"}
              </strong>
            </div>
          </div>
        </HudDraggable>
      )}

      {chrome.acquisition && (
        <HudDraggable id="acquisition" defaultPos={{ x: 72, y: 8 }}>
          <HudAcquisition
            visible
            scanMode={acquisition.scanMode}
            sizeNote={acquisition.sizeNote}
            fitProb={acquisition.fitProb}
            priority={acquisition.priority}
            match={acquisition.match}
            candidates={candidates}
          />
        </HudDraggable>
      )}

      {systemReadout.visible && (
        <HudDraggable id="system-tl" defaultPos={{ x: 2.5, y: 7 }}>
          <HudSystemReadout state={systemReadout} />
        </HudDraggable>
      )}

      {chrome.gauges && (
        <>
          <HudDraggable id="gauge-left" defaultPos={{ x: 1, y: 28 }}>
            <div className="jarvis-hud-gauge left show">
              <div className="rail" />
              {ticks.map((t) => (
                <span key={t} className="tick" style={{ top: `${t}%` }} />
              ))}
              {gauges.updatedAt > 0 && <span className="marker" style={{ top: `${gauges.memPct}%` }} />}
              <span className="readout">{gauges.memLabel}</span>
            </div>
          </HudDraggable>
          <HudDraggable id="gauge-right" defaultPos={{ x: 92, y: 28 }}>
            <div className="jarvis-hud-gauge right show">
              <div className="rail" />
              {ticks.map((t) => (
                <span key={t} className="tick" style={{ top: `${t}%` }} />
              ))}
              {gauges.updatedAt > 0 && <span className="marker" style={{ top: `${gauges.cpuPct}%` }} />}
              <span className="readout">{gauges.cpuLabel}</span>
            </div>
          </HudDraggable>
        </>
      )}

      {/* Caption / speaking status — HUD home only (stage parks on other pages) */}
      <HudSpeechCaption state={speechCaption} />

      {/* YOLO / face boxes — B toggles chrome.boxes */}
      {cameraStream && chrome.boxes && <HudDetectionBoxes />}

      {chrome.sensor && (
        <HudDraggable id="sensor" defaultPos={{ x: 72, y: 68 }}>
          <div className="jarvis-hud-feed show">
            <div>
              SENSOR <strong>{sensor.sensor}</strong>
            </div>
            <div>
              KEYS <strong>{sensor.keys}</strong>
            </div>
            {sensor.latencyMs != null && (
              <div>
                LAT <strong>{sensor.latencyMs}ms</strong>
              </div>
            )}
          </div>
        </HudDraggable>
      )}

      <StatusOrb
        onOpenConfig={onOpenConfig}
        provider={provider}
        credentials={credentials}
        hasCredentials={hasCredentials}
        onProviderChange={onProviderChange}
        onCredentialsChange={onCredentialsChange}
      />
    </div>
  );
}

function ARComponent({
  provider,
  onProviderChange,
  credentials,
  onCredentialsChange,
}: {
  provider: VoiceProviderId;
  onProviderChange: (id: VoiceProviderId) => void;
  credentials: VoiceCredentials;
  onCredentialsChange: (creds: VoiceCredentials) => void;
}) {
  const arSceneRef = useRef<ARSceneHandles>(null);
  const [started, setStarted] = useState(false);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [settingsTick, setSettingsTick] = useState(0);
  const chrome = useHudChrome();
  const hasCredentials = hasVoiceCredentials(provider, credentials);

  const handleToolCall = (toolCall: ToolCall) => {
    console.log("[ARComponent] tool call:", toolCall);
  };

  /** Open settings overlay — never tear down the HUD / camera */
  const openSettings = () => setSettingsTick((n) => n + 1);

  return (
    <>
      <ToolExecutor onToolCall={handleToolCall} />
      {!started ? (
        <LandingScreen
          onStart={() => {
            // Prime mic in the click gesture so browser wake-word can arm
            void navigator.mediaDevices
              ?.getUserMedia({ audio: true, video: false })
              .then((s) => s.getTracks().forEach((t) => t.stop()))
              .catch(() => {
                /* wake-word will re-request */
              });
            setStarted(true);
          }}
        />
      ) : (
        <JarvisShell
          cameraStream={cameraStream}
          provider={provider}
          credentials={credentials}
          onProviderChange={onProviderChange}
          onCredentialsChange={onCredentialsChange}
          openSettingsRequest={settingsTick}
        >
          <ARScene
            ref={arSceneRef}
            aimVisible={false}
            onSessionStart={() => {}}
            onSessionEnd={() => {
              setCameraStream(null);
              setTimeout(() => window.location.reload(), 100);
            }}
            onCameraStream={setCameraStream}
          />
          <ActiveHUD
            onOpenConfig={openSettings}
            provider={provider}
            credentials={credentials}
            hasCredentials={hasCredentials}
            onProviderChange={onProviderChange}
            onCredentialsChange={onCredentialsChange}
            cameraStream={cameraStream}
          />
          <CameraMinimap stream={cameraStream} visible={chrome.minimap} />
        </JarvisShell>
      )}
    </>
  );
}

function AppWithVoice() {
  const { ready, activeId } = useAgentCatalog();
  const [provider, setProvider] = useState<VoiceProviderId>(readVoiceProvider);
  const [credentials, setCredentials] = useState<VoiceCredentials>({});

  // Credentials/agent id live in JSON — only available after catalog load
  useEffect(() => {
    if (!ready) return;
    const id = readVoiceProvider();
    setProvider(id);
    setCredentials(readVoiceCredentials(id));
  }, [ready, activeId]);

  const onProviderChange = useCallback((id: VoiceProviderId) => {
    writeVoiceProvider(id);
    setProvider(id);
    setCredentials(readVoiceCredentials(id));
  }, []);

  const onCredentialsChange = useCallback(
    (creds: VoiceCredentials) => {
      writeVoiceCredentials(provider, creds);
      setCredentials({ ...creds });
    },
    [provider]
  );

  return (
    <VoiceAgentProvider provider={provider} credentials={credentials}>
      <ARComponent
        provider={provider}
        onProviderChange={onProviderChange}
        credentials={credentials}
        onCredentialsChange={onCredentialsChange}
      />
    </VoiceAgentProvider>
  );
}

function App() {
  return (
    <div className="App">
      <ErrorBoundary>
        <AgentCatalogProvider>
          <AppWithVoice />
        </AgentCatalogProvider>
      </ErrorBoundary>
    </div>
  );
}

export default App;
