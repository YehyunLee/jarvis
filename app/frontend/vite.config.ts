import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import basicSsl from "@vitejs/plugin-basic-ssl";

// Phones only allow the mic over HTTPS: `npm run dev:https` serves a
// self-signed https://<this-mac>:5173 for the phone wake link (?wake=1).
const HTTPS = process.env.JARVIS_HTTPS === "1";

const AGENT = "http://localhost:3001";

export default defineConfig({
  plugins: [react(), ...(HTTPS ? [basicSsl()] : [])],
  server: {
    host: true, // expose on LAN so mobile devices can connect
    proxy: {
      "/mock": AGENT,
      "/tool": AGENT,
      "/world": AGENT,
      "/site": AGENT,
      "/health": AGENT,
      "/host": AGENT,
      // Camera frames go to the backend, which runs face identity and
      // forwards frames to the Python model service (:8010) for inference.
      "/vision": {
        target: AGENT,
        changeOrigin: true,
        ws: true,
      },
      "/faces": AGENT,
      "/mood": AGENT,
      "/voice": {
        target: AGENT,
        changeOrigin: true,
        ws: true,
      },
      "/ws": {
        target: "ws://localhost:3001",
        ws: true,
      },
    },
  },
});
