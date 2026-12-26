// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchError } from "@workbench/sdk";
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
    const api = mockApi(async (input) => (input.command === "status" ? { status } : ready));
    await mount(api);
    expect(requestCounts(api, "status")).toBe(0);
    await choose("历史");
    expect(container.querySelector("h1")?.textContent).toBe(title);
    expect(container.querySelector(".argus-guide button")?.textContent).toBe("重新检测");
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(5);
    expect(requestCounts(api, "status")).toBe(1);
    expect(requestCounts(api, "history")).toBe(0);
  });

  it("Argus 正忙时在历史页自动检测且恢复后加载历史", async () => {
    let status: ArgusStatus = "busy";
    const api = mockApi(async (input) => (input.command === "status" ? { status } : ready));
    await mount(api);
    await choose("历史");
    status = "ready";
    await advance(3_000);
    expect(requestCounts(api, "status")).toBe(2);
    expect(requestCounts(api, "history")).toBe(1);
  });

  it("Argus 不可用时原生四页读取 Windows，历史保留原引导", async () => {
    const api = mockApi(async (input) => {
      switch (input.command) {
        case "processes":
          return { ...ready, processes: { processes: [{ name: "合成进程", pid: 1 }] } };
        case "overview":
          return { ...ready, overview: { cpu: { name: "合成 CPU" } } };
        case "services":
          return { ...ready, services: { services: [{ name: "合成服务" }] } };
        case "startup":
          return { ...ready, startup: { items: [{ name: "合成启动项" }] } };
        case "status":
          return { status: "not_installed" };
        default:
          return ready;
      }
    });
    await mount(api);
    expect(container.textContent).toContain("合成进程");
    for (const [page, text] of [
      ["性能", "合成 CPU"],
      ["服务", "合成服务"],
      ["启动", "合成启动项"],
    ] as const) {
      await choose(page);
      expect(container.textContent).toContain(text);
    }
    expect(requestCounts(api, "status")).toBe(0);
    await choose("历史");
    expect(container.textContent).toContain("尚未安装 Argus");
    await choose("进程");
    expect(container.textContent).toContain("合成进程");
  });

  it("收完全部页后向界面发布完整进程和服务列表", async () => {
    const secondPage = deferred();
    const api = mockApi((input) => {
      if (input.command === "processes") {
        return input.cursor === "next"
          ? secondPage.promise
          : Promise.resolve({
              ...ready,
              nextCursor: "next",
              processes: { processes: [{ name: "第一页", pid: 10, cpuPercent: 1 }] },
            });
      }
      return Promise.resolve({
        ...ready,
        nextCursor: input.cursor ? null : "services-next",
        services: { services: [{ name: input.cursor ? "服务末页" : "服务首页" }] },
      });
    });
    await mount(api);
    expect(requestCounts(api, "processes")).toBe(2);
    expect(container.textContent).not.toContain("第一页");
    await act(async () => {
      secondPage.resolve({
        ...ready,
        nextCursor: null,
        processes: { processes: [{ name: "进程末页", pid: 11, cpuPercent: 10 }] },
      });
    });
    expect(
      [...container.querySelectorAll('th[scope="row"]')].map((cell) => cell.textContent),
    ).toEqual(["进程末页", "第一页"]);
    await choose("服务");
    expect(container.textContent).toContain("服务首页");
    expect(container.textContent).toContain("服务末页");
  });

  it("Windows 读取超时显示可重试提示，重试独立于 Argus 状态", async () => {
    let failed = false;
    const api = mockApi(async () => {
      if (!failed) {
        failed = true;
        throw new WorkbenchError("WINDOWS_TIMEOUT", "测试内部信息");
      }
      return { ...ready, processes: { processes: [{ name: "重新读取", pid: 10 }] } };
    });
    await mount(api);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "读取 Windows 系统数据超时",
    );
    expect(container.textContent).not.toContain("测试内部信息");
    act(() => container.querySelector<HTMLButtonElement>(".argus-notice button")?.click());
    await advance();
    expect(container.textContent).toContain("重新读取");
    expect(requestCounts(api, "status")).toBe(0);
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
    vi.mocked(document.hasFocus).mockReturnValue(false);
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
    const api = mockApi(async (input) => (input.command === "status" ? query(input) : ready));
    await mount(api);
    await choose("历史");
    act(() => container.querySelector<HTMLButtonElement>(".argus-guide button")?.click());
    await advance();
    expect(requestCounts(api, "status")).toBe(2);
    expect(container.querySelectorAll('[role="tab"]')).toHaveLength(5);
    expect(container.textContent).not.toContain("Argus 未运行");
  });
});
