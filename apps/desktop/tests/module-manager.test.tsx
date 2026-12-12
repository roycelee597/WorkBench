// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModuleManager } from "../src/runtime/ModuleManager";

it("模块行展示版本和状态，逐项撤销按钮跟随权限列表展开或折叠", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <ModuleManager
          catalog={{
            modules: [
              {
                manifest: {
                  id: "com.example.test-module",
                  name: "合成模块",
                  icon: "notebook",
                  accent: "pink",
                  entry: "index.html",
                  version: "1.2.3",
                  minHostVersion: "0.1.0",
                  permissions: ["storage", "notifications"],
                },
                grants: ["storage"],
                url: "wbpkg://com.example.test-module/index.html",
              },
            ],
            error: null,
            pending: [],
            loading: false,
            officialErrors: {},
            refresh: vi.fn(async () => {}),
          }}
          generalHidden={false}
          onGeneralVisibility={vi.fn(async () => {})}
        />,
      ),
    );
    const row = container.querySelector("article")!;
    const disclosure = row.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    const permissions = document.getElementById(disclosure.getAttribute("aria-controls")!)!;
    expect(row.textContent).toContain("合成模块");
    expect(
      row.querySelector('[data-icon="notebook"][data-accent="pink"][aria-hidden="true"]'),
    ).not.toBeNull();
    expect(row.textContent).toContain("1.2.3");
    expect(row.textContent).toContain("已安装");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(permissions.hidden).toBe(true);
    await act(async () => disclosure.click());
    expect(disclosure.getAttribute("aria-expanded")).toBe("true");
    expect(permissions.hidden).toBe(false);
    expect(permissions.querySelector('button[aria-label^="撤销："]')).not.toBeNull();
    expect(permissions.textContent).toContain("已撤销");
    await act(async () => disclosure.click());
    expect(permissions.hidden).toBe(true);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
