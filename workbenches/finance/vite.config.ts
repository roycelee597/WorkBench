import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { extractDesignTokens } from "../cs2/vite.config";

function workbenchDesignTokens(): Plugin {
  const stylesheet = normalizePath(fileURLToPath(new URL("./src/finance.css", import.meta.url)));
  const hostStylesheet = fileURLToPath(
    new URL("../../apps/desktop/src/styles.css", import.meta.url),
  );
  const marker = "/* workbench-design-tokens */";
  return {
    name: "workbench-design-tokens",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?", 1)[0] !== stylesheet) return;
      this.addWatchFile(hostStylesheet);
      const tokens = extractDesignTokens(readFileSync(hostStylesheet, "utf8"));
      if (!code.includes(marker) || tokens === undefined) {
        this.error("无法从主程序样式提取设计变量。请检查宿主主题声明和金融样式入口。");
      }
      return code.replace(marker, () => tokens);
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [workbenchDesignTokens(), react(), tailwindcss()],
  // 库模式默认保留 process.env。金融包运行在浏览器 iframe 中，没有 Node 全局对象。
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    lib: {
      entry: "src/main.tsx",
      name: "WorkBenchFinance",
      formats: ["iife"],
      fileName: () => "finance.js",
      cssFileName: "finance",
    },
  },
});
