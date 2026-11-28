import React, { useRef, useState, useEffect } from "react";
import "./App.scss";
import ARScene, { ARSceneHandles } from "./components/ar-scene/ARScene";
import { ToolExecutor } from "./components/tool-executor/ToolExecutor";
import { ToolCall } from "./lib/tool-buffer";
import { agentWSClient } from "./lib/agent-ws-client";
import { StatusOrb } from "./components/status-orb/StatusOrb";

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

/** Camera minimap PIP — restored bottom-right floating preview */
function CameraMinimap({ stream }: { stream: MediaStream | null }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (!videoRef.current) return;
    videoRef.current.srcObject = stream;
  }, [stream]);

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

function ActiveHUD() {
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

      {/* Center crosshair + filled aim dot */}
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

      {/* Floating status orb (mic + connect ball) */}
      <div
        style={{
          position: "absolute",
          bottom: 28,
          left: "50%",
          transform: "translateX(-50%)",
          pointerEvents: "auto",
          zIndex: 30,
        }}
      >
        <StatusOrb />
      </div>
    </div>
  );
}

function ARComponent() {
  const arSceneRef = useRef<ARSceneHandles>(null);
  const [started, setStarted] = useState(false);
  const [cameraStream, setCameraStream] = useState<MediaStream | null>(null);

  const handleToolCall = (toolCall: ToolCall) => {
    console.log("[ARComponent] tool call:", toolCall);
  };

  return (
    <>
      <ToolExecutor onToolCall={handleToolCall} />
      {!started ? (
        <LandingScreen onStart={() => setStarted(true)} />
      ) : (
        <>
          <ARScene
            ref={arSceneRef}
            onSessionStart={() => {}}
            onSessionEnd={() => {
              setCameraStream(null);
              setTimeout(() => window.location.reload(), 100);
            }}
            onCameraStream={setCameraStream}
          />
          <ActiveHUD />
          <CameraMinimap stream={cameraStream} />
        </>
      )}
    </>
  );
}

function App() {
  return (
    <div className="App">
      <ErrorBoundary>
        <ARComponent />
      </ErrorBoundary>
    </div>
  );
}

export default App;
