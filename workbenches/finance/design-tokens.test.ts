import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appIconAccents } from "@workbench/ui";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financeChartTokens } from "./src/chart-option";

const variableReferences = (css: string) =>
  [...css.matchAll(/\bvar\(\s*(--[\w-]+)\s*[,)]/g)].map((match) => match[1]!);

const { JSDOM } = createRequire(import.meta.url)("jsdom") as {
  JSDOM: new () => { window: Pick<Window, "close"> & { CSSStyleSheet: typeof CSSStyleSheet } };
};

function readSources(path: string) {
  const directory = fileURLToPath(new URL(path, import.meta.url));
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(tsx?|css)$/.test(file) && !file.includes(".test."))
    .map((file) => readFileSync(join(directory, file), "utf8"))
    .join("\n");
}

function requiredTokens() {
  const ui = readSources("../../packages/ui/src/");
  const finance = readSources("./src/");
  const host = readFileSync(new URL("../../apps/desktop/src/styles.css", import.meta.url), "utf8");
  const aliases = [...host.matchAll(/@theme\s+inline\s*\{([^{}]*)\}/g)].map((match) => match[1]!);
  const dynamicAccents = [...ui.matchAll(/\bvar\(\s*(--[\w-]+)\$\{accentName\}([\w-]+)\s*\)/g)];
  return new Set(
    [
      ...variableReferences(ui),
      ...variableReferences(finance),
      ...aliases.flatMap(variableReferences),
      ...Object.values(financeChartTokens),
      ...dynamicAccents.flatMap(([, prefix, suffix]) =>
        appIconAccents.map((accent) => `${prefix}${accent}${suffix}`),
      ),
    ].filter((name) => !/^--(?:tw|radix)-/.test(name)),
  );
}

function hasSelector(rule: CSSStyleRule, selector: string) {
  return rule.selectorText.split(",").some((part) => part.trim() === selector);
}

function rootTokens(rules: CSSStyleRule[], dark: boolean) {
  // 单独核对深色配色块，避免浅色回退掩盖缺失的变量。
  const base = rules.filter(
    (rule) =>
      rule.selectorText.trim() === ":root" || (!dark && hasSelector(rule, ".palette-light")),
  );
  const mode = dark ? rules.filter((rule) => hasSelector(rule, ":root.dark")) : [];
  return new Map(
    [...base, ...mode].flatMap(({ style }) =>
      Array.from(style)
        .filter((key) => key.startsWith("--"))
        .map((key) => [key, style.getPropertyValue(key).trim()] as const),
    ),
  );
}

function checkReferences(tokens: Map<string, string>, key: string, chain: string[] = []) {
  const path = [...chain, key];
  expect(chain, `循环引用 ${path.join(" → ")}`).not.toContain(key);
  const value = tokens.get(key);
  expect(value, `缺少变量 ${path.join(" → ")}`).toBeTruthy();
  for (const target of variableReferences(value!)) {
    checkReferences(tokens, target, path);
  }
}

function color(tokens: Map<string, string>, key: string): number[] {
  const value = tokens.get(key);
  if (!value) throw new Error(`缺少颜色变量 ${key}`);
  const alias = value.match(/^var\((--[\w-]+)\)$/)?.[1];
  if (alias) return color(tokens, alias);
  if (/^#([\da-f]{3}|[\da-f]{6})$/i.test(value)) {
    const hex = value.length === 4 ? value.slice(1).replace(/./g, "$&$&") : value.slice(1);
    return [0, 2, 4].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255);
  }
  const mix = value.match(
    /^color-mix\(in srgb,\s*var\((--[\w-]+)\),\s*var\((--[\w-]+)\)\s*(\d+)%\)$/,
  );
  if (!mix) throw new Error(`核验配色时遇到不支持的颜色 ${key} = ${value}`);
  const first = color(tokens, mix[1]!);
  const second = color(tokens, mix[2]!);
  const fraction = Number(mix[3]) / 100;
  return first.map((channel, index) => channel * (1 - fraction) + second[index]! * fraction);
}

function luminance(rgb: number[]) {
  const [r, g, b] = rgb.map((item) =>
    item <= 0.04045 ? item / 12.92 : ((item + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

describe("金融成品 CSS 的设计变量", () => {
  const { window } = new JSDOM();
  const sheet = new window.CSSStyleSheet();
  const required = requiredTokens();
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
    const css = output.find((file) => file.fileName === "finance.css");
    if (css?.type !== "asset" || typeof css.source !== "string") {
      throw new Error("Vite 未生成金融模块样式。");
    }
    sheet.replaceSync(css.source);
  }, 30_000);

  function styleRules() {
    return Array.from(sheet.cssRules).filter(
      (rule): rule is CSSStyleRule => "style" in rule && "selectorText" in rule,
    );
  }

  const themes = [
    { name: "浅色", dark: false },
    { name: "深色", dark: true },
  ];

  it.each(themes)("$name模式解析共享组件和金融模块的所有设计变量", ({ dark }) => {
    const values = rootTokens(styleRules(), dark);
    for (const key of [
      "--input",
      "--divider",
      "--primary-subtle",
      "--success",
      "--warning",
      "--destructive-subtle",
      "--destructive-strong",
      "--destructive-strong-foreground",
      "--selected-border",
    ]) {
      expect(values.get(key), key).toBeTruthy();
    }
    for (const key of required) checkReferences(values, key);
  });

  it.each(themes)("$name模式正文与控件文字达到 4.5:1", ({ dark }) => {
    const values = rootTokens(styleRules(), dark);
    const pairs = [
      ["--foreground", "--card"],
      ["--foreground", "--background"],
      ["--muted-foreground", "--background"],
      ["--muted-foreground", "--card"],
      ["--muted-foreground", "--muted"],
      ["--subtle-foreground", "--card"],
      ["--subtle-foreground", "--background"],
      ["--subtle-foreground", "--muted"],
      ["--primary", "--primary-subtle"],
      ["--primary-foreground", "--primary"],
      ["--primary-foreground", "--primary-hover"],
      ["--primary-foreground", "--primary-active"],
      ["--success", "--success-subtle"],
      ["--warning", "--warning-subtle"],
      ["--destructive", "--destructive-subtle"],
      ["--destructive", "--card"],
      ["--destructive-strong-foreground", "--destructive-strong"],
    ] as const;
    for (const [foreground, background] of pairs) {
      const first = luminance(color(values, foreground));
      const second = luminance(color(values, background));
      const contrast = (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
      expect(contrast, `${foreground} / ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("越线徽章和目录标记使用宿主的醒目危险色", () => {
    const rules = styleRules();
    for (const selector of [".finance-breach-badge", ".finance-nav-marker"]) {
      const style = rules.find((rule) => hasSelector(rule, selector))?.style;
      expect(style?.getPropertyValue("background").trim(), selector).toBe(
        "var(--destructive-strong)",
      );
      expect(style?.getPropertyValue("color").trim(), selector).toBe(
        "var(--destructive-strong-foreground)",
      );
    }
  });

  it("指标说明按钮的成品点击区域至少为 32×32 像素", () => {
    const style = styleRules().find((rule) =>
      hasSelector(rule, ".finance-indicator-info-trigger"),
    )?.style;
    for (const dimension of ["min-width", "width", "height"]) {
      const value = style?.getPropertyValue(dimension) ?? "";
      expect(value, dimension).toMatch(/^\d+px$/);
      expect(Number.parseFloat(value), dimension).toBeGreaterThanOrEqual(32);
    }
  });

  it("待补齐使用 24 像素点击区域和次要文字色", () => {
    const rules = styleRules();
    const selector = ".finance-partial-notice-trigger";
    const style = rules.find((rule) => hasSelector(rule, selector))?.style;
    for (const dimension of ["min-width", "height"]) {
      expect(style?.getPropertyValue(dimension).trim(), dimension).toBe("var(--space-6)");
    }
    expect(rootTokens(rules, false).get("--space-6")).toBe("1.5rem");
    expect(style?.getPropertyValue("font-size").trim()).toBe("var(--type-12)");
    expect(style?.getPropertyValue("color").trim()).toBe("var(--subtle-foreground)");
  });
});
