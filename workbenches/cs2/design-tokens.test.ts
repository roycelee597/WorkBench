import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appIconAccents } from "@workbench/ui";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { extractDesignTokens } from "../../tooling/workbench-design-tokens";

it("按顺序保留拆分的顶层公共变量和两套配色", () => {
  const css = `
    /* :root { --ignored: red } */
    :root { font-family: "带有 } 的字体"; --space-1: 4px; }
    @media (width > 1px) { :root { --ignored: red; } }
    @theme   inline { --spacing: var(--space-1); }
    .palette-light, :root { --background: white; }
    :root { --corner-sm: 6px; }
    .palette-dark, :root.dark { --background: black; }
  `;
  const extracted = extractDesignTokens(css);

  expect(extracted?.replace(/\/\*[\s\S]*?\*\//g, "")).toContain("--corner-sm: 6px");
  expect(extracted?.replace(/\/\*[\s\S]*?\*\//g, "")).not.toContain("--ignored");
  expect(extracted?.indexOf("--space-1: 4px")).toBeLessThan(
    extracted?.indexOf("--corner-sm: 6px") ?? -1,
  );
  expect(extractDesignTokens(css.replace(".palette-dark, :root.dark", ".other"))).toBeUndefined();
});

const variableReferences = (css: string) =>
  [...css.matchAll(/\bvar\(\s*(--[\w-]+)\s*[,)]/g)].map((match) => match[1]!);

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new () => { window: Pick<Window, "close"> & { CSSStyleSheet: typeof CSSStyleSheet } };
};

function getUiTokens() {
  const uiPath = fileURLToPath(new URL("../../packages/ui/src/", import.meta.url));
  const source = readdirSync(uiPath, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(tsx?|css)$/.test(file))
    .map((file) => readFileSync(join(uiPath, file), "utf8"))
    .join("\n");
  const hostStyles = readFileSync(
    new URL("../../apps/desktop/src/styles.css", import.meta.url),
    "utf8",
  );
  // 共享组件的 Tailwind 语义类通过 @theme inline 引用这些变量。
  const aliases = [...hostStyles.matchAll(/@theme\s+inline\s*\{([^{}]*)\}/g)].map(
    (match) => match[1]!,
  );
  const accentReferences = [
    ...source.matchAll(/\bvar\(\s*(--[\w-]+)\$\{accentName\}([\w-]+)\s*\)/g),
  ];
  return [
    ...variableReferences(source),
    ...aliases.flatMap(variableReferences),
    ...accentReferences.flatMap(([, prefix, suffix]) =>
      appIconAccents.map((accent) => `${prefix}${accent}${suffix}`),
    ),
  ];
}

function rootTokens(rules: CSSStyleRule[], dark: boolean) {
  // 深色配色不能依赖浅色块在 :root 上留下的回退值。
  const base = rules.filter(
    (rule) =>
      rule.selectorText.trim() === ":root" || (!dark && hasSelector(rule, ".palette-light")),
  );
  const mode = dark ? rules.filter((rule) => hasSelector(rule, ":root.dark")) : [];
  return new Map(
    [...base, ...mode].flatMap(({ style }) =>
      Array.from(style)
        .filter((name) => name.startsWith("--"))
        .map((name) => [name, style.getPropertyValue(name).trim()] as const),
    ),
  );
}

const hasSelector = ({ selectorText }: CSSStyleRule, selector: string) =>
  selectorText.split(",").some((value) => value.trim() === selector);

function checkReferences(tokens: Map<string, string>, key: string, chain: string[] = []) {
  const path = [...chain, key];
  expect(chain, `循环引用 ${path.join(" → ")}`).not.toContain(key);
  const value = tokens.get(key);
  expect(value, `缺少变量 ${path.join(" → ")}`).toBeTruthy();
  for (const target of variableReferences(value!)) {
    checkReferences(tokens, target, path);
  }
}

describe("CS2 成品 CSS 的设计变量", () => {
  const { window } = new JSDOM();
  const sheet = new window.CSSStyleSheet();
  const required = new Set(getUiTokens().filter((name) => !/^--(?:tw|radix)-/.test(name)));
  afterAll(() => window.close());

  beforeAll(async () => {
    const result = await build({
      root: fileURLToPath(new URL("./", import.meta.url)),
      configFile: fileURLToPath(new URL("./vite.config.ts", import.meta.url)),
      build: { write: false },
      logLevel: "silent",
    });
    const output = (Array.isArray(result) ? result : [result]).flatMap((bundle) =>
      "output" in bundle ? bundle.output : [],
    );
    const css = output.find((file) => file.fileName === "cs2.css");
    if (css?.type !== "asset" || typeof css.source !== "string") {
      throw new Error("Vite 未生成 CS2 样式。");
    }
    sheet.replaceSync(css.source);
  }, 30_000);

  it.each([
    { name: "浅色", dark: false },
    { name: "深色", dark: true },
  ])("$name模式能解析共享组件的所有设计变量", ({ dark }) => {
    const rules = Array.from(sheet.cssRules).filter(
      (rule): rule is CSSStyleRule => "style" in rule && "selectorText" in rule,
    );
    const values = rootTokens(rules, dark);
    expect(required).toContain("--input");
    expect(required).toContain("--success");
    expect(required).toContain("--destructive-subtle");
    expect(required).toContain("--app-icon-orange-foreground");
    for (const name of required) {
      checkReferences(values, name);
    }
  });
});
