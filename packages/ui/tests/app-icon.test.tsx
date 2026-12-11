// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";
import { AppIcon, appIconAccents } from "../src";
import { appIconGlyphs } from "../src/app-icon-options";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function rendered(node: React.ReactNode) {
  const container = document.createElement("div");
  container.innerHTML = renderToStaticMarkup(node);
  return container.querySelector<HTMLSpanElement>('[data-slot="app-icon"]')!;
}

it.each(Object.keys(appIconGlyphs))("渲染白名单图标 %s，图形对读屏隐藏", (name) => {
  const icon = rendered(<AppIcon icon={name} />);
  expect(icon.dataset.icon).toBe(name);
  expect(icon.getAttribute("aria-hidden")).toBe("true");
  expect(icon.hasAttribute("aria-label")).toBe(false);
  expect(icon.querySelector("svg")?.getAttribute("focusable")).toBe("false");
  expect(icon.querySelector("svg")?.childElementCount).toBeGreaterThan(0);
});

it.each(appIconAccents)("白名单配色 %s 只读取宿主主题变量", (accent) => {
  const icon = rendered(<AppIcon accent={accent} />);
  expect(icon.dataset.accent).toBe(accent);
  expect(icon.style.color).toBe(`var(--app-icon-${accent}-foreground)`);
  expect(icon.style.backgroundColor).toBe(`var(--app-icon-${accent}-subtle)`);
});

it("分别回退缺省字段和不受支持的字段", () => {
  expect(rendered(<AppIcon />).dataset).toMatchObject({ icon: "layout-grid", accent: "blue" });
  expect(rendered(<AppIcon icon="constructor" accent="violet" />).dataset).toMatchObject({
    icon: "layout-grid",
    accent: "violet",
  });
  expect(rendered(<AppIcon icon="crosshair" accent="future-color" />).dataset).toMatchObject({
    icon: "crosshair",
    accent: "blue",
  });
});

it("仅开发模式按字段警告一次，警告省略模块输入", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubEnv("DEV", false);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<AppIcon icon="future-glyph" accent="future-color" />));
    expect(warn).not.toHaveBeenCalled();

    vi.stubEnv("DEV", true);
    await act(async () => {
      root.render(
        <>
          <AppIcon icon="future-glyph" accent="future-color" />
          <AppIcon icon="another-glyph" accent="another-color" />
        </>,
      );
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls).toEqual([
      ["模块清单中的 icon 不在宿主白名单内，已使用默认值。"],
      ["模块清单中的 accent 不在宿主白名单内，已使用默认值。"],
    ]);
  } finally {
    await act(async () => root.unmount());
  }
});
