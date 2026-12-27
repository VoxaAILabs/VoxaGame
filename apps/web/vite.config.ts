import { defineConfig } from "vite";

export default defineConfig({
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
