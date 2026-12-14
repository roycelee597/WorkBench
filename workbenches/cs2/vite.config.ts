import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { workbenchDesignTokens } from "../../tooling/workbench-design-tokens.ts";

export default defineConfig({
  base: "./",
  plugins: [
    workbenchDesignTokens(new URL("./src/cs2.css", import.meta.url)),
    react(),
    tailwindcss(),
  ],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    lib: {
      entry: "src/main.tsx",
      name: "WorkBenchCS2",
      formats: ["iife"],
      fileName: () => "cs2.js",
      cssFileName: "cs2",
    },
  },
});
