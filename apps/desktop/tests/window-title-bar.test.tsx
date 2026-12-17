// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WindowTitleBar } from "../src/shell/WindowTitleBar";

const mock = vi.hoisted(() => ({
  desktop: true,
  focus: undefined as ((event: { payload: boolean }) => void) | undefined,
  resize: undefined as (() => void) | undefined,
  titleChanged: undefined as (() => void) | undefined,
  minimize: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  isMaximized: vi.fn(async () => false),
  isFocused: vi.fn(async () => true),
  title: vi.fn(async () => "WorkBench"),
  unlistenFocus: vi.fn(),
  unlistenResize: vi.fn(),
  unlistenTitle: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ isTauri: () => mock.desktop }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    ...mock,
    async onFocusChanged(listen: NonNullable<typeof mock.focus>) {
      mock.focus = listen;
      return mock.unlistenFocus;
    },
    async onResized(listen: NonNullable<typeof mock.resize>) {
      mock.resize = listen;
      return mock.unlistenResize;
    },
    async listen(event: string, listen: NonNullable<typeof mock.titleChanged>) {
      expect(event).toBe("window-title-changed");
      mock.titleChanged = listen;
      return mock.unlistenTitle;
    },
  }),
}));

let root: Root;
let container: HTMLElement;
const toggle = vi.fn();

async function render(collapsed = false, toggleDisabled = false) {
  await act(async () => {
    root.render(
      <WindowTitleBar collapsed={collapsed} toggleDisabled={toggleDisabled} onToggle={toggle} />,
    );
  });
}

function button(label: string) {
  const result = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  if (!result) throw new Error(`缺少按钮：${label}`);
  return result;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  mock.desktop = true;
  mock.focus = undefined;
  mock.resize = undefined;
  mock.titleChanged = undefined;
  mock.title.mockResolvedValue("WorkBench");
  mock.isFocused.mockResolvedValue(true);
  mock.isMaximized.mockResolvedValue(false);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("自绘窗口标题栏", () => {
  it("三个窗口按钮调用对应的 Tauri API", async () => {
    await render();
    await act(async () => {
      button("最小化").click();
      button("最大化").click();
      button("关闭窗口").click();
    });
    expect(mock.minimize).toHaveBeenCalledTimes(1);
    expect(mock.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(mock.close).toHaveBeenCalledTimes(1);
  });

  it("按窗口尺寸变化刷新最大化与还原图标", async () => {
    await render();
    expect(
      button("最大化").querySelector("[data-window-icon]")?.getAttribute("data-window-icon"),
    ).toBe("maximize");
    mock.isMaximized.mockResolvedValue(true);
    await act(async () => mock.resize?.());
    expect(
      button("还原").querySelector("[data-window-icon]")?.getAttribute("data-window-icon"),
    ).toBe("restore");
    await act(async () => button("还原").click());
    expect(mock.toggleMaximize).toHaveBeenCalledTimes(1);
    mock.isMaximized.mockResolvedValue(false);
    await act(async () => mock.resize?.());
    expect(button("最大化")).toBeDefined();
  });

  it("将窗口按钮和侧栏按钮排除在拖动区域之外", async () => {
    await render();
    const drag = "[data-tauri-drag-region]";
    expect(container.querySelectorAll(drag)).toHaveLength(2);
    for (const control of container.querySelectorAll("header button")) {
      expect(control.closest(drag)).toBeNull();
    }
  });

  it("读取启动焦点并响应失焦与重新聚焦", async () => {
    mock.isFocused.mockResolvedValue(false);
    await render();
    const header = container.querySelector("header");
    expect(header?.dataset.windowFocused).toBe("false");
    await act(async () => mock.focus?.({ payload: true }));
    expect(header?.dataset.windowFocused).toBe("true");
    await act(async () => mock.focus?.({ payload: false }));
    expect(header?.dataset.windowFocused).toBe("false");
  });

  it("显示非默认窗口标题，默认工作台标题栏保持空白", async () => {
    await render();
    expect(container.querySelector(".window-title-bar-label")).toBeNull();
    await act(async () => root.render(null));
    mock.title.mockResolvedValue("WorkBench · CS2 验收");
    await render();
    expect(container.querySelector(".window-title-bar-label")?.textContent).toBe(
      "WorkBench · CS2 验收",
    );
  });

  it("收到标题变化后立即刷新，旧查询结果不能覆盖新标题", async () => {
    let resolveOriginalTitle!: (title: string) => void;
    const originalTitle = new Promise<string>((resolve) => {
      resolveOriginalTitle = resolve;
    });
    mock.title.mockReturnValueOnce(originalTitle);
    await render();

    mock.title.mockResolvedValue("WorkBench · 日程验收");
    await act(async () => mock.titleChanged?.());
    const label = () => container.querySelector(".window-title-bar-label");
    expect(label()?.textContent).toBe("WorkBench · 日程验收");

    await act(async () => resolveOriginalTitle("WorkBench · 过期标题"));
    expect(label()?.textContent).toBe("WorkBench · 日程验收");

    mock.title.mockResolvedValue("WorkBench");
    await act(async () => mock.titleChanged?.());
    expect(label()).toBeNull();
  });

  it("收展侧栏时复用左侧按钮并更新无障碍属性", async () => {
    await render();
    const control = button("收起侧栏");
    const parent = container.querySelector(".window-title-bar-sidebar");
    expect(control.parentElement).toBe(parent);
    expect(control.getAttribute("aria-controls")).toBe("workbench-sidebar");
    expect(control.getAttribute("aria-expanded")).toBe("true");
    await act(async () => control.click());
    expect(toggle).toHaveBeenCalledTimes(1);
    await render(true);
    expect(button("展开侧栏")).toBe(control);
    expect(control.parentElement).toBe(parent);
    expect(control.getAttribute("aria-expanded")).toBe("false");
    await render(true, true);
    expect(control.disabled).toBe(true);
  });

  it("释放窗口监听器", async () => {
    await render();
    await act(async () => root.render(null));
    expect(mock.unlistenFocus).toHaveBeenCalledTimes(1);
    expect(mock.unlistenResize).toHaveBeenCalledTimes(1);
    expect(mock.unlistenTitle).toHaveBeenCalledTimes(1);
  });

  it("在浏览器预览中提供侧栏按钮", async () => {
    mock.desktop = false;
    await render();
    expect(button("收起侧栏")).toBeDefined();
    expect(container.querySelector(".window-caption-controls")).toBeNull();
    expect(mock.title).not.toHaveBeenCalled();
  });
});
