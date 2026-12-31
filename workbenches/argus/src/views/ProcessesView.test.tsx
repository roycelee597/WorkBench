// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProgramMetadataSource } from "../api";
import { ProgramMetadataProvider } from "../program-metadata";
import { initialMonitorOptions } from "./monitor-data";
import type { MonitorOptions, ProcessRow, ProcessView } from "./monitor-data";
import { ProcessesView } from "./ProcessesView";

afterEach(cleanup);

const sampledAt = "2026-12-20T05:10:35Z";

function Page({
  rows,
  initialView = "applications",
}: {
  rows: ProcessRow[];
  initialView?: ProcessView;
}) {
  const [options, setOptions] = useState<MonitorOptions>({
    ...initialMonitorOptions,
    processView: initialView,
  });
  return (
    <ProcessesView
      data={{ overview: { sampledAt }, processes: { processes: rows } }}
      options={options}
      onOptionsChange={(patch) => setOptions((current) => ({ ...current, ...patch }))}
      samples={[]}
    />
  );
}

function tableRows(kind: string) {
  return [...screen.getByRole("table").querySelectorAll(`[data-row-kind="${kind}"]`)];
}

it("磁盘读数不可用时提示开启增强数据，空闲读数为零时仍正常显示", () => {
  const row = { name: "Sample.exe", pid: 200 };
  const view = render(<Page rows={[row]} initialView="list" />);
  const readHeader = () => screen.getByRole("columnheader", { name: "磁盘读取" });
  expect(readHeader().getAttribute("title")).toBe("需要开启增强数据");
  expect(screen.getByRole("columnheader", { name: "I/O" }).getAttribute("title")).toContain(
    "包含磁盘、网络和其他读写",
  );
  view.rerender(
    <Page rows={[{ ...row, diskReadKiBps: 0, diskWriteKiBps: 0 }]} initialView="list" />,
  );
  expect(readHeader().getAttribute("title")).toBeNull();
  expect(within(tableRows("process")[0] as HTMLElement).getAllByText("0 KiB/s")).toHaveLength(2);
});

it("按应用分类汇总进程，展开时先显示窗口，搜索也匹配合成窗口标题", () => {
  const rows: ProcessRow[] = [
    {
      name: "Editor.exe",
      pid: 100,
      processType: "application",
      cpuPercent: 17,
      memoryMiB: 200,
      diskReadKiBps: 2,
      diskWriteKiBps: 3,
      ioBytesPerSecond: 4096,
      gpuPercent: 4,
      networkKiBps: 5,
      threadCount: 8,
      handleCount: 50,
      windows: [{ id: "synthetic-1", title: "测试文档窗口甲" }],
    },
    {
      name: "render-worker.exe",
      pid: 101,
      parentPid: 100,
      applicationPid: 100,
      processType: "application",
      cpuPercent: 3,
      memoryMiB: 20,
      diskReadKiBps: 1,
      diskWriteKiBps: 2,
      ioBytesPerSecond: 2048,
      gpuPercent: 2,
      networkKiBps: 1,
      threadCount: 7,
      handleCount: 35,
    },
    { name: "timer-worker.exe", pid: 200, processType: "background" },
    { name: "Registry", pid: 201, processType: "windows" },
  ];
  render(<Page rows={rows} />);
  expect(screen.getByRole("button", { name: "按应用", pressed: true })).toBeTruthy();
  expect(tableRows("category").map((row) => row.textContent)).toEqual([
    "应用1",
    "后台进程1",
    "Windows 进程1",
  ]);
  const group = tableRows("application")[0];
  if (!group) throw new Error("缺少合成应用行");
  expect([...group.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual([
    "",
    "20%",
    "220 MiB",
    "3 KiB/s",
    "5 KiB/s",
    "6 KiB/s",
    "6%",
    "6 KiB/s",
    "15",
    "85",
  ]);
  expect(tableRows("window")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "展开 Editor.exe" }));
  expect(tableRows("window")[0]?.nextElementSibling?.getAttribute("data-row-kind")).toBe("process");
  expect(tableRows("process").map((row) => row.querySelector("th")?.textContent)).toEqual([
    "Editor.exe",
    "render-worker.exe",
  ]);
  fireEvent.click(screen.getByRole("button", { name: "折叠 应用" }));
  expect(tableRows("window")).toHaveLength(0);
  expect(tableRows("application").map((row) => row.querySelector("th")?.textContent)).toEqual([
    "timer-worker.exe1 个进程",
    "Registry1 个进程",
  ]);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "文档窗口" } });
  expect(tableRows("category").map((row) => row.getAttribute("data-process-type"))).toEqual([
    "application",
  ]);
  expect(tableRows("window")[0]?.textContent).toBe("测试文档窗口甲");
  expect(tableRows("window")[0]?.querySelector("button")).toBeNull();
  expect(tableRows("process")).toHaveLength(2);
});

it("通过表头或工具栏设置列，名称固定并能跨表格视图恢复默认", () => {
  render(<Page rows={[{ name: "Sample.exe", pid: 200 }]} initialView="list" />);
  const headers = () =>
    within(screen.getByRole("table"))
      .getAllByRole("columnheader")
      .map((cell) => cell.textContent);
  const defaults = [
    "名称",
    "PID",
    "CPU",
    "内存",
    "磁盘读取",
    "磁盘写入",
    "I/O",
    "GPU",
    "网络",
    "线程",
    "句柄",
  ];
  expect(headers()).toEqual(defaults);
  fireEvent.contextMenu(screen.getByRole("columnheader", { name: "CPU" }));
  const panel = screen.getByRole("dialog", { name: "列设置" });
  const name = within(panel).getByRole("checkbox", { name: "名称" });
  expect(name).toHaveProperty("disabled", true);
  expect(name).toHaveProperty("checked", true);
  fireEvent.click(within(panel).getByRole("checkbox", { name: "PID" }));
  fireEvent.click(within(panel).getByRole("checkbox", { name: "类型" }));
  fireEvent.click(within(panel).getByRole("button", { name: "完成" }));
  expect(headers()).toEqual([...defaults.filter((header) => header !== "PID"), "类型"]);
  fireEvent.click(screen.getByRole("button", { name: "进程树" }));
  expect(screen.queryByRole("columnheader", { name: "PID" })).toBeNull();
  expect(screen.getByRole("columnheader", { name: "类型" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "列" }));
  fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
  fireEvent.click(screen.getByRole("button", { name: "完成" }));
  expect(headers()).toEqual(defaults);
  fireEvent.click(screen.getByRole("button", { name: "分布" }));
  expect(screen.queryByRole("table")).toBeNull();
  expect(screen.queryByRole("button", { name: "列" })).toBeNull();
});

it("名称排序优先拉丁字母再按简体拼音，隐藏系统进程跨四种视图生效", () => {
  const rows: ProcessRow[] = [
    { name: "中文示例", pid: 800, cpuPercent: 8 },
    { name: "Z.exe", pid: 8000, cpuPercent: 7 },
    { name: "安静任务", pid: 900, cpuPercent: 6 },
    { name: "A.exe", pid: 678, cpuPercent: 5 },
    { name: "System", pid: 4, cpuPercent: 27 },
    { name: "Idle", pid: 0 },
    { name: "Registry", pid: 44, cpuPercent: 1 },
    { name: "Memory Compression", pid: 45 },
    { name: "kernel-service.exe", pid: 46, processType: "windows", cpuPercent: 9 },
  ];
  render(<Page rows={rows} initialView="list" />);
  const detail = screen.getByRole("complementary", { name: "进程详情" });
  fireEvent.click(screen.getByRole("button", { name: "System" }));
  expect(within(detail).getByText("System")).toBeTruthy();
  fireEvent.click(screen.getByRole("switch", { name: "隐藏系统进程" }));
  expect(within(detail).getByText("选择一个进程查看详情。")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "名称" }));
  const shown = () => screen.getAllByRole("rowheader").map((header) => header.textContent);
  expect(shown()).toEqual(["A.exe", "Z.exe", "安静任务", "中文示例"]);
  fireEvent.click(screen.getByRole("button", { name: "进程树" }));
  expect(shown()).toEqual(["A.exe", "Z.exe", "安静任务", "中文示例"]);
  fireEvent.click(screen.getByRole("button", { name: "按应用" }));
  expect(screen.queryByRole("button", { name: /Windows 进程/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "分布" }));
  const distribution = screen.getByRole("region", { name: "进程资源分布" });
  expect(distribution.textContent).not.toContain("Windows 进程");
  expect(distribution.textContent).not.toContain("System");
  fireEvent.click(within(distribution).getByRole("button", { name: /A\.exe/ }));
  expect(
    within(screen.getByRole("complementary", { name: "进程详情" })).getByText("A.exe"),
  ).toBeTruthy();
});

it("WebView2 子进程沿用应用的图标，显示应用名称并支持搜索和归组", async () => {
  const rows: ProcessRow[] = [
    { name: "launcher.exe", pid: 202, startedAt: sampledAt, processType: "background" },
    {
      name: "msedgewebview2.exe",
      pid: 203,
      startedAt: sampledAt,
      processType: "application",
      applicationPid: 203,
      webviewOwnerPid: 202,
      windows: [{ id: "synthetic-view", title: "嵌入式测试窗口" }],
    },
  ];
  const png =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2BsAAAAASUVORK5CYII=";
  const read = vi
    .fn<ProgramMetadataSource["read"]>()
    .mockImplementation(async (targets) =>
      targets.map((target) =>
        target.kind === "process" && target.pid === 202
          ? { target, png, description: "示例启动器" }
          : { target },
      ),
    );
  render(
    <ProgramMetadataProvider source={{ read }}>
      <Page rows={rows} initialView="list" />
    </ProgramMetadataProvider>,
  );
  const helper = await waitFor(() =>
    screen.getByRole("button", { name: /msedgewebview2\.exe · 所属应用 示例启动器/ }),
  );
  expect(helper.querySelector("img")?.getAttribute("src")).toBe(`data:image/png;base64,${png}`);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "启动器" } });
  expect(screen.getAllByRole("rowheader")).toHaveLength(2);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
  fireEvent.click(screen.getByRole("button", { name: "按应用" }));
  expect(screen.queryByRole("button", { name: /msedgewebview2\.exe.*个进程/ })).toBeNull();
  expect(screen.getByRole("button", { name: /示例启动器.*2 个进程/ })).toBeTruthy();
  expect(tableRows("application")[0]?.getAttribute("data-process-type")).toBe("application");
  fireEvent.click(screen.getByRole("button", { name: "展开 launcher.exe" }));
  expect(tableRows("window")[0]?.textContent).toBe("嵌入式测试窗口");
});
