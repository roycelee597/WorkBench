// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Profiler, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProgramMetadataProvider } from "../program-metadata";
import type { ProgramMetadataSource } from "../api";
import { initialMonitorOptions, MonitorView, parseMonitorData } from "./index";
import type { MonitorViewProps } from "./index";
import type { ProcessRow } from "./monitor-data";
import { useLiveSamples } from "./use-live-samples";

afterEach(cleanup);

const overview = {
  sampledAt: "2026-12-20T05:00:00Z",
  cpu: {
    name: "合成处理器",
    usagePercent: 37,
    clockMHz: 4200,
    packageCelsius: null,
    logicalProcessorPercents: [30, null],
  },
  memory: { totalMiB: 16384, usedMiB: 8192, usedPercent: 50 },
  disks: [{ index: 0, model: "合成磁盘", activePercent: 10, readKiBps: 100, writeKiBps: 10 }],
  networkAdapters: [{ name: "测试适配器", sendKiBps: 50, receiveKiBps: 20 }],
  gpus: [{ name: "合成显卡", usagePercent: 8, watts: 18 }],
  batteries: [{ percent: 62, state: "charging" }],
  perProcessNetwork: false,
};

const defaultProcesses: ProcessRow[] = [
  { name: "Sample.exe", pid: 200, cpuPercent: 20, memoryMiB: 100 },
  { name: "Reader.exe", pid: 500, cpuPercent: 5, memoryMiB: 400 },
  { name: "Sample.exe", pid: 800, cpuPercent: 1, memoryMiB: 70 },
];

function Panel({
  page,
  rows = defaultProcesses,
  sampledAt = overview.sampledAt,
}: {
  page: MonitorViewProps["page"];
  rows?: ProcessRow[];
  sampledAt?: string;
}) {
  const [options, setOptions] = useState<MonitorViewProps["options"]>({
    ...initialMonitorOptions,
    processView: "list",
  });
  const data = {
    overview: { ...overview, sampledAt },
    processes:
      page === "history"
        ? {
            listed: 1,
            processes: [{ name: "Archive.exe", cpuAveragePercent: 21, cpuPeakPercent: 48 }],
          }
        : {
            matched: rows.length,
            processes: rows,
          },
    process: { name: "Sample.exe", pid: 200, basePriority: 8, cpuPercent: 20 },
    from: "2026-12-20T04:00:00Z",
    to: "2026-12-20T05:00:00Z",
    metric: "cpu",
    metrics: { metrics: [{ key: "cpu", unit: "percent" }] },
    series: {
      at: [
        "2026-12-20T04:10:00Z",
        "2026-12-20T04:25:00Z",
        "2026-12-20T04:30:00Z",
        "2026-12-20T04:40:00Z",
      ],
      series: { cpu: { unit: "percent", mean: [10, 25, 20, 15] } },
      gaps: [{ from: "2026-12-20T04:26:00Z", to: "2026-12-20T04:29:00Z" }],
    },
    events: {
      events: [
        {
          kind: "highUsage",
          resource: "cpu",
          unit: "%",
          peak: 95,
          from: "2026-12-20T04:12:00Z",
          to: "2026-12-20T04:15:00Z",
        },
      ],
    },
    moment:
      options.historyTimestamp == null
        ? null
        : {
            at: "2026-12-20T04:12:00Z",
            system: { cpu: 95 },
            processes: [{ name: "Moment.exe", pid: 420, cpuPercent: 45 }],
          },
    services: {
      total: 2,
      services: [
        {
          name: "TestRunning",
          displayName: "示例服务",
          pid: 123,
          state: "running",
          startType: "auto",
          description: "示例服务的详细描述",
        },
        { name: "TestStopped", displayName: "示例停止", state: "stopped", startType: "manual" },
      ],
    },
    startup: {
      items: [
        {
          id: "startup-0000000000000002",
          name: "示例程序",
          enabled: false,
          location: "userTask",
          command: "example-agent.exe",
        },
        {
          id: "startup-0000000000000001",
          name: "测试应用",
          publisher: "示例公司",
          enabled: true,
          location: "hkcuRun",
          command: "example-launcher.exe --demo",
        },
      ],
    },
  };
  const parsed = parseMonitorData(data);
  const samples = useLiveSamples(parsed);
  return (
    <MonitorView
      page={page}
      data={parsed}
      samples={samples}
      options={options}
      onOptionsChange={(updates) => setOptions((previous) => ({ ...previous, ...updates }))}
    />
  );
}

describe("系统监控页面", () => {
  it("显示实时摘要、进程详情和未采集网络的说明", () => {
    render(<Panel page="processes" />);
    const sample = screen.getAllByRole("button", { name: "Sample.exe" })[0];
    if (!sample) throw new Error("缺少合成进程");
    fireEvent.click(sample);
    const details = screen.getByRole("complementary", { name: "进程详情" });
    expect(within(details).getByText("优先级")).toBeTruthy();
    expect(within(details).getByRole("img", { name: "进程 CPU 最近曲线" })).toBeTruthy();
    expect(screen.getByText("暂无逐进程网络读数，网络列显示「—」。")).toBeTruthy();
    expect(screen.getByRole("img", { name: "GPU最近曲线" })).toBeTruthy();
  });

  it("按表头切换排序并支持名称、PID 与程序分组", () => {
    render(<Panel page="processes" />);
    const table = screen.getByRole("table");
    const names = () =>
      within(table)
        .queryAllByRole("rowheader")
        .map((cell) => cell.textContent);
    expect(names()).toEqual(["Sample.exe", "Reader.exe", "Sample.exe"]);
    fireEvent.click(within(table).getByRole("button", { name: "内存" }));
    expect(names()).toEqual(["Reader.exe", "Sample.exe", "Sample.exe"]);
    const query = screen.getByRole("searchbox");
    fireEvent.change(query, { target: { value: "reader" } });
    expect(names()).toEqual(["Reader.exe"]);
    fireEvent.change(query, { target: { value: "200" } });
    expect(names()).toEqual(["Sample.exe"]);
    fireEvent.change(query, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "按应用" }));
    const namesOf = (kind: string) =>
      within(table)
        .getAllByRole("rowheader")
        .filter((cell) => cell.closest("tr")?.dataset.rowKind === kind)
        .map((cell) => cell.textContent);
    expect(namesOf("application")).toEqual(["Reader.exe1 个进程", "Sample.exe2 个进程"]);
    fireEvent.click(screen.getByRole("button", { name: "展开 Sample.exe" }));
    expect(namesOf("process")).toEqual(["Sample.exe", "Sample.exe"]);
    fireEvent.click(screen.getByRole("button", { name: "Sample.exe 2 个进程" }));
    expect(
      within(screen.getByRole("complementary", { name: "进程详情" })).getByText("Sample.exe"),
    ).toBeTruthy();
  });

  it("折叠展开进程树，搜索子进程时自动保留逐级父节点", () => {
    const rows = [
      { name: "根进程", pid: 10 },
      { name: "中间进程", pid: 11, parentPid: 10 },
      { name: "末级进程", pid: 12, parentPid: 11 },
      { name: "独立进程", pid: 13, parentPid: 999 },
      { name: "自引用进程", pid: 14, parentPid: 14 },
      { name: "环一", pid: 15, parentPid: 16 },
      { name: "环二", pid: 16, parentPid: 15 },
    ];
    render(<Panel page="processes" rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "进程树" }));
    expect(screen.queryByRole("rowheader", { name: "中间进程" })).toBeNull();
    expect(screen.getByRole("rowheader", { name: "独立进程" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "自引用进程" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "环一" })).toBeTruthy();
    expect(screen.getByRole("rowheader", { name: "环二" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "展开 根进程" }));
    expect(screen.getByRole("rowheader", { name: /中间进程/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "折叠 根进程" }));
    expect(screen.queryByRole("rowheader", { name: /中间进程/ })).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "12" } });
    expect(screen.getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual([
      "根进程",
      "中间进程",
      "末级进程",
    ]);
  });

  it("自动刷新保留进程树展开、选中和滚动，指针在表格上时固定行序", () => {
    const rows = [
      { name: "父节点", pid: 10, cpuPercent: 5 },
      { name: "第一行", pid: 11, parentPid: 10, cpuPercent: 3 },
      { name: "第二行", pid: 12, parentPid: 10, cpuPercent: 2 },
    ];
    const screenView = render(<Panel page="processes" rows={rows} />);
    fireEvent.click(screen.getByRole("button", { name: "进程树" }));
    fireEvent.click(screen.getByRole("button", { name: "展开 父节点" }));
    fireEvent.click(screen.getByRole("button", { name: "第一行" }));
    const tableScroll = screen.getByRole("table").parentElement;
    if (!tableScroll) throw new Error("缺少列表滚动容器");
    tableScroll.scrollTop = 50;
    fireEvent.pointerEnter(tableScroll);
    screenView.rerender(
      <Panel
        page="processes"
        rows={rows.map((row) => (row.pid === 12 ? { ...row, cpuPercent: 9 } : row))}
      />,
    );
    expect(screen.getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual([
      "父节点",
      "第一行",
      "第二行",
    ]);
    expect(screen.getByRole("button", { name: "第一行", pressed: true })).toBeTruthy();
    expect(screen.getByRole("row", { name: /第二行/ }).textContent).toContain("9%");
    expect(tableScroll.scrollTop).toBe(50);
    fireEvent.pointerLeave(tableScroll);
    expect(screen.getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual([
      "父节点",
      "第二行",
      "第一行",
    ]);
  });

  it("暂停排序时保留旧行，按当轮前驱插入新行并移除已退出的行", () => {
    const prior = [
      { name: "原先靠前", pid: 40, cpuPercent: 90 },
      { name: "已退出", pid: 41, cpuPercent: 50 },
      { name: "原先靠后", pid: 42, cpuPercent: 20 },
    ];
    const commits = vi.fn();
    const view = render(
      <Profiler id="进程" onRender={commits}>
        <Panel page="processes" rows={prior} />
      </Profiler>,
    );
    const labels = () => screen.getAllByRole("rowheader").map((cell) => cell.textContent);
    const list = screen.getByRole("region", { name: "进程表格" });
    const beforeHover = commits.mock.calls.length;
    fireEvent.pointerEnter(list);
    expect(screen.getByRole("status").textContent).toBe("排序已暂停");
    expect(commits).toHaveBeenCalledTimes(beforeHover);
    view.rerender(
      <Profiler id="进程" onRender={commits}>
        <Panel
          page="processes"
          rows={[
            { name: "新的首行", pid: 43, cpuPercent: 99 },
            { name: "原先靠后", pid: 42, cpuPercent: 95 },
            { name: "插在前驱旁", pid: 44, cpuPercent: 75 },
            { name: "原先靠前", pid: 40, cpuPercent: 60 },
          ]}
        />
      </Profiler>,
    );
    expect(labels()).toEqual(["新的首行", "原先靠前", "原先靠后", "插在前驱旁"]);
    expect(screen.getByRole("row", { name: /原先靠后/ }).textContent).toContain("95%");
    fireEvent.pointerLeave(list);
    expect(screen.queryByRole("status")).toBeNull();
    expect(labels()).toEqual(["新的首行", "原先靠后", "插在前驱旁", "原先靠前"]);
  });

  it("1200 行进程只挂载一小段，键盘能跨越当前可见范围并继续逐行选择", () => {
    const rows = Array.from({ length: 1200 }, (_, index) => ({
      name: `模拟程序-${index}`,
      pid: index + 100,
      cpuPercent: 1200 - index,
    }));
    render(<Panel page="processes" rows={rows} />);
    const list = screen.getByRole("region", { name: "进程表格" });
    expect(screen.getByRole("table").getAttribute("aria-rowcount")).toBe("1201");
    expect(screen.getAllByRole("rowheader").length).toBeLessThan(30);
    expect(screen.queryByRole("rowheader", { name: "模拟程序-1199" })).toBeNull();
    fireEvent.keyDown(list, { key: "End" });
    fireEvent.scroll(list);
    expect(screen.getByRole("button", { name: "模拟程序-1199", pressed: true })).toBeTruthy();
    expect(screen.getAllByRole("rowheader").length).toBeLessThan(30);
    fireEvent.keyDown(list, { key: "ArrowUp" });
    expect(screen.getByRole("button", { name: "模拟程序-1198", pressed: true })).toBeTruthy();
    fireEvent.keyDown(list, { key: "Home" });
    fireEvent.scroll(list);
    expect(screen.getByRole("button", { name: "模拟程序-0", pressed: true })).toBeTruthy();
  });

  it("用已读描述显示程序名称，搜索仍匹配名称和原文件名", async () => {
    const rows = [{ name: "example-worker.exe", pid: 101, startedAt: overview.sampledAt }];
    const read = vi
      .fn<ProgramMetadataSource["read"]>()
      .mockImplementation(async (targets) =>
        targets.map((target) => ({ target, description: "模拟工作程序" })),
      );
    render(
      <ProgramMetadataProvider source={{ read }}>
        <Panel page="processes" rows={rows} />
      </ProgramMetadataProvider>,
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "模拟工作程序（example-worker.exe）" }),
      ).toBeTruthy(),
    );
    expect(read).toHaveBeenCalledTimes(1);
    for (const value of ["工作程序", "example-worker"]) {
      fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
      expect(screen.getByText("example-worker.exe")).toBeTruthy();
    }
  });

  it("按设备切换性能图，省略没有传感器数据的详细参数", () => {
    const view = render(<Panel page="performance" />);
    expect(screen.getByRole("img", { name: "CPU性能曲线" })).toBeTruthy();
    expect(screen.queryByText("封装温度")).toBeNull();
    expect(screen.getByText("4,200 MHz")).toBeTruthy();
    expect(screen.getByText("CPU 0")).toBeTruthy();
    expect(screen.getByText("30%")).toBeTruthy();
    expect(screen.getByRole("img", { name: "CPU 0 最近曲线" })).toBeInstanceOf(HTMLCanvasElement);
    expect(screen.getByRole("img", { name: "CPU 1 最近曲线" })).toBeInstanceOf(HTMLCanvasElement);
    view.rerender(<Panel page="performance" sampledAt="2026-12-20T05:00:03Z" />);
    const times = screen
      .getByRole("img", { name: "CPU性能曲线" })
      .closest("figure")
      ?.querySelectorAll("time");
    expect(times).toHaveLength(2);
    expect(times?.[0]?.textContent).not.toBe(times?.[1]?.textContent);
    fireEvent.click(screen.getByRole("button", { name: /合成显卡/ }));
    expect(screen.getByRole("img", { name: "GPU 0性能曲线" })).toBeTruthy();
    expect(screen.getByText("18 W")).toBeTruthy();
    expect(screen.getByText("电池")).toBeTruthy();
  });

  it("断开并标记未记录的历史时段，选择事件后展示最忙进程", () => {
    render(<Panel page="history" />);
    const chart = screen.getByRole("img", { name: "历史指标曲线" });
    expect(chart).toBeInstanceOf(SVGElement);
    expect(chart.querySelectorAll("polyline")).toHaveLength(2);
    expect(within(chart).getByTestId("history-gap")).toBeTruthy();
    expect(screen.getByText("未记录时段（1 段）")).toBeTruthy();
    expect(screen.getByRole("img", { name: "时间范围缩略条" })).toBeTruthy();
    expect(screen.getByText("Archive.exe")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /95%/ }));
    expect(screen.getByText("Moment.exe")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("历史时间范围"), { target: { value: "24h" } });
    expect(screen.queryByText("Moment.exe")).toBeNull();
  });

  it("从历史缩略条选择时刻并展示当时的系统和进程数据", () => {
    render(<Panel page="history" />);
    fireEvent.change(screen.getByRole("slider", { name: "选择历史采样时刻" }), {
      target: { value: "1" },
    });
    const moment = screen.getByRole("region", { name: "所选时刻的进程" });
    expect(within(moment).getByText("95%")).toBeTruthy();
    expect(within(moment).getByText("Moment.exe")).toBeTruthy();
  });

  it("按服务名称和状态过滤并保留描述列", () => {
    render(<Panel page="services" />);
    expect(screen.getByRole("table").querySelector(".monitor-program-icon")).toBeNull();
    expect(screen.getByRole("columnheader", { name: "描述" })).toBeTruthy();
    expect(screen.getByText("示例服务的详细描述")).toBeTruthy();
    const state = screen.getByLabelText("服务状态");
    expect(state.closest("thead")).toBeTruthy();
    fireEvent.change(state, { target: { value: "running" } });
    expect(screen.queryByText("TestStopped")).toBeNull();
    expect(screen.getByText("TestRunning")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "缺失服务" } });
    expect(screen.getByText("没有匹配的服务。")).toBeTruthy();
    expect(screen.getByText("正在运行 1 / 共 2 个服务")).toBeTruthy();
  });

  it("按发布者筛启动项并显示中文位置，无启停开关", () => {
    render(<Panel page="startup" />);
    expect(screen.getAllByRole("rowheader").map((cell) => cell.textContent)).toEqual([
      "测试应用",
      "示例程序",
    ]);
    expect(screen.getByRole("columnheader", { name: "命令" })).toBeTruthy();
    const location = screen.getByLabelText("启动项位置");
    expect(location.closest("thead")).toBeTruthy();
    fireEvent.change(location, { target: { value: "userTask" } });
    expect(screen.getByText("example-agent.exe")).toBeTruthy();
    expect(screen.queryByText("example-launcher.exe --demo")).toBeNull();
    fireEvent.change(location, { target: { value: "" } });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "示例公司" } });
    expect(screen.getByRole("cell", { name: "当前用户注册表" })).toBeTruthy();
    expect(screen.queryByText("示例程序")).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByText("已启用 1 / 共 2 项")).toBeTruthy();
  });

  it("按稳定启动项标识读取发布者并在搜索中使用", async () => {
    const read = vi.fn<ProgramMetadataSource["read"]>().mockImplementation(async (targets) =>
      targets.map((target) => ({
        target,
        ...(target.kind === "startup" && target.id === "startup-0000000000000001"
          ? { publisher: "从文件读取的发行者" }
          : {}),
      })),
    );
    render(
      <ProgramMetadataProvider source={{ read }}>
        <Panel page="startup" />
      </ProgramMetadataProvider>,
    );
    await waitFor(() => expect(screen.getByText("从文件读取的发行者")).toBeTruthy());
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "从文件读取" } });
    expect(screen.getByRole("rowheader", { name: "测试应用" })).toBeTruthy();
    expect(screen.queryByRole("rowheader", { name: "示例程序" })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("切换页时只渲染当前视图的数据", () => {
    const view = render(<Panel page="processes" />);
    expect(screen.getByText("进程列表")).toBeTruthy();
    view.rerender(<Panel page="performance" />);
    expect(screen.queryByText("进程列表")).toBeNull();
    expect(screen.getByText("详细参数")).toBeTruthy();
    view.rerender(<Panel page="history" />);
    expect(screen.getByText("区间进程")).toBeTruthy();
    view.rerender(<Panel page="services" />);
    expect(screen.getByText("系统服务")).toBeTruthy();
    view.rerender(<Panel page="startup" />);
    expect(screen.getByText("启动项")).toBeTruthy();
  });
});
