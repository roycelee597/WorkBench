// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArgusWorkbench } from "./ArgusWorkbench";
import type { ArgusApi, ArgusRequest, ArgusResponse, ArgusStatus } from "./api";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ready: ArgusResponse = { status: "ready" };

function mockApi(respond: ArgusApi["request"] = async () => ready) {
  return { request: vi.fn(respond) };
}

async function advance(time = 1) {
  await act(async () => vi.advanceTimersByTimeAsync(time));
}

async function mount(api: ArgusApi) {
  act(() => root.render(<ArgusWorkbench api={api} />));
  await advance();
}

async function choose(name: string) {
  const tab = [...container.querySelectorAll('[role="tab"]')].find(
    (element) => element.textContent === name,
  );
  expect(tab).toBeDefined();
  act(() => {
    tab?.dispatchEvent(new MouseEvent("mousedown", { button: 0, bubbles: true }));
  });
  await advance();
}

function requestCounts(api: ReturnType<typeof mockApi>, command: string) {
  return api.request.mock.calls.filter(([params]) => params.command === command).length;
}

function deferred() {
  let resolve!: (value: ArgusResponse) => void;
  const promise = new Promise<ArgusResponse>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

describe("系统监控页面与引导", () => {
  it.each([
    ["not_installed", "尚未安装 Argus"],
    ["not_running", "Argus 未运行"],
    ["ai_access_off", "Argus 的 AI 访问未开启"],
    ["busy", "Argus 正忙"],
    ["version_mismatch", "Argus 版本不一致"],
  ] as const)("在 %s 状态显示中文引导", async (status, title) => {
    const api = mockApi(async () => ({ status }));
    await mount(api);
    expect(container.querySelector("h1")?.textContent).toBe(title);
    expect(container.querySelector("button")?.textContent).toBe("重新检测");
    expect(container.querySelector('[role="tab"]')).toBeNull();
    expect(requestCounts(api, "status")).toBe(1);
    expect(requestCounts(api, "processes")).toBe(0);
  });

  it("正忙时自动检测且恢复后加载进程页", async () => {
    let status: ArgusStatus = "busy";
    const api = mockApi(async () => ({ status }));
    await mount(api);
    status = "ready";
    await advance(3_000);
    expect(requestCounts(api, "status")).toBe(2);
    expect(requestCounts(api, "processes")).toBe(1);
  });

  it("切换五个页面并只手动刷新服务页", async () => {
    const api = mockApi();
    await mount(api);
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("进程");
    for (const [name, command] of [
      ["性能", "overview"],
      ["历史", "history"],
      ["服务", "services"],
      ["启动", "startup"],
    ] as const) {
      await choose(name);
      expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(name);
      expect(requestCounts(api, command)).toBe(1);
    }
    await choose("服务");
    await advance(10_000);
    expect(requestCounts(api, "services")).toBe(2);
    act(() =>
      [...container.querySelectorAll("button")]
        .find((button) => button.textContent === "刷新")
        ?.click(),
    );
    await advance();
    expect(requestCounts(api, "services")).toBe(3);
  });

  it("以三秒为间隔刷新，失焦和最小化时暂停，恢复时立即读取", async () => {
    const api = mockApi();
    await mount(api);
    await advance(2_998);
    expect(requestCounts(api, "processes")).toBe(1);
    await advance();
    expect(requestCounts(api, "processes")).toBe(2);
    act(() => window.dispatchEvent(new Event("blur")));
    await advance(6_000);
    expect(requestCounts(api, "processes")).toBe(2);
    act(() => window.dispatchEvent(new Event("focus")));
    await advance();
    expect(requestCounts(api, "processes")).toBe(3);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await advance(6_000);
    expect(requestCounts(api, "processes")).toBe(3);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await advance();
    expect(requestCounts(api, "processes")).toBe(4);
  });

  it("等待当前请求结束再开始下一轮", async () => {
    const slow = deferred();
    const api = mockApi((input) =>
      input.command === "processes" ? slow.promise : Promise.resolve(ready),
    );
    await mount(api);
    await advance(9_000);
    expect(requestCounts(api, "processes")).toBe(1);
    await act(async () => slow.resolve(ready));
    await advance();
    expect(requestCounts(api, "processes")).toBe(2);
  });

  it("切页取消旧请求，迟到的状态不会盖掉当前页面", async () => {
    const slow = deferred();
    const api = mockApi((input) =>
      input.command === "processes" ? slow.promise : Promise.resolve(ready),
    );
    await mount(api);
    await choose("性能");
    const processCall = api.request.mock.calls.find(([request]) => request.command === "processes");
    expect(processCall?.[1].aborted).toBe(true);
    expect(requestCounts(api, "overview")).toBe(0);
    await act(async () => slow.resolve({ status: "not_running" }));
    await advance();
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("性能");
    expect(container.textContent).not.toContain("Argus 未运行");
    expect(requestCounts(api, "overview")).toBe(1);
  });

  it("重新检测后显示页面", async () => {
    const query = vi.fn<(input: ArgusRequest) => ArgusResponse>();
    query.mockReturnValueOnce({ status: "not_running" }).mockReturnValue(ready);
    const api = mockApi(async (input) => query(input));
    await mount(api);
    act(() => container.querySelector("button")?.click());
    await advance();
    expect(requestCounts(api, "status")).toBe(2);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(5);
  });
});
