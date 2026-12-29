// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProcessPreferenceStorage } from "./api";
import { parseProcessPreferences, useMonitorOptions } from "./use-monitor-options";
import { defaultProcessPreferences } from "./views/monitor-data";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function Panel({ storage }: { storage: ProcessPreferenceStorage }) {
  const { options, changeOptions } = useMonitorOptions(storage);
  const { processView, processColumns, hideWindowsProcesses } = options;
  return (
    <>
      <output>{JSON.stringify({ processView, processColumns, hideWindowsProcesses })}</output>
      <button onClick={() => changeOptions({ processView: "tree" })}>进程树</button>
      <button onClick={() => changeOptions({ processView: "distribution" })}>分布</button>
      <button onClick={() => changeOptions({ processColumns: ["name", "memory", "architecture"] })}>
        调整列
      </button>
      <button onClick={() => changeOptions({ hideWindowsProcesses: true })}>隐藏系统进程</button>
      <button onClick={() => changeOptions({ processSearch: "合成关键词" })}>搜索</button>
    </>
  );
}

function readOptions() {
  return JSON.parse(container.querySelector("output")?.textContent ?? "null") as unknown;
}

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find(
    (entry) => entry.textContent === label,
  );
  if (!button) throw new Error("测试控件不存在");
  await act(async () => button.click());
}

it("缺失或损坏的偏好回到默认值，并始终保留名称列", () => {
  expect(parseProcessPreferences(null)).toEqual(defaultProcessPreferences);
  expect(
    parseProcessPreferences({ processView: "损坏", processColumns: ["pid", "未知", "pid"] }),
  ).toEqual({
    processView: "applications",
    processColumns: ["name", "pid"],
    hideWindowsProcesses: false,
  });
});

it("保存视图、列和隐藏系统进程选项，重开页面时恢复", async () => {
  let stored: unknown = null;
  const storage = {
    read: async () => stored,
    write: vi.fn<ProcessPreferenceStorage["write"]>(async (preferences) => {
      stored = preferences;
    }),
  };
  await act(async () => root.render(<Panel storage={storage} />));
  expect(readOptions()).toEqual(defaultProcessPreferences);
  await click("进程树");
  await click("调整列");
  await click("隐藏系统进程");
  await click("搜索");
  expect(storage.write).toHaveBeenCalledTimes(3);
  expect(stored).toEqual({
    processView: "tree",
    processColumns: ["name", "memory", "architecture"],
    hideWindowsProcesses: true,
  });
  await act(async () => root.render(null));
  await act(async () => root.render(<Panel storage={storage} />));
  expect(readOptions()).toEqual(stored);
  expect(storage.write).toHaveBeenCalledTimes(3);
});

it("偏好读取较慢时，合并用户先切换的视图和原来的列设置", async () => {
  let resolveRead: (value: unknown) => void = () => undefined;
  const read = new Promise((resolve) => {
    resolveRead = resolve;
  });
  const storage = { read: () => read, write: vi.fn(async () => undefined) };
  await act(async () => root.render(<Panel storage={storage} />));
  await click("分布");
  expect(storage.write).not.toHaveBeenCalled();
  await act(async () => resolveRead({ processView: "list", processColumns: ["pid"] }));
  expect(readOptions()).toEqual({
    processView: "distribution",
    processColumns: ["name", "pid"],
    hideWindowsProcesses: false,
  });
  expect(storage.write).toHaveBeenCalledWith(readOptions());
});
