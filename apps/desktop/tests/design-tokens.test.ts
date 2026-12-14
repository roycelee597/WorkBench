import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const palettes = [
  { name: "浅色", selector: /:root,\s*\.palette-light\s*\{([^}]+)\}/ },
  { name: "深色", selector: /:root\.dark,\s*\.palette-dark\s*\{([^}]+)\}/ },
];
const surfaces = ["background", "card", "muted", "sidebar", "primary-subtle"];
const statuses = ["success", "warning", "destructive"];

function readColors(selector: RegExp) {
  const declarations = styles.match(selector)?.[1];
  if (!declarations) {
    throw new Error(`找不到主题声明 ${selector}`);
  }

  return new Map(
    [...declarations.matchAll(/--([\w-]+):\s*#([\da-f]{6});/gi)].map(([, name, value]) => [
      name,
      value,
    ]),
  );
}

// WCAG 2.2 使用线性化后的 sRGB 通道计算相对亮度。
function luminance(hex: string) {
  const red = linearChannel(hex.slice(0, 2));
  const green = linearChannel(hex.slice(2, 4));
  const blue = linearChannel(hex.slice(4, 6));
  return red * 0.2126 + green * 0.7152 + blue * 0.0722;
}

function linearChannel(hex: string) {
  const channel = Number.parseInt(hex, 16) / 255;
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

describe.each(palettes)("$name主题对比度", ({ selector }) => {
  const colors = readColors(selector);

  function expectContrast(foreground: string, background: string, minimum: number) {
    const foregroundHex = colors.get(foreground);
    const backgroundHex = colors.get(background);
    if (!foregroundHex || !backgroundHex) {
      throw new Error(`主题缺少 --${foreground} 或 --${background} 的六位十六进制颜色`);
    }

    const fg = luminance(foregroundHex);
    const bg = luminance(backgroundHex);
    const ratio = (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    expect(ratio, `--${foreground} 与 --${background}`).toBeGreaterThanOrEqual(minimum);
  }

  it("表面上的正文和状态文字至少为 4.5:1", () => {
    for (const surface of surfaces) {
      for (const text of [
        "foreground",
        "muted-foreground",
        "subtle-foreground",
        "primary",
        ...statuses,
      ]) {
        expectContrast(text, surface, 4.5);
      }
    }
  });

  it("主按钮各状态的文字至少为 4.5:1", () => {
    for (const state of ["primary", "primary-hover", "primary-active"]) {
      expectContrast("primary-foreground", state, 4.5);
    }
  });

  it("各语义背景上的状态文字至少为 4.5:1", () => {
    for (const status of statuses) {
      expectContrast(status, `${status}-subtle`, 4.5);
    }
    expectContrast("destructive-strong-foreground", "destructive-strong", 4.5);
  });

  it("输入框边界和焦点框至少为 3:1", () => {
    for (const surface of surfaces) {
      expectContrast("input", surface, 3);
      expectContrast("ring", surface, 3);
    }
  });
});
