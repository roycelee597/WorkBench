import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const stylesheet = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const documentation = readFileSync(
  new URL("../../../docs/codex-dark-titlebar-palette.md", import.meta.url),
  "utf8",
);

const darkDeclarations =
  stylesheet.match(/:root\.dark,\s*\.palette-dark\s*\{([^{}]+)\}/)?.[1] ?? "";
const darkTokens = new Map(
  [...darkDeclarations.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm)].map(([, name, value]) => [
    name!,
    value!,
  ]),
);

function luminance(token: string) {
  const value = darkTokens.get(token);
  if (!value || !/^#[\da-f]{6}$/i.test(value)) {
    throw new Error(`颜色变量 ${token} 必须为六位十六进制颜色`);
  }

  const channels = [1, 3, 5].map((offset) => {
    const component = parseInt(value.slice(offset, offset + 2), 16) / 255;
    return component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(foreground: string, background: string) {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

it("深色令牌与改版对照表一致，旧背景值已从样式移除", () => {
  const paletteRows = [
    ...documentation.matchAll(/^\| `(--[\w-]+)`\s*\| [^|]+\| `([^`]+)`\s*\| `([^`]+)`\s*\|$/gm),
  ];
  expect(paletteRows).toHaveLength(14);
  expect(darkTokens.get("--background")).toBe("#181818");
  for (const [, token, previous, current] of paletteRows) {
    expect(darkTokens.get(token!), token).toBe(current);
    expect(stylesheet).not.toContain(previous);
  }
});

it("主要文字和图标达到 AA，并与记录的对比度一致", () => {
  const contrastRows = [
    ...documentation.matchAll(
      /^\| [^|]+\| `(--[\w-]+)`\s*\| `(--[\w-]+)`\s*\|\s+([\d.]+):1\s*\|\s+([\d.]+):1\s*\|$/gm,
    ),
  ];
  expect(contrastRows).toHaveLength(22);
  for (const [, foreground, background, documentedRatio, minimum] of contrastRows) {
    const ratio = contrastRatio(foreground!, background!);
    expect(ratio, `${foreground} / ${background}`).toBeGreaterThanOrEqual(Number(minimum));
    expect(ratio.toFixed(2)).toBe(documentedRatio);
  }
  for (const foreground of [
    "--foreground",
    "--muted-foreground",
    "--subtle-foreground",
    "--primary",
  ]) {
    for (const background of [
      "--background",
      "--sidebar",
      "--card",
      "--muted",
      "--primary-subtle",
    ]) {
      expect(
        contrastRatio(foreground, background),
        `${foreground} / ${background}`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("深色侧栏和两种分段切换都用中性选中样式", () => {
  const selected = stylesheet.match(
    /(:root\.dark \.sidebar-link:active:enabled,[^{}]+)\{\s*background: var\(--primary-subtle\);\s*color: var\(--foreground\);\s*\}/,
  )?.[1];
  expect(selected?.split(",").map((selector) => selector.trim())).toEqual(
    expect.arrayContaining([
      ":root.dark .sidebar-link.selected",
      ':root.dark [data-slot="tabs-trigger"][data-state="active"]',
      ":root.dark .calendar-views button.selected",
    ]),
  );
});
