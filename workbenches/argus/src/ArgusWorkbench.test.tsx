// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { fireEvent, within } from "@testing-library/dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkbenchError, type JsonValue } from "@workbench/sdk";
import { ArgusWorkbench } from "./ArgusWorkbench";
import type { ArgusApi, ArgusRealtimeApi, ArgusResponse } from "./api";
import type { ConnectionRow } from "./views/monitor-data";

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
    const viewPicker = within(container).getByRole("group", { name: "进程显示方式" });
    act(() => fireEvent.click(within(viewPicker).getByRole("button", { name: "列表" })));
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

  it("逐页等待桥接额度后重试一次，切走时取消等待", async () => {
    let denied = false;
    const api = mockApi(async (input) => {
      if (input.command !== "services") return ready;
      if (!input.cursor) {
        return { ...ready, services: { services: [{ name: "合成服务甲" }] }, nextCursor: "more" };
      }
      if (!denied) {
        denied = true;
        throw new WorkbenchError("RATE_LIMITED", "合成限流");
      }
      return { ...ready, services: { services: [{ name: "合成服务乙" }] } };
    });
    await mount(api);
    await choose("服务");
    await advance(9_900);
    expect(requestCounts(api, "services")).toBe(2);
    expect(container.textContent).not.toContain("合成服务甲");
    await advance(100);
    expect(requestCounts(api, "services")).toBe(3);
    expect(container.textContent).toContain("合成服务甲");
    expect(container.textContent).toContain("合成服务乙");

    await choose("启动");
    denied = false;
    await choose("服务");
    expect(requestCounts(api, "services")).toBe(5);
    await choose("进程");
    await advance(10_000);
    expect(requestCounts(api, "services")).toBe(5);
  });

  it("三秒回退轮询在窗口可见时不受失焦影响，隐藏暂停并在恢复时立即读取", async () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    const api = mockApi();
    await mount(api);
    await advance(2_998);
    expect(requestCounts(api, "processes")).toBe(1);
    await advance();
    expect(requestCounts(api, "processes")).toBe(2);
    act(() => window.dispatchEvent(new Event("blur")));
    await advance(6_000);
    expect(requestCounts(api, "processes")).toBe(4);
    act(() => window.dispatchEvent(new Event("focus")));
    await advance();
    expect(requestCounts(api, "processes")).toBe(4);
    vi.mocked(document.hasFocus).mockReturnValue(false);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await advance(6_000);
    expect(requestCounts(api, "processes")).toBe(4);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await advance();
    expect(requestCounts(api, "processes")).toBe(5);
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

function mockRealtime(respond?: ArgusApi["request"], failedStart?: () => never) {
  type FrameListener = Parameters<ArgusRealtimeApi["subscribe"]>[0];
  let listener: FrameListener | undefined;
  let onVisibility: ((visible: boolean) => void) | undefined;
  let consecutive = 0;
  let sessionId: string | undefined;
  const configure = vi.fn<ArgusRealtimeApi["configure"]>(async (options) => {
    if (options === null) {
      sessionId = undefined;
      return null;
    }
    if (failedStart) failedStart();
    sessionId ??= `会话-${++consecutive}`;
    return { sessionId };
  });
  const realtime: ArgusRealtimeApi = {
    configure,
    subscribe(callback) {
      listener = callback;
      return () => {
        listener = undefined;
      };
    },
    subscribeVisibility(callback) {
      onVisibility = callback;
      return () => {
        onVisibility = undefined;
      };
    },
  };
  return {
    ...mockApi(respond),
    realtime,
    configure,
    get sessionId() {
      return sessionId;
    },
    emit(frame: JsonValue, from = sessionId) {
      act(() => {
        if (from) listener?.({ sessionId: from, frame });
      });
    },
    visibility(visible: boolean) {
      act(() => onVisibility?.(visible));
    },
  };
}

function sampleFrame(seq: number, update: Record<string, JsonValue> = {}) {
  return {
    type: "sample",
    seq,
    sampledAt: 1_780_000_000_000 + seq * 1_000,
    overview: {
      cpu: { name: "合成实时 CPU", usagePercent: 27, logicalProcessorPercents: [15, 35] },
    },
    processesRequested: true,
    pid: null,
    process: null,
    processPages: 0,
    ...update,
  };
}

function processPage(seq: number, index: number, name: string, pid: number) {
  return { type: "processes", seq, index, rows: [{ name, pid, cpuPercent: 3 }] };
}

describe("系统监控实时会话", () => {
  it("收齐同一轮分片再替换列表，切页保留曲线数据且不再发起单次查询", async () => {
    const api = mockRealtime();
    await mount(api);
    expect(api.configure).toHaveBeenCalledExactlyOnceWith({ processes: true, pid: null });
    api.emit(sampleFrame(1, { processPages: 1 }));
    api.emit(processPage(1, 0, "旧合成进程", 42));
    expect(container.textContent).toContain("旧合成进程");

    api.emit(sampleFrame(2, { processPages: 2 }));
    api.emit(processPage(2, 1, "实时后页", 43));
    api.emit(processPage(1, 0, "过期分片", 44));
    expect(container.textContent).toContain("旧合成进程");
    expect(container.textContent).not.toContain("实时后页");
    api.emit(processPage(2, 0, "实时首页", 42));
    expect(container.textContent).toContain("实时首页");
    expect(container.textContent).toContain("实时后页");
    expect(container.textContent).not.toContain("旧合成进程");
    expect(container.textContent).not.toContain("过期分片");

    const sessionId = api.sessionId;
    await choose("性能");
    expect(api.configure).toHaveBeenLastCalledWith({ processes: false, pid: null });
    expect(api.sessionId).toBe(sessionId);
    expect(container.textContent).toContain("合成实时 CPU");
    expect(container.textContent).not.toContain("正在读取系统数据");
    expect(within(container).getByRole("img", { name: /CPU\s*性能曲线/ }).tagName).toBe("CANVAS");
    await choose("历史");
    api.emit(
      sampleFrame(3, {
        processesRequested: false,
        overview: { cpu: { name: "跨标签更新的合成 CPU", usagePercent: 23 } },
      }),
    );
    await choose("性能");
    expect(container.textContent).toContain("跨标签更新的合成 CPU");
    await choose("进程");
    expect(container.textContent).toContain("实时首页");
    expect(api.request.mock.calls.map(([input]) => input.command)).toEqual(["history"]);
  });

  it("可见窗口失焦时继续推送，隐藏停止旧会话，恢复后丢弃迟到帧", async () => {
    const api = mockRealtime();
    await mount(api);
    const previous = api.sessionId;
    api.emit(sampleFrame(1, { processPages: 1 }));
    api.emit(processPage(1, 0, "初始合成进程", 50));
    act(() => window.dispatchEvent(new Event("blur")));
    await advance(1_000);
    api.emit(sampleFrame(2, { processPages: 1 }));
    api.emit(processPage(2, 0, "失焦继续采样", 50));
    expect(container.textContent).toContain("失焦继续采样");
    expect(api.configure).toHaveBeenCalledTimes(1);

    api.visibility(false);
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith(null);
    await advance(8_000);
    expect(api.configure).toHaveBeenCalledTimes(2);
    expect(api.request).not.toHaveBeenCalled();
    api.visibility(true);
    await advance();
    expect(api.sessionId).not.toBe(previous);
    api.emit({ type: "ended" }, previous);
    api.emit(sampleFrame(1, { processPages: 1 }));
    api.emit(processPage(1, 0, "恢复后采样", 50));
    expect(container.textContent).toContain("恢复后采样");

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith(null);
  });

  it("在启动应答返回前隐藏，等待应答后停止，并丢弃对应帧", async () => {
    const api = mockRealtime();
    let resolve!: (result: { sessionId: string }) => void;
    const delayedStart = new Promise<{ sessionId: string }>((accept) => {
      resolve = accept;
    });
    api.configure.mockImplementationOnce(() => delayedStart);
    await mount(api);
    api.visibility(false);
    await advance();
    expect(api.configure).toHaveBeenCalledTimes(1);

    await act(async () => resolve({ sessionId: "迟到的合成会话" }));
    expect(api.configure).toHaveBeenLastCalledWith(null);
    api.emit(sampleFrame(1, { processPages: 1 }), "迟到的合成会话");
    api.emit(processPage(1, 0, "合成迟到记录", 53), "迟到的合成会话");
    expect(container.textContent).not.toContain("合成迟到记录");
    expect(api.request).not.toHaveBeenCalled();
  });

  it("宿主不支持会话时回退到现有读取方式", async () => {
    const api = mockRealtime(
      async () => ({ ...ready, processes: { processes: [{ name: "轮询合成进程", pid: 51 }] } }),
      () => {
        throw new WorkbenchError("INVALID_REQUEST", "旧宿主");
      },
    );
    await mount(api);
    await advance(10);
    expect(container.textContent).toContain("轮询合成进程");
    expect(requestCounts(api, "processes")).toBe(1);
    await advance(7_000);
    expect(api.configure.mock.calls.filter(([options]) => options).length).toBe(1);
    expect(requestCounts(api, "processes")).toBeGreaterThan(1);
  });

  it("会话异常退出后回退，并且每次可见期间最多自动重启一次", async () => {
    const api = mockRealtime();
    await mount(api);
    api.emit(sampleFrame(1));
    api.emit({ type: "ended" });
    await advance(1_010);
    expect(api.configure.mock.calls.filter(([options]) => options).length).toBe(2);
    api.emit(sampleFrame(1));
    api.emit({ type: "ended" });
    await advance(10_000);
    expect(api.configure.mock.calls.filter(([options]) => options).length).toBe(2);
    expect(requestCounts(api, "processes")).toBeGreaterThan(0);
  });

  it("连接页在同一实时会话凑齐分片并在失焦后接着逐秒更新", async () => {
    const api = mockRealtime();
    await mount(api);
    api.emit(sampleFrame(1));
    const sessionId = api.sessionId;
    await choose("连接");
    expect(api.configure).toHaveBeenLastCalledWith({
      processes: false,
      pid: null,
      connections: true,
    });
    expect(requestCounts(api, "connections")).toBe(0);
    api.emit(connectionHeader(2, 2));
    api.emit(connectionPage(2, 1, [connectionRows[1]!]));
    api.emit(connectionPage(1, 0, [connectionRows[0]!]));
    expect(connectionBodyRows()).toHaveLength(0);
    api.emit(connectionPage(2, 0, [sampleConnection]));
    expect(connectionBodyRows()).toHaveLength(2);
    inspectConnection(/监听示例\.exe/);
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith({
      processes: false,
      pid: 8181,
      connections: true,
    });
    expect(api.sessionId).toBe(sessionId);
    act(() => window.dispatchEvent(new Event("blur")));
    await advance(1_000);
    api.emit(
      connectionHeader(3, 1, {
        pid: 8181,
        process: { name: "实时详情合成进程", pid: 8181, threads: 7 },
      }),
    );
    expect(connectionBodyRows()).toHaveLength(2);
    api.emit(connectionPage(3, 0, [connectionRows[0]!]));
    expect(connectionBodyRows()).toHaveLength(1);
    expect(within(container).getByLabelText("进程详情").textContent).toContain("实时详情合成进程");
    expect(requestCounts(api, "process")).toBe(0);
    expect(requestCounts(api, "connections")).toBe(0);
    await choose("历史");
    expect(api.configure).toHaveBeenLastCalledWith({ processes: false, pid: null });
  });

  it("实时连接暂停后拒绝在途数据，手动刷新接完一轮就继续暂停", async () => {
    const api = mockRealtime();
    await mount(api);
    api.emit(sampleFrame(1));
    await choose("连接");
    api.emit(connectionHeader(2, 1));
    api.emit(connectionPage(2, 0, [sampleConnection]));
    press(/^暂停/);
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith({ processes: false, pid: null });
    api.emit(connectionHeader(3, 1));
    api.emit(connectionPage(3, 0, [connectionRows[0]!]));
    expect(connectionBodyRows()[0]?.textContent).toContain("监听示例.exe");
    press(/^(手动)?刷新/);
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith({
      processes: false,
      pid: null,
      connections: true,
    });
    api.emit(connectionHeader(4, 1));
    api.emit(connectionPage(4, 0, [connectionRows[0]!]));
    expect(connectionBodyRows()[0]?.textContent).toContain("UDP 示例.exe");
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith({ processes: false, pid: null });
    expect(requestCounts(api, "connections")).toBe(0);
    press(/^继续/);
    await advance();
    expect(api.configure).toHaveBeenLastCalledWith({
      processes: false,
      pid: null,
      connections: true,
    });
  });

  it("旧宿主拒绝连接配置时回退到单次查询，保留原有实时会话", async () => {
    const api = mockRealtime(async (input) =>
      input.command === "connections" ? connections() : ready,
    );
    await mount(api);
    api.emit(sampleFrame(1));
    const sessionId = api.sessionId;
    const configure = api.configure.getMockImplementation()!;
    api.configure.mockImplementation(async (options) => {
      if (options?.connections) throw new WorkbenchError("INVALID_REQUEST", "合成旧宿主");
      return configure(options);
    });
    await choose("连接");
    await advance(10);
    expect(requestCounts(api, "connections")).toBe(1);
    expect(connectionBodyRows()).toHaveLength(5);
    expect(api.sessionId).toBe(sessionId);
    expect(api.configure.mock.calls.some(([options]) => options === null)).toBe(false);
  });
});

const sampleConnection = {
  protocol: "tcp4",
  localAddress: "192.0.2.10",
  localPort: 105,
  remoteAddress: null,
  remotePort: null,
  state: "LISTEN",
  pid: 8181,
  processName: "监听示例.exe",
} satisfies ConnectionRow;
const connectionRows = [
  {
    ...sampleConnection,
    protocol: "udp4",
    localPort: 53,
    state: "UDP",
    pid: 8282,
    processName: "UDP 示例.exe",
  },
  {
    ...sampleConnection,
    protocol: "tcp6",
    localAddress: "::1",
    localPort: 160,
    remoteAddress: "2001:db8::45",
    remotePort: 56005,
    state: "ESTABLISHED",
    pid: 8383,
    processName: "已连接示例.exe",
  },
  sampleConnection,
  {
    ...sampleConnection,
    localAddress: "192.0.2.11",
    localPort: 440,
    remoteAddress: "198.51.100.10",
    remotePort: 81,
    state: "TIME_WAIT",
    pid: 0,
    processName: null,
  },
  {
    ...sampleConnection,
    protocol: "udp6",
    localAddress: "::",
    localPort: 546,
    state: "UDP",
    pid: 8484,
    processName: "IPv6 示例.exe",
  },
] satisfies ConnectionRow[];

function connections(rows = connectionRows, nextCursor: string | null = null) {
  return { ...ready, connections: { rows }, nextCursor };
}

function connectionTable() {
  return within(container).getByRole("table", { name: "连接列表" });
}

function connectionBodyRows() {
  return [...connectionTable().querySelectorAll("tbody tr[aria-rowindex]")];
}

function press(name: string | RegExp, scope: HTMLElement = container) {
  act(() => fireEvent.click(within(scope).getByRole("button", { name })));
}

function inspectConnection(name: RegExp) {
  const row = connectionBodyRows().find((entry) => name.test(entry.textContent ?? ""));
  expect(row).toBeDefined();
  act(() => {
    if (row) fireEvent.doubleClick(row);
  });
}

function connectionHeader(
  seq: number,
  connectionPages: number,
  extra: Record<string, JsonValue> = {},
) {
  return sampleFrame(seq, {
    processesRequested: false,
    connectionsRequested: true,
    connectionPages,
    ...extra,
  });
}

function connectionPage(seq: number, index: number, rows: typeof connectionRows) {
  return { type: "connections", seq, index, rows };
}

describe("连接与端口", () => {
  it("按标签顺序进入连接页，收齐分页后展示四种协议与全部计数", async () => {
    const secondPage = deferred();
    const api = mockApi(async (input) => {
      if (input.command !== "connections") return ready;
      return input.cursor === "second"
        ? secondPage.promise
        : connections(connectionRows.slice(0, 2), "second");
    });
    await mount(api);
    expect(
      within(container)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toEqual(["进程", "性能", "历史", "连接", "服务", "启动"]);
    await choose("连接");
    expect(container.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("连接");
    expect(requestCounts(api, "connections")).toBe(2);
    expect(container.textContent).not.toContain("UDP 示例.exe");
    await act(async () => secondPage.resolve(connections(connectionRows.slice(2))));

    const rows = connectionBodyRows();
    expect(rows).toHaveLength(5);
    expect(rows.map((row) => row.children[2]?.textContent)).toEqual([
      "UDP",
      "TCP",
      "TCPv6",
      "TCP",
      "UDPv6",
    ]);
    expect(rows[1]?.children[3]?.textContent).toBe("192.0.2.10");
    expect(rows[1]?.children[4]?.textContent).toBe("105");
    expect(rows[2]?.children[3]?.textContent).toBe("::1");
    expect(rows[2]?.children[5]?.textContent).toBe("2001:db8::45");
    expect(rows[2]?.children[6]?.textContent).toBe("56005");
    expect(rows[3]?.textContent).toContain("未知进程");
    expect(container.textContent).toContain("监听 1 · 已连接 1 · UDP 2");
  });

  it("按名称、PID、地址与端口即时搜索，并组合协议、状态和列排序", async () => {
    const api = mockApi(async (input) => (input.command === "connections" ? connections() : ready));
    await mount(api);
    await choose("连接");
    const view = within(container);
    const search = view.getByLabelText("搜索进程名、PID、地址或端口");
    const protocol = view.getByRole("combobox", { name: "协议筛选" });
    const state = view.getByRole("combobox", { name: "状态筛选" });
    const change = (control: HTMLElement, value: string) =>
      act(() => fireEvent.change(control, { target: { value } }));

    for (const query of ["已连接示例", "8383", "[::1]:160", "2001:db8::45", "56005"]) {
      change(search, query);
      expect(connectionBodyRows()).toHaveLength(1);
      expect(connectionBodyRows()[0]?.textContent).toContain("已连接示例.exe");
    }
    change(search, "");
    change(protocol, "udp4");
    expect(connectionBodyRows().map((row) => row.children[2]?.textContent)).toEqual(["UDP"]);
    change(protocol, "all");
    for (const [filter, text] of [
      ["listen", "监听示例.exe"],
      ["established", "已连接示例.exe"],
    ] as const) {
      change(state, filter);
      expect(connectionBodyRows()).toHaveLength(1);
      expect(connectionBodyRows()[0]?.textContent).toContain(text);
    }
    change(state, "all");
    change(protocol, "all");
    expect(connectionBodyRows()[0]?.children[4]?.textContent).toBe("53");
    press("本地端口", connectionTable());
    expect(connectionBodyRows()[0]?.children[4]?.textContent).toBe("546");
    expect(connectionTable().querySelector('[aria-sort="descending"]')).not.toBeNull();
    expect(requestCounts(api, "connections")).toBe(1);
  });

  it("每三秒自动刷新，暂停可手动刷新，继续后恢复轮询", async () => {
    const api = mockApi(async (input) => (input.command === "connections" ? connections() : ready));
    await mount(api);
    await choose("连接");
    expect(requestCounts(api, "connections")).toBe(1);
    await advance(2_990);
    expect(requestCounts(api, "connections")).toBe(1);
    await advance(10);
    expect(requestCounts(api, "connections")).toBe(2);

    press(/^暂停/);
    await advance(9_000);
    expect(requestCounts(api, "connections")).toBe(2);
    press(/^(手动)?刷新/);
    await advance();
    expect(requestCounts(api, "connections")).toBe(3);
    await advance(6_000);
    expect(requestCounts(api, "connections")).toBe(3);

    press(/^继续/);
    await advance();
    expect(requestCounts(api, "connections")).toBe(4);
    await advance(3_000);
    expect(requestCounts(api, "connections")).toBe(5);
    await choose("历史");
    await advance(9_000);
    expect(requestCounts(api, "connections")).toBe(5);
  });

  it("慢分页期间不重叠读取，切页和卸载时取消轮询及旧结果", async () => {
    const slowPage = deferred();
    const slowNextSnapshot = deferred();
    let reads = 0;
    const api = mockApi(async (input) => {
      if (input.command !== "connections") return ready;
      reads++;
      if (input.cursor) return slowPage.promise;
      return reads === 1 ? connections([sampleConnection], "next") : slowNextSnapshot.promise;
    });
    await mount(api);
    await choose("连接");
    expect(requestCounts(api, "connections")).toBe(2);
    await advance(9_000);
    expect(requestCounts(api, "connections")).toBe(2);
    await choose("服务");
    expect(api.request.mock.calls.find(([input]) => input.cursor === "next")?.[1].aborted).toBe(
      true,
    );
    expect(requestCounts(api, "services")).toBe(0);
    await act(async () => slowPage.resolve(connections()));
    await advance();
    expect(requestCounts(api, "services")).toBe(1);
    expect(container.textContent).not.toContain("监听示例.exe");

    await choose("连接");
    const last = api.request.mock.calls.filter(([input]) => input.command === "connections").at(-1);
    expect(last?.[0].cursor).toBeUndefined();
    act(() => root.render(null));
    expect(last?.[1].aborted).toBe(true);
    await act(async () => slowNextSnapshot.resolve(connections()));
    await advance(9_000);
    expect(requestCounts(api, "connections")).toBe(3);
  });

  it("双击连接查看只读详情，进程退出时显示提示", async () => {
    const api = mockApi(async (input) => {
      if (input.command === "connections") return connections();
      if (input.command === "process") {
        return {
          ...ready,
          process:
            input.pid === sampleConnection.pid
              ? { name: "监听示例.exe", pid: sampleConnection.pid, threads: 7 }
              : null,
        };
      }
      return ready;
    });
    await mount(api);
    await choose("连接");
    inspectConnection(/监听示例\.exe/);
    await advance();
    expect(
      api.request.mock.calls.some(([input]) => input.command === "process" && input.pid === 8181),
    ).toBe(true);
    const detail = within(container).getByLabelText("进程详情");
    expect(detail.textContent).toContain("监听示例.exe");
    expect(detail.textContent).toContain("8181");
    press("关闭进程详情", detail);
    expect(within(container).queryByLabelText("进程详情")).toBeNull();
    inspectConnection(/已连接示例\.exe/);
    await advance();
    expect(within(container).getByLabelText("进程详情").textContent).toContain("已退出");
  });

  it("连接读取失败时可重试，空快照显示零连接", async () => {
    let failed = false;
    const api = mockApi(async (input) => {
      if (input.command !== "connections") return ready;
      if (!failed) {
        failed = true;
        throw new WorkbenchError("WINDOWS_UNAVAILABLE", "合成错误");
      }
      return connections([]);
    });
    await mount(api);
    await choose("连接");
    const notice = within(container).getByRole("alert");
    expect(notice.textContent).toContain("读取连接与端口失败");
    expect(notice.textContent).not.toContain("合成错误");
    press("重试", notice);
    await advance();
    expect(requestCounts(api, "connections")).toBe(2);
    expect(within(container).queryByRole("alert")).toBeNull();
    expect(container.textContent).toContain("监听 0 · 已连接 0 · UDP 0");
  });
});
