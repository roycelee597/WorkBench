// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorEnhancedData } from "./MonitorEnhancedData";

const mock = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mock.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async () => () => undefined }));
vi.mock("./use-modules", () => ({ describeModuleError: (cause: unknown) => String(cause) }));

let root: Root;
let container: HTMLDivElement;
let status: string;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  status = "notInstalled";
  mock.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "disk_enhanced_status") return status;
    status = command === "disk_enhanced_enable" ? "ready" : "notInstalled";
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function click(label: string) {
  const button = [...document.body.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (!button) throw new Error(`找不到控件 ${label}`);
  await act(async () => button.click());
}

it("只有宿主确认后才请求安装服务", async () => {
  await act(async () => root.render(<MonitorEnhancedData location="view" />));
  await click("开启增强数据");
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("磁盘读取和写入字节数");
  expect(mock.invoke).not.toHaveBeenCalledWith("disk_enhanced_enable");
  await click("取消");
  expect(mock.invoke).not.toHaveBeenCalledWith("disk_enhanced_enable");
  await click("开启增强数据");
  await click("继续并授权");
  expect(mock.invoke).toHaveBeenCalledWith("disk_enhanced_enable");
});

it("待清理状态启动时只显示提醒，确认后才请求卸载", async () => {
  status = "cleanupPending";
  await act(async () => root.render(<MonitorEnhancedData location="pending" />));
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("仍待卸载");
  expect(mock.invoke).not.toHaveBeenCalledWith("disk_enhanced_disable");
  await click("重试卸载增强数据");
  await click("继续并授权");
  expect(mock.invoke).toHaveBeenCalledWith("disk_enhanced_disable");
  expect(container.textContent).toBe("");
});
