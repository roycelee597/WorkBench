// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ArgusOverlayPanel } from "../src/shell/ArgusOverlayPanel";
import type { ArgusOverlayBounds, ArgusOverlayStatus } from "../src/shell/argus-overlay-api";

const mock = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke }));

const prefix = "plugin:argus-overlay|argus_overlay_";
const area = { x: 224, y: 40, width: 660, height: 480, scale: 1 };
let root: Root;
let container: HTMLDivElement;
let toolbar: HTMLDivElement;
let native: ArgusOverlayStatus;
let nextFrame: FrameRequestCallback | undefined;

class TestResizeObserver {
  observe() {}
  disconnect() {}
}

function mockNative(
  command: string,
  parameters?: { bounds?: ArgusOverlayBounds; height?: number | null },
) {
  if (command === `${prefix}start`) native = { ...native, state: "overlaid" };
  if (command === `${prefix}stop`) native = { state: "idle" };
  if (command === `${prefix}update`)
    native = { ...native, state: parameters?.bounds ? "overlaid" : "hidden" };
  if (command === `${prefix}crop`)
    native = parameters?.height
      ? { ...native, cropHeight: parameters.height }
      : { state: native.state };
  return Promise.resolve(native);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.stubGlobal("matchMedia", () => new EventTarget());
  vi.stubGlobal("devicePixelRatio", 1);
  nextFrame = undefined;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    nextFrame = callback;
    return 1;
  });
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {
    nextFrame = undefined;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new window.DOMRect(area.x, area.y, area.width, area.height),
  );
  native = { state: "idle" };
  mock.invoke.mockReset().mockImplementation(mockNative);
  container = document.createElement("div");
  toolbar = document.createElement("div");
  document.body.append(toolbar, container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  toolbar.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(active: boolean, initialStatus: ArgusOverlayStatus = { state: "idle" }) {
  await act(async () =>
    root.render(
      <ArgusOverlayPanel active={active} controls={toolbar} initialStatus={initialStatus} />,
    ),
  );
}

function button(label: string) {
  const target = [...document.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );
  if (!target) throw new Error(`未找到按钮 ${label}`);
  return target;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

it("未安装 Argus 时仅显示提示", async () => {
  await render(true, { state: "unavailable" });
  expect(container.textContent).toContain("未找到已安装的 Argus");
  expect(document.querySelector("button")).toBeNull();
  expect(mock.invoke).not.toHaveBeenCalled();
});

it("从标题栏退出覆盖，切换工作台时仅隐藏窗口", async () => {
  await render(true);
  await click("开始覆盖");
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}start`, { bounds: area });
  expect(toolbar.contains(button("退出覆盖"))).toBe(true);
  await render(false);
  expect(toolbar.querySelector("button")).toBeNull();
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: null });
  await render(true);
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: area });
  await click("退出覆盖");
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}stop`, undefined);
});

it("侧栏宽度与 DPI 改变后只发送最新的内容区坐标", async () => {
  await render(true);
  await click("开始覆盖");
  vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
    new window.DOMRect(64, 40, 820, 520),
  );
  vi.stubGlobal("devicePixelRatio", 1.5);
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    nextFrame?.(0);
  });
  expect(mock.invoke).toHaveBeenCalledTimes(2);
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, {
    bounds: { x: 64, y: 40, width: 820, height: 520, scale: 1.5 },
  });
});

it("WebView 隐藏时立即隐藏 Argus，重新可见时恢复覆盖", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  await render(true);
  await click("开始覆盖");
  visibility.mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange")));
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: null });
  visibility.mockReturnValue("visible");
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
    nextFrame?.(0);
  });
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: area });
});

it("Argus 自行进入托盘后可从标题栏重新显示，离开页面时还原", async () => {
  vi.useFakeTimers();
  await render(true);
  await click("开始覆盖");
  native = { state: "hidden" };
  await act(async () => vi.advanceTimersByTimeAsync(800));
  expect(toolbar.contains(button("显示 Argus"))).toBe(true);
  await click("显示 Argus");
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}start`, { bounds: area });
  await act(async () => window.dispatchEvent(new Event("pagehide")));
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}stop`, undefined);
});

it("请求尚未返回时切到其他工作台，覆盖完成后立即隐藏", async () => {
  let completeStart: ((status: ArgusOverlayStatus) => void) | undefined;
  mock.invoke.mockImplementationOnce(
    () =>
      new Promise<ArgusOverlayStatus>((resolve) => {
        completeStart = resolve;
      }),
  );
  await render(true);
  await click("开始覆盖");
  await render(false);
  expect(mock.invoke).toHaveBeenCalledTimes(1);
  await act(async () => completeStart?.({ state: "overlaid" }));
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}update`, { bounds: null });
});

it("退出等待正在发送的坐标更新，避免更新在还原后重新显示 Argus", async () => {
  await render(true);
  await click("开始覆盖");
  let completeUpdate: ((status: ArgusOverlayStatus) => void) | undefined;
  mock.invoke.mockImplementationOnce(
    () =>
      new Promise<ArgusOverlayStatus>((resolve) => {
        completeUpdate = resolve;
      }),
  );
  vi.stubGlobal("devicePixelRatio", 1.25);
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    nextFrame?.(0);
  });
  await click("退出覆盖");
  expect(mock.invoke).toHaveBeenCalledTimes(2);
  await act(async () => completeUpdate?.({ state: "overlaid" }));
  expect(mock.invoke).toHaveBeenCalledTimes(3);
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}stop`, undefined);
});

it("可裁剪并恢复 Argus 的标题栏", async () => {
  await render(true);
  await click("开始覆盖");
  await click("裁剪标题栏");
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}crop`, { height: 38 });
  await click("恢复标题栏");
  expect(mock.invoke).toHaveBeenLastCalledWith(`${prefix}crop`, { height: null });
});
