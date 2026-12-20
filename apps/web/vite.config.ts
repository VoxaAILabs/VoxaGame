import { defineConfig } from "vite";

export default defineConfig({ build: { target: "es2023", assetsDir: "studio-assets",
  rollupOptions: { output: { entryFileNames: "studio-assets/main.js" } } } });
