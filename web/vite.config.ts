import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The generated Graft packages use top-level await, so target modern browsers.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true },
  optimizeDeps: { esbuildOptions: { target: "esnext" } },
  build: { target: "esnext" },
  esbuild: { target: "esnext" },
});
