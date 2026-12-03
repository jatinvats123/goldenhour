import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The generated Graft packages use top-level await, so target modern browsers.
export default defineConfig({
  plugins: [react()],
  // The dev server is for the control-room laptop only (it listens on localhost). Judges' phones get the
  // production build from serve.mjs through the tunnel instead (see docker-compose.yml).
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      // cloudflared reports its public link here, for the control room's "phones" QR code
      "/tunnel-info": { target: "http://localhost:7900", changeOrigin: true, rewrite: () => "/quicktunnel" },
    },
  },
  optimizeDeps: { esbuildOptions: { target: "esnext" } },
  build: { target: "esnext" },
  esbuild: { target: "esnext" },
});
