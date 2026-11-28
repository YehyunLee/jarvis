import React, { useRef, useState, useEffect, useCallback } from "react";
import "./App.scss";
import ARScene, { ARSceneHandles } from "./components/ar-scene/ARScene";
import { ToolExecutor } from "./components/tool-executor/ToolExecutor";
import { ToolCall } from "./lib/tool-buffer";
import { agentWSClient } from "./lib/agent-ws-client";
import { StatusOrb } from "./components/status-orb/StatusOrb";
import { AgentConfigPanel } from "./components/agent-config/AgentConfigPanel";
import { VoiceAgentProvider } from "./contexts/VoiceAgentContext";
import {
  hasVoiceCredentials,
  readVoiceCredentials,
  readVoiceProvider,
  writeVoiceCredentials,
  writeVoiceProvider,
  type VoiceCredentials,
  type VoiceProviderId,
} from "./lib/voice-providers";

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
        JARVIS{" "}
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
      className="main-app-area"
      style={{
        position: "absolute",
        bottom: 20,
        right: 20,
        zIndex: 25,
        width: 220,
        height: 165,
        border: "2px solid #00FFEA",
        borderRadius: 16,
        overflow: "hidden",
        boxShadow: "0 0 16px #00FFEA",
        pointerEvents: "none",
        display: visible ? "block" : "none",
      }}
    >
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        style={{
          width: "100%",
          height: "100%",
          objectFit: "cover",
          borderRadius: 14,
        }}
      />
    </div>
  );
}

type ActiveHUDProps = {
  aimOn: boolean;
  onToggleAim: () => void;
  minimapOn: boolean;
  onToggleMinimap: () => void;
  configOpen: boolean;
  onToggleConfig: () => void;
  provider: VoiceProviderId;
  hasCredentials: boolean;
};

function ActiveHUD({
  aimOn,
  onToggleAim,
  minimapOn,
  onToggleMinimap,
  configOpen,
  onToggleConfig,
  provider,
  hasCredentials,
}: ActiveHUDProps) {
  const [connected, setConnected] = useState(agentWSClient.isConnected());

  useEffect(() => {
    const id = setInterval(() => setConnected(agentWSClient.isConnected()), 1000);
    return () => clearInterval(id);
  }, []);

  return (
    <div
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 20,
        pointerEvents: "none",
        fontFamily: 'Orbitron, "Space Mono", monospace',
      }}
    >
      <div
        style={{
          position: "absolute",
          top: 24,
          left: 28,
          display: "flex",
          flexDirection: "column",
          gap: 6,
        }}
      >
        <div
          style={{
            fontSize: "0.7rem",
            letterSpacing: "0.2em",
            color: "#00ffea",
            textShadow: "0 0 8px #00ffea",
            opacity: 0.85,
          }}
        >
          JARVIS <span style={{ color: "#ff00ea" }}>AR</span>
        </div>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: "0.55rem",
            letterSpacing: "0.1em",
            color: connected ? "#00ffea" : "#ff4444",
          }}
        >
          <div
            style={{
              width: 8,
              height: 8,
              borderRadius: "50%",
              background: connected ? "#00ffea" : "#ff4444",
              boxShadow: `0 0 8px ${connected ? "#00ffea" : "#ff4444"}`,
            }}
          />
          {connected ? "AGENT CONNECTED" : "DISCONNECTED"}
        </div>
      </div>

      {aimOn && (
        <div
          style={{
            position: "absolute",
            top: "50%",
            left: "50%",
            transform: "translate(-50%, -50%)",
          }}
        >
          <svg width="48" height="48" viewBox="0 0 48 48">
            <line x1="24" y1="4" x2="24" y2="16" stroke="#00ffea" strokeWidth="1.5" opacity="0.75" />
            <line x1="24" y1="32" x2="24" y2="44" stroke="#00ffea" strokeWidth="1.5" opacity="0.75" />
            <line x1="4" y1="24" x2="16" y2="24" stroke="#00ffea" strokeWidth="1.5" opacity="0.75" />
            <line x1="32" y1="24" x2="44" y2="24" stroke="#00ffea" strokeWidth="1.5" opacity="0.75" />
            <circle cx="24" cy="24" r="5" fill="#00ffea" opacity="0.35" />
            <circle cx="24" cy="24" r="2.5" fill="#00ffea" opacity="0.95" />
          </svg>
        </div>
      )}

      <StatusOrb
        aimOn={aimOn}
        onToggleAim={onToggleAim}
        minimapOn={minimapOn}
        onToggleMinimap={onToggleMinimap}
        configOpen={configOpen}
        onToggleConfig={onToggleConfig}
        provider={provider}
        hasCredentials={hasCredentials}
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
  const [screen, setScreen] = useState<"ar" | "settings">("ar");
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);
  const [aimOn, setAimOn] = useState(true);
  const [minimapOn, setMinimapOn] = useState(true);
  const hasCredentials = hasVoiceCredentials(provider, credentials);

  const handleToolCall = (toolCall: ToolCall) => {
    console.log("[ARComponent] tool call:", toolCall);
  };

  const openSettings = () => {
    setCameraStream(null);
    setScreen("settings");
  };

  const backToAr = () => setScreen("ar");

  return (
    <>
      <ToolExecutor onToolCall={handleToolCall} />
      {!started ? (
        <LandingScreen onStart={() => setStarted(true)} />
      ) : screen === "settings" ? (
        <AgentConfigPanel
          onBack={backToAr}
          provider={provider}
          onProviderChange={onProviderChange}
          credentials={credentials}
          onCredentialsChange={onCredentialsChange}
        />
      ) : (
        <>
          <ARScene
            ref={arSceneRef}
            aimVisible={aimOn}
            onSessionStart={() => {}}
            onSessionEnd={() => {
              setCameraStream(null);
              setTimeout(() => window.location.reload(), 100);
            }}
            onCameraStream={setCameraStream}
          />
          <ActiveHUD
            aimOn={aimOn}
            onToggleAim={() => setAimOn((v) => !v)}
            minimapOn={minimapOn}
            onToggleMinimap={() => setMinimapOn((v) => !v)}
            configOpen={false}
            onToggleConfig={openSettings}
            provider={provider}
            hasCredentials={hasCredentials}
          />
          <CameraMinimap stream={cameraStream} visible={minimapOn} />
        </>
      )}
    </>
  );
}

function App() {
  const [provider, setProvider] = useState<VoiceProviderId>(readVoiceProvider);
  const [credentials, setCredentials] = useState<VoiceCredentials>(() =>
    readVoiceCredentials(readVoiceProvider())
  );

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

  const credKey = JSON.stringify(credentials);

  return (
    <div className="App">
      <ErrorBoundary>
        <VoiceAgentProvider
          key={`${provider}-${credKey}`}
          provider={provider}
          credentials={credentials}
        >
          <ARComponent
            provider={provider}
            onProviderChange={onProviderChange}
            credentials={credentials}
            onCredentialsChange={onCredentialsChange}
          />
        </VoiceAgentProvider>
      </ErrorBoundary>
    </div>
  );
}

export default App;
