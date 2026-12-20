// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkbenchSdk, MODULE_CHANNEL_PARAM } from "@workbench/sdk";
import { ModuleLoader } from "../src/runtime/ModuleLoader";
import { argusModuleId, type ModuleRecord } from "../src/runtime/module-api";

const { invoke, isTauri, listen } = vi.hoisted(() => ({
  invoke: vi.fn(async () => undefined),
  isTauri: vi.fn<() => boolean>(),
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
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  invoke.mockClear();
  isTauri.mockReset().mockReturnValue(false);
  listen.mockReset();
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

it("系统监控从宿主页头打开固定的 Argus 发布页，保留原有 iframe 沙盒", async () => {
  const argus = {
    ...record,
    manifest: { ...record.manifest, id: argusModuleId, name: "系统监控" },
  };
  await act(async () => root.render(<ModuleLoader record={argus} onBadge={onBadge} />));
  const button = container.querySelector<HTMLButtonElement>('[data-slot="page-header"] button')!;
  expect(button.textContent).toBe("Argus 官方发布页");
  expect(frame().getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  await act(async () => button.click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith("module_open_argus_releases");

  invoke.mockRejectedValueOnce(new Error("shell test error"));
  await act(async () => button.click());
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("无法打开系统浏览器");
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
