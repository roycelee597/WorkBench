// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  Button,
  EmptyState,
  ListRow,
  SegmentedControl,
  SegmentedList,
  SegmentedPanel,
  SegmentedTrigger,
  SettingsRow,
} from "../src";

let mount: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mount = document.createElement("div");
  document.body.append(mount);
  root = createRoot(mount);
});

afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(node));
}

it("空状态隐藏装饰图标，保留带名称的操作按钮", async () => {
  const create = vi.fn();
  await render(
    <EmptyState
      icon={
        <svg>
          <title>装饰图形</title>
        </svg>
      }
      message="还没有日程"
      action={<Button onClick={create}>新建日程</Button>}
    />,
  );
  expect(mount.querySelector('[aria-hidden="true"] svg')).not.toBeNull();
  expect(mount.textContent).toContain("还没有日程");
  const action = mount.querySelector("button")!;
  expect(action.textContent).toBe("新建日程");
  await act(async () => action.click());
  expect(create).toHaveBeenCalledOnce();
});

it("可点击列表行有独立的名称、说明和原生禁用状态", async () => {
  const open = vi.fn();
  const row = () => mount.querySelector("button")!;
  await render(<ListRow title="复盘笔记" description="周五更新" onClick={open} selected />);
  expect(row().getAttribute("aria-current")).toBe("true");
  expect(row().className).toContain("focus-visible:ring-ring");
  expect(document.getElementById(row().getAttribute("aria-labelledby")!)?.textContent).toBe(
    "复盘笔记",
  );
  expect(document.getElementById(row().getAttribute("aria-describedby")!)?.textContent).toBe(
    "周五更新",
  );
  await act(async () => row().focus());
  expect(document.activeElement).toBe(row());
  await act(async () => row().click());
  expect(open).toHaveBeenCalledOnce();

  await render(<ListRow title="复盘笔记" disabled onClick={open} />);
  expect(row().disabled).toBe(true);
  await act(async () => row().click());
  expect(open).toHaveBeenCalledOnce();
});

it("设置行在可点击时播报摘要，普通设置行只让内部控件可交互", async () => {
  const summary = "已配置（尾号 DEMO） · deepseek-flash";
  await render(
    <>
      <SettingsRow title="AI 助手" value={summary} onClick={vi.fn()} />
      <SettingsRow title="启动" trailing={<input aria-label="开机自启" type="checkbox" />} />
    </>,
  );
  const row = mount.querySelector("button")!;
  const details = document.getElementById(row.getAttribute("aria-describedby")!);
  expect(details?.textContent).toBe(summary);
  const value = details?.querySelector<HTMLElement>("[title]");
  expect(value?.title).toBe(summary);
  expect(value?.classList.contains("truncate")).toBe(true);
  expect(row.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
  expect(
    mount.querySelector('div[data-slot="list-row"] input[aria-label="开机自启"]'),
  ).not.toBeNull();
});

it("分段页签可用方向键切换，跳过禁用项并关联对应面板", async () => {
  await render(
    <SegmentedControl defaultValue="today">
      <SegmentedList aria-label="综合工作台视图">
        <SegmentedTrigger value="today">今天</SegmentedTrigger>
        <SegmentedTrigger value="memos" disabled>
          备忘录
        </SegmentedTrigger>
        <SegmentedTrigger value="calendar">日程</SegmentedTrigger>
      </SegmentedList>
      <SegmentedPanel value="today">今日日程</SegmentedPanel>
      <SegmentedPanel value="memos">备忘录内容</SegmentedPanel>
      <SegmentedPanel value="calendar">本周日程</SegmentedPanel>
    </SegmentedControl>,
  );
  const tabs = mount.querySelectorAll<HTMLButtonElement>('[role="tab"]');
  expect(mount.querySelector('[role="tablist"]')?.getAttribute("aria-label")).toBe(
    "综合工作台视图",
  );
  expect(tabs[0]?.getAttribute("aria-selected")).toBe("true");
  await act(async () => tabs[0]!.focus());
  await act(async () => {
    tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
  expect(tabs[2]?.getAttribute("aria-selected")).toBe("true");
  expect(document.activeElement).toBe(tabs[2]);
  const current = document.getElementById(tabs[2]!.getAttribute("aria-controls")!);
  expect(current?.hidden).toBe(false);
  expect(current?.textContent).toBe("本周日程");
});
