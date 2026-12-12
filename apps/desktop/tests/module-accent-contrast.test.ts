import { readFileSync } from "node:fs";
import { appIconAccents } from "@workbench/ui";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const palettes = [
  { name: "浅色", selector: /:root,\s*\.palette-light\s*\{([^}]+)\}/ },
  { name: "深色", selector: /:root\.dark,\s*\.palette-dark\s*\{([^}]+)\}/ },
];

// 先线性化 sRGB 通道，再按 WCAG 权重计算相对亮度。
function luminance(hex: string) {
  const coefficients = [0.2126, 0.7152, 0.0722];
  return coefficients.reduce((total, weight, index) => {
    const channel = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16) / 255;
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    return total + weight * linear;
  }, 0);
}

function contrast(first: string, second: string) {
  const a = luminance(first);
  const b = luminance(second);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

describe.each(palettes)("$name模块主题色", ({ selector }) => {
  const declarations = css.match(selector)?.[1] ?? "";
  const tokens = new Map(
    [...declarations.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi)].map(([, key, hex]) => [key, hex]),
  );
  const read = (token: string) => {
    const hex = tokens.get(token);
    if (!hex) throw new Error(`缺少主题变量 --${token}`);
    return hex;
  };

  it.each(appIconAccents)("配色 %s 在图标底色和侧栏上的对比度至少为 4.5:1", (name) => {
    const foreground = read(`app-icon-${name}-foreground`);
    expect(contrast(foreground, read(`app-icon-${name}-subtle`))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(foreground, read("sidebar"))).toBeGreaterThanOrEqual(4.5);
  });
});
