import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

function workbenchDesignTokens(): Plugin {
  const stylesheet = normalizePath(fileURLToPath(new URL("./src/cs2.css", import.meta.url)));
  const hostStylesheet = fileURLToPath(
    new URL("../../apps/desktop/src/styles.css", import.meta.url),
  );
  const declarationBlocks = [
    /^@theme inline\s*\{[^}]+\}/m,
    /^:root\s*\{[^}]+\}/m,
    /^:root,\s*\.palette-light\s*\{[^}]+\}/m,
    /^:root\.dark,\s*\.palette-dark\s*\{[^}]+\}/m,
  ];
  const marker = "/* workbench-design-tokens */";
  return {
    name: "workbench-design-tokens",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?", 1)[0] !== stylesheet) return;
      this.addWatchFile(hostStylesheet);
      const host = readFileSync(hostStylesheet, "utf8");
      const tokens = declarationBlocks.map((pattern) => host.match(pattern)?.[0]);
      if (!code.includes(marker) || tokens.some((block) => !block)) {
        this.error("无法从主程序样式提取设计变量。请检查宿主主题声明和 CS2 样式入口。");
      }
      // 构建时只复制变量声明，打包后的 iframe 样式独立于主程序。
      return code.replace(marker, tokens.join("\n\n"));
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [workbenchDesignTokens(), react(), tailwindcss()],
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
