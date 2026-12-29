import { defineConfig } from "vite";
import { instantRiverModel } from "./instant-river-model.js";

export default defineConfig({
  plugins: [instantRiverModel()],
  assetsInclude: ["**/*.glb"],
  build: {
    target: "es2023",
    assetsDir: "studio-assets",
    rollupOptions: { output: {
      entryFileNames: "studio-assets/main.js",
      chunkFileNames: "studio-assets/[hash].js",
    } },
  },
});
