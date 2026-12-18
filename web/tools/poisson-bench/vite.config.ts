import { defineConfig } from "vite";

// Spike benchmark page (not a published sim): `npx vite build -c web/tools/poisson-bench/vite.config.ts`
export default defineConfig({
  root: __dirname,
  base: "./",
  logLevel: "warn",
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
