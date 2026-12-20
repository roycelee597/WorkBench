// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArgusEmbedPanel } from "../src/shell/ArgusEmbedPanel";
import type { ArgusEmbedState } from "../src/shell/argus-embed-api";

const mock = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));

const prefix = "plugin:argus-embed|argus_embed_";
let root: Root;
let container: HTMLDivElement;
let nativeState: ArgusEmbedState;
let frameCallback: FrameRequestCallback | undefined;
const initialArea = { x: 224, y: 88, width: 660, height: 480, scale: 1 };

class TestResizeObserver {
  observe() {}
  disconnect() {}
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.stubGlobal("matchMedia", () => new EventTarget());
  vi.stubGlobal("devicePixelRatio", 1);
  frameCallback = undefined;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frameCallback = callback;
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    frameCallback = undefined;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new window.DOMRect(initialArea.x, initialArea.y, initialArea.width, initialArea.height),
  );
  nativeState = "idle";
  mock.invoke
    .mockReset()
    .mockImplementation((command: string, parameters?: { bounds: unknown }) => {
      if (command === `${prefix}start`) nativeState = "embedded";
      if (command === `${prefix}stop`) nativeState = "idle";
      if (command === `${prefix}update`) nativeState = parameters?.bounds ? "embedded" : "hidden";
      return Promise.resolve({ state: nativeState });
    });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(active: boolean, initialState: ArgusEmbedState = "idle") {
  await act(async () =>
    root.render(<ArgusEmbedPanel active={active} initialStatus={{ state: initialState }} />),
  );
}

function button(text: string) {
  const target = Array.from(container.querySelectorAll("button")).find(
    (node) => node.textContent === text,
  );
  if (!target) throw new Error(`未找到按钮 ${text}`);
  return target;
}

it("未安装 Argus 时只显示提示", async () => {
  await render(true, "unavailable");
  expect(container.textContent).toContain("未找到已安装的 Argus");
  expect(button("开始嵌入").disabled).toBe(true);
  expect(mock.invoke).not.toHaveBeenCalled();
});

it("切换工作台隐藏原生窗口，切回时显示，退出时还原", async () => {
  await render(true);
  await act(async () => button("开始嵌入").click());
  expect(mock.invoke).toHaveBeenCalledWith(`${prefix}start`, { bounds: initialArea });
  await render(false);
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: null });
  await render(true);
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: initialArea });
  await act(async () => button("退出嵌入").click());
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}stop`, undefined);
});

it("侧栏改变位置和屏幕缩放后发送最新的 CSS 坐标和比例", async () => {
  await render(true);
  await act(async () => button("开始嵌入").click());
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new window.DOMRect(64, 88, 820, 520),
  );
  vi.stubGlobal("devicePixelRatio", 1.5);
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    frameCallback?.(0);
  });
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, {
    bounds: { x: 64, y: 88, width: 820, height: 520, scale: 1.5 },
  });
});

it("WebView 隐藏后立即暂停，恢复绘制时重新显示", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await render(true);
  await act(async () => button("开始嵌入").click());
  visibility.mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: null });
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    frameCallback?.(0);
  });
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: initialArea });
});

it("原生窗口自行隐藏后可重新显示，离开页面时还原", async () => {
  vi.useFakeTimers();
  await render(true);
  await act(async () => button("开始嵌入").click());
  nativeState = "hidden";
  await act(async () => vi.advanceTimersByTimeAsync(800));
  expect(container.textContent).toContain("Argus 窗口已隐藏");
  await act(async () => button("显示 Argus").click());
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}start`, { bounds: initialArea });
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}stop`, undefined);
});
