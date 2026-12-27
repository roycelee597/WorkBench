// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchError } from "@workbench/sdk";
import { ArgusWorkbench } from "./ArgusWorkbench";
import type { ArgusApi, ArgusResponse } from "./api";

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

describe("系统监控页面", () => {
  it("五页直接读取本机数据，空历史提示采样间隔", async () => {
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
        case "history":
          return {
            ...ready,
            source: "windows",
            metric: null,
            metrics: { metrics: [] },
            series: { at: [], series: {}, gaps: [] },
            events: { events: [] },
            processes: { listed: 0, processes: [] },
          };
        default:
          throw new Error(`未预期的命令 ${input.command}`);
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
    await choose("历史");
    expect(container.textContent).toContain("正在积累历史记录，每 10 秒采样一次。");
    expect(container.textContent).not.toContain("Argus");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(requestCounts(api, "history")).toBe(1);
    expect(requestCounts(api, "status")).toBe(0);
    await choose("进程");
    expect(container.textContent).toContain("合成进程");
  });

  it("从历史曲线和高占用事件查询采样时刻，点击断档时不查询", async () => {
    const first = "2026-12-27T04:10:00.000Z";
    const peak = "2026-12-27T04:40:00.000Z";
    const momentResponse = deferred();
    const api = mockApi(async (input) => {
      if (input.command === "history") {
        return {
          ...ready,
          from: "2026-12-27T04:00:00Z",
          to: "2026-12-27T05:00:00Z",
          metric: "cpu",
          metrics: { metrics: [{ key: "cpu", unit: "percent" }] },
          series: {
            at: [first, "2026-12-27T04:20:00Z", peak, "2026-12-27T04:50:00Z"],
            series: { cpu: { mean: [16, 20, 95, 45], max: [17, 22, 97, 54] } },
            gaps: [{ from: "2026-12-27T04:21:00Z", to: "2026-12-27T04:39:00Z" }],
          },
          events: {
            events: [
              {
                kind: "highUsage",
                from: peak,
                to: peak,
                peakAt: peak,
                resource: "cpu",
                peak: 97,
                unit: "%",
              },
            ],
          },
        };
      }
      if (input.command === "history_moment") {
        if (input.timestamp === Date.parse(peak)) return momentResponse.promise;
        return {
          ...ready,
          moment: {
            at: first,
            system: { cpu: 16 },
            processes: [{ name: "合成采样进程", pid: 23 }],
          },
        };
      }
      return ready;
    });
    await mount(api);
    await choose("历史");
    const chart = container.querySelector<SVGElement>('[aria-label="历史指标曲线"]')!;
    expect(chart.querySelectorAll("polyline")).toHaveLength(2);
    expect(chart.querySelector('[data-testid="history-gap"]')).not.toBeNull();
    expect(container.textContent).toContain("未记录时段（1 段）");
    const sortOptions = Array.from(
      container.querySelectorAll('[aria-label="历史进程排序"] option'),
      (option) => option.textContent,
    );
    expect(sortOptions).toEqual(["平均 CPU", "CPU 峰值", "内存峰值", "平均 GPU"]);
    vi.spyOn(chart, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 600, 160));
    const clickChart = (clientX: number) =>
      act(() => chart.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX })));
    clickChart(300);
    await advance();
    expect(requestCounts(api, "history_moment")).toBe(0);
    clickChart(100);
    await advance();
    expect(container.textContent).toContain("合成采样进程");
    expect(container.textContent).toContain("16%");

    const event = container.querySelector<HTMLButtonElement>(".monitor-events button");
    expect(event?.textContent).toContain("97%");
    act(() => event?.click());
    await advance();
    expect(container.textContent).not.toContain("合成采样进程");
    await act(async () =>
      momentResponse.resolve({
        ...ready,
        moment: {
          at: peak,
          system: { cpu: 97 },
          processes: [{ name: "合成高占用进程", pid: 28, gpuPercent: 84 }],
        },
      }),
    );
    expect(container.textContent).toContain("合成高占用进程");
    expect(container.textContent).toContain("84%");
    expect(requestCounts(api, "history")).toBe(1);
    expect(
      api.request.mock.calls
        .map(([input]) => input)
        .filter((input) => input.command === "history_moment"),
    ).toEqual(
      [first, peak].map((at) => ({ command: "history_moment", timestamp: Date.parse(at) })),
    );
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

  it("Windows 读取超时显示可重试提示", async () => {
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

  it("切页取消旧请求，迟到的数据不会盖掉当前页面", async () => {
    const slow = deferred();
    const api = mockApi((input) =>
      input.command === "processes" ? slow.promise : Promise.resolve(ready),
    );
    await mount(api);
    await choose("性能");
    const processCall = api.request.mock.calls.find(([request]) => request.command === "processes");
    expect(processCall?.[1].aborted).toBe(true);
    expect(requestCounts(api, "overview")).toBe(0);
    await act(async () =>
      slow.resolve({ ...ready, processes: { processes: [{ name: "迟到的合成进程", pid: 2 }] } }),
    );
    await advance();
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("性能");
    expect(container.textContent).not.toContain("迟到的合成进程");
    expect(requestCounts(api, "overview")).toBe(1);
  });

  it("历史库读取失败后可以重试", async () => {
    let failed = false;
    const api = mockApi(async (input) => {
      if (input.command === "history" && !failed) {
        failed = true;
        throw new WorkbenchError("MONITOR_HISTORY_UNAVAILABLE", "合成引擎错误");
      }
      return ready;
    });
    await mount(api);
    await choose("历史");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "暂时无法访问本机历史记录，请重试",
    );
    expect(container.textContent).not.toContain("合成引擎错误");
    act(() => container.querySelector<HTMLButtonElement>(".argus-notice button")?.click());
    await advance();
    expect(requestCounts(api, "history")).toBe(2);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).toContain("正在积累历史记录");
  });
});
