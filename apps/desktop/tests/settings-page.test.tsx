// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "../../../workbenches/general/src/components/SettingsPage";

vi.mock("../../../workbenches/general/src/api", () => ({
  generalApi: {
    getAutostart: async () => false,
    getDefaultEventReminder: async () => null,
    getGlobalShortcut: async () => ({
      active: "Ctrl+Alt+N",
      configured: "Ctrl+Alt+N",
      error: null,
    }),
  },
}));

vi.mock("../../../workbenches/general/src/workspace-store", () => ({
  workspace: {
    useWorkspace: () => ({ busy: false, theme: "system" }),
  },
}));

let panel: HTMLElement;
let root: Root;
let observedRoot: Element | Document | null | undefined;
let emit: (entries: IntersectionObserverEntry[]) => void;
const observe = vi.fn();
const disconnect = vi.fn();

beforeEach(() => {
  const IntersectionFixture = vi.fn(function (
    this: Pick<IntersectionObserver, "observe" | "disconnect">,
    callback: IntersectionObserverCallback,
    options: IntersectionObserverInit,
  ) {
    observedRoot = options.root;
    this.observe = observe;
    this.disconnect = disconnect;
    emit = (entries) => callback(entries, this as IntersectionObserver);
  });
  vi.stubGlobal("IntersectionObserver", IntersectionFixture);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  panel = document.createElement("main");
  panel.className = "workspace-panel";
  document.body.append(panel);
  root = createRoot(panel);
});

afterEach(async () => {
  await act(async () => root.unmount());
  panel.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function nav(label: string) {
  return [...panel.querySelectorAll("nav a")].find((link) => link.textContent === label)!;
}

function section(id: string) {
  return panel.querySelector<HTMLElement>(`#settings-${id}`)!;
}

function view(target: Element, isIntersecting: boolean): IntersectionObserverEntry {
  return {
    target,
    isIntersecting,
    boundingClientRect: target.getBoundingClientRect(),
    intersectionRect: target.getBoundingClientRect(),
    intersectionRatio: isIntersecting ? 1 : 0,
    rootBounds: null,
    time: 0,
  };
}

describe("设置分组", () => {
  it("显示有内容的分组并把滚动观察范围限定在工作区", async () => {
    await act(async () => root.render(<SettingsPage sections={{ ai: <p>AI 合成设置</p> }} />));
    expect(observedRoot).toBe(panel);
    expect(observe).toHaveBeenCalledWith(section("reminders"));
    expect(nav("外观").getAttribute("aria-current")).toBe("location");
    expect(nav("AI 助手")).toBeDefined();
    expect(nav("模块管理")).toBeUndefined();
    expect(panel.querySelector("h1")).toBeNull();
  });

  it("点击导航平滑滚动，并随工作区内滚动更新当前分组", async () => {
    await act(async () =>
      root.render(<SettingsPage sections={{ ai: <p>AI 合成设置</p>, modules: <p>合成模块</p> }} />),
    );
    const scroll = vi.fn();
    section("modules").scrollIntoView = scroll;
    await act(async () =>
      nav("模块管理").dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(scroll).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
    expect(nav("模块管理").getAttribute("aria-current")).toBe("location");
    await act(async () =>
      emit([view(section("reminders"), false), view(section("startup"), true)]),
    );
    expect(nav("启动与快捷键").getAttribute("aria-current")).toBe("location");
    expect(nav("模块管理").hasAttribute("aria-current")).toBe(false);
  });
});
