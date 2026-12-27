// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkbenchSdk, MODULE_CHANNEL_PARAM } from "@workbench/sdk";
import { ModuleLoader } from "../src/runtime/ModuleLoader";
import { argusModuleId, type ModuleRecord } from "../src/runtime/module-api";

const { invoke, isTauri, listen, enableAutostart, autostartEnabled } = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  isTauri: vi.fn<() => boolean>(),
  enableAutostart: vi.fn<() => Promise<void>>(),
  autostartEnabled: vi.fn<() => Promise<boolean>>(),
  listen:
    vi.fn<
      (
        event: string,
        handle: (event: { payload: { loadId: string } }) => void,
      ) => Promise<() => void>
    >(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/plugin-autostart", () => ({
  enable: enableAutostart,
  isEnabled: autostartEnabled,
}));

const record: ModuleRecord = {
  manifest: {
    id: "com.example.pomodoro",
    name: "番茄钟测试",
    version: "1.0.0",
    icon: "bell",
    accent: "teal",
    entry: "index.html",
    minHostVersion: "0.1.0",
    permissions: ["notifications"],
  },
  grants: ["notifications"],
  url: "http://wbpkg.localhost/com.example.pomodoro/synthetic-route/index.html",
};
const onBadge = vi.fn();
const monitorRecord: ModuleRecord = {
  ...record,
  manifest: { ...record.manifest, id: argusModuleId, name: "系统监控" },
};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockClear();
  isTauri.mockReset().mockReturnValue(false);
  listen.mockReset();
  enableAutostart.mockReset().mockResolvedValue(undefined);
  autostartEnabled.mockReset().mockResolvedValue(false);
  window.sessionStorage.clear();
  onBadge.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function frame() {
  return container.querySelector("iframe")!;
}

it("用 iframe 的真实窗口接收 SDK 请求，并按最新授权回复", async () => {
  await act(async () => root.render(<ModuleLoader record={record} onBadge={onBadge} />));
  const header = container.querySelector('[data-slot="page-header"]')!;
  expect(header.querySelector("h1")?.textContent).toBe("番茄钟测试");
  expect(header.textContent).not.toContain("Argus 官方发布页");
  expect(
    header.querySelector('[data-icon="bell"][data-accent="teal"][aria-hidden="true"]'),
  ).not.toBeNull();
  const iframe = frame();
  expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(iframe.getAttribute("referrerpolicy")).toBe("no-referrer");
  const source = iframe.contentWindow!;
  expect(source).not.toBeNull();
  const channel = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get(MODULE_CHANNEL_PARAM)!;
  const sdk = createWorkbenchSdk({
    channel,
    timeoutMs: 1_000,
    send: (data, port) =>
      window.dispatchEvent(
        new MessageEvent("message", { origin: "null", source, data, ports: [port] }),
      ),
  });
  try {
    await act(async () => {
      await sdk.notifications.send({ title: "番茄钟", body: "第一次合成通知" });
    });
    expect(container.querySelector('[role="status"]')?.textContent).toContain("第一次合成通知");
    expect(invoke).toHaveBeenCalledExactlyOnceWith("show_main");

    await act(async () =>
      root.render(<ModuleLoader record={{ ...record, grants: [] }} onBadge={onBadge} />),
    );
    await expect(
      sdk.notifications.send({ title: "番茄钟", body: "撤销授权后的合成通知" }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("撤销授权后的合成通知");
  } finally {
    sdk.dispose();
  }
});

async function mountNativeModule(module: ModuleRecord = monitorRecord) {
  isTauri.mockReturnValue(true);
  listen.mockResolvedValue(() => undefined);
  await act(async () => root.render(<ModuleLoader record={module} onBadge={onBadge} />));
}

function findButton(label: string) {
  return Array.from(container.querySelectorAll("button")).find(
    (button) => (button.getAttribute("aria-label") ?? button.textContent) === label,
  );
}

it("系统监控页头提示开机自启，移除发布页入口并保留原有 iframe 沙盒", async () => {
  await mountNativeModule();
  expect(container.textContent).not.toContain("Argus 官方发布页");
  expect(container.textContent).toContain("重启电脑也会在后台自动记录历史");
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(autostartEnabled).toHaveBeenCalledTimes(1);
  expect(enableAutostart).not.toHaveBeenCalled();
  await act(async () => findButton("开启开机自启")?.click());
  expect(enableAutostart).toHaveBeenCalledTimes(1);
  expect(findButton("开启开机自启")).toBeUndefined();
  expect(invoke).not.toHaveBeenCalled();
});

it("可以关闭提示，当前会话再次打开系统监控时继续隐藏", async () => {
  await mountNativeModule();
  expect(findButton("关闭开机自启提示")).toBeDefined();
  await act(async () => findButton("关闭开机自启提示")?.click());
  expect(container.textContent).not.toContain("重启电脑也会在后台自动记录历史");
  await act(async () => root.render(null));
  await mountNativeModule();
  expect(findButton("关闭开机自启提示")).toBeUndefined();
  expect(enableAutostart).not.toHaveBeenCalled();
});

it("已开启开机自启时隐藏提示", async () => {
  autostartEnabled.mockResolvedValue(true);
  await mountNativeModule();
  expect(autostartEnabled).toHaveBeenCalledTimes(1);
  expect(findButton("开启开机自启")).toBeUndefined();
});

it("只在系统监控模块检查开机自启", async () => {
  await mountNativeModule(record);
  expect(findButton("开启开机自启")).toBeUndefined();
  expect(autostartEnabled).not.toHaveBeenCalled();
});

it("开启开机自启失败时允许重试", async () => {
  enableAutostart.mockRejectedValueOnce(new Error("合成系统错误"));
  await mountNativeModule();
  await act(async () => findButton("开启开机自启")?.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("未能开启开机自启");
  expect(container.textContent).not.toContain("合成系统错误");
  await act(async () => findButton("开启开机自启")?.click());
  expect(enableAutostart).toHaveBeenCalledTimes(2);
  expect(findButton("开启开机自启")).toBeUndefined();
});

it.each([false, true])("从侧栏打开系统监控后的焦点转移（用户转移过焦点：%s）", async (moved) => {
  const sidebar = document.createElement("aside");
  sidebar.id = "workbench-sidebar";
  const opener = document.createElement("button");
  opener.dataset.workbenchId = argusModuleId;
  opener.setAttribute("aria-current", "page");
  const other = document.createElement("button");
  sidebar.append(opener, other);
  document.body.append(sidebar);
  try {
    opener.focus();
    const argus = {
      ...record,
      manifest: { ...record.manifest, id: argusModuleId, name: "系统监控" },
    };
    await act(async () => root.render(<ModuleLoader record={argus} onBadge={onBadge} />));
    if (moved) other.focus();
    await act(async () => frame().dispatchEvent(new Event("load")));
    expect(document.activeElement).toBe(moved ? other : frame());
  } finally {
    sidebar.remove();
  }
});

it.each([
  { id: argusModuleId, acceptsFourth: true },
  { id: "com.royce.workbench.cs2", acceptsFourth: true },
  { id: "com.royce.workbench.finance", acceptsFourth: false },
  { id: "com.example.other", acceptsFourth: false },
])("$id 的启动频率允许第四次引擎启动：$acceptsFourth", async ({ id, acceptsFourth }) => {
  await act(async () =>
    root.render(
      <ModuleLoader
        record={{
          ...record,
          manifest: { ...record.manifest, id, permissions: ["engine"] },
          grants: ["engine"],
        }}
        onBadge={onBadge}
      />,
    ),
  );
  const iframe = frame();
  const channel = new URLSearchParams(new URL(iframe.src).hash.slice(1)).get(MODULE_CHANNEL_PARAM)!;
  const sdk = createWorkbenchSdk({
    channel,
    timeoutMs: 1_000,
    send: (data, port) =>
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "null",
          source: iframe.contentWindow,
          data,
          ports: [port],
        }),
      ),
  });
  try {
    const start = () => sdk.engine.start({ input: { command: "status" } });
    await start();
    await start();
    await start();
    if (acceptsFourth) await start();
    else await expect(start()).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(invoke).toHaveBeenCalledTimes(acceptsFourth ? 4 : 3);
  } finally {
    sdk.dispose();
  }
});

it("加载中显示状态，成功后展示模块并取消超时", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => root.render(<ModuleLoader record={record} onBadge={onBadge} />));
  expect(container.querySelector('[role="status"]')?.textContent).toContain("正在加载模块");
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  expect(frame().classList.contains("invisible")).toBe(true);
  await act(async () => frame().dispatchEvent(new Event("load")));
  expect(container.querySelector('[role="status"]')).toBeNull();
  expect(frame().classList.contains("invisible")).toBe(false);
  await act(async () => vi.advanceTimersByTime(12_000));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it("加载失败或超时后可以重试，每次重试都挂载新的沙盒 iframe", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => root.render(<ModuleLoader record={record} onBadge={onBadge} />));
  const first = frame();
  await act(async () => first.dispatchEvent(new Event("error")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("无法读取模块页面");
  expect(frame()).toBeNull();
  await act(async () => container.querySelector("button")!.click());
  const second = frame();
  expect(second).not.toBe(first);
  expect(second.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(new URL(second.src).hash).not.toBe(new URL(first.src).hash);
  await act(async () => vi.advanceTimersByTime(12_000));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("等待模块启动超时");
  await act(async () => container.querySelector("button")!.click());
  expect(frame()).not.toBe(second);
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
});

it("宿主订阅就绪后才挂载 iframe，并按本次加载 ID 接收入口读取失败", async () => {
  isTauri.mockReturnValue(true);
  const stop = vi.fn();
  let subscribed!: (unlisten: () => void) => void;
  listen.mockReturnValueOnce(
    new Promise((resolve) => {
      subscribed = resolve;
    }),
  );
  listen.mockResolvedValue(stop);
  await act(async () => root.render(<ModuleLoader record={record} onBadge={onBadge} />));
  expect(frame()).toBeNull();
  expect(listen).toHaveBeenCalledExactlyOnceWith("module-entry-failed", expect.any(Function));
  await act(async () => subscribed(stop));
  const first = frame();
  const loadId = new URL(first.src).searchParams.get("wb-load")!;
  const dispatch = listen.mock.calls[0]![1];
  await act(async () => first.dispatchEvent(new Event("load")));
  await act(async () => dispatch({ payload: { loadId: "other-attempt" } }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  await act(async () => dispatch({ payload: { loadId } }));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("无法读取模块页面");
  await act(async () => container.querySelector("button")!.click());
  expect(stop).toHaveBeenCalledOnce();
  expect(new URL(frame().src).searchParams.get("wb-load")).not.toBe(loadId);
  await act(async () => dispatch({ payload: { loadId } }));
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
