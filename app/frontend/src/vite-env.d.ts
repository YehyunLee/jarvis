/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Optional Jetson vision WebSocket override (infra, not agent/voice) */
  readonly VITE_JETSON_VISION_WS?: string;
  readonly VITE_BROWSER_AUTOMATION_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
