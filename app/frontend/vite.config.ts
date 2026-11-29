import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const AGENT = "http://localhost:3001";
const VISION = "http://localhost:8010";

export default defineConfig({
  plugins: [react()],
  server: {
    host: true, // expose on LAN so mobile devices can connect
    proxy: {
      "/mock": AGENT,
      "/tool": AGENT,
      "/world": AGENT,
      "/health": AGENT,
      "/host": AGENT,
      "/vision": {
        target: VISION,
        changeOrigin: true,
        ws: true,
        rewrite: (path) => path.replace(/^\/vision/, ""),
      },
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
