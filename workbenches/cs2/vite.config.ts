import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, normalizePath, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export function extractDesignTokens(stylesheet: string) {
  const selectors = new Map([
    ["@theme inline", "tailwind"],
    [":root", "shared"],
    [".palette-light,:root", "light"],
    [".palette-dark,:root.dark", "dark"],
  ]);
  const blocks: string[] = [];
  const found = new Set<string>();
  let depth = 0;
  let start = 0;
  let selector: string | undefined;

  // 只取顶层规则，跳过字符串和注释中的花括号。
  for (const { 0: token, index } of stylesheet.matchAll(
    /\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[{};]/g,
  )) {
    if (token === "{") {
      if (depth === 0) {
        const header = stylesheet
          .slice(start, index)
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .split(",")
          .map((part) => part.trim().replace(/\s+/g, " "))
          .sort()
          .join(",");
        selector = selectors.get(header);
      }
      depth++;
    } else if (token === "}") {
      depth--;
      if (depth !== 0) continue;
      if (selector) {
        blocks.push(stylesheet.slice(start, index + 1).trim());
        found.add(selector);
      }
      start = index + 1;
    } else if (token === ";" && depth === 0) {
      start = index + 1;
    }
  }
  return found.size === selectors.size ? blocks.join("\n\n") : undefined;
}

function workbenchDesignTokens(): Plugin {
  const stylesheet = normalizePath(fileURLToPath(new URL("./src/cs2.css", import.meta.url)));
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
        this.error("无法从主程序样式提取设计变量。请检查宿主主题声明和 CS2 样式入口。");
      }
      // 构建时只复制变量声明，打包后的 iframe 样式独立于主程序。
      return code.replace(marker, () => tokens);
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
