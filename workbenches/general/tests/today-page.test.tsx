// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixture, type MemoryDatabase } from "../../../apps/desktop/tests/memory-database";
import { createGeneralApi, generalApi } from "../src/api";
import { GeneralWorkbench } from "../src/GeneralWorkbench";
import { workspace } from "../src/workspace-store";

let root: Root;
let container: HTMLDivElement;
let database: MemoryDatabase | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  workspace.useWorkspace.setState({ ready: true, initialize: vi.fn(async () => undefined) });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  workspace.useWorkspace.setState(workspace.useWorkspace.getInitialState(), true);
  database?.close();
  database = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function prepare() {
  const { db, data, clock } = await fixture();
  database = db;
  clock.now = new Date(2026, 11, 11, 8).getTime();
  vi.spyOn(Date, "now").mockImplementation(() => clock.now);
  const api = createGeneralApi(async () => data, {
    now: () => clock.now,
    offerAutostart: () => undefined,
  });
  vi.spyOn(generalApi, "loadToday").mockImplementation(api.loadToday);
  vi.spyOn(generalApi, "loadCalendar").mockImplementation(api.loadCalendar);
  vi.spyOn(generalApi, "listReminders").mockImplementation(api.listReminders);
  vi.spyOn(generalApi, "subscribeChanges").mockImplementation(api.subscribeChanges);
  vi.spyOn(generalApi, "completeReminderItem").mockImplementation(api.completeReminderItem);
  return { data, clock };
}

async function render() {
  await act(async () => root.render(<GeneralWorkbench />));
}

function findButton(name: string, role?: "tab") {
  const matches = document.querySelectorAll<HTMLButtonElement>(role ? '[role="tab"]' : "button");
  const button = [...matches].find(
    (row) => (row.getAttribute("aria-label") ?? row.textContent?.trim()) === name,
  );
  if (!button) throw new Error(`未找到按钮 ${name}`);
  return button;
}

async function click(name: string) {
  await act(async () => findButton(name).click());
}

async function press(target: HTMLElement, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

it("显示日期、实际数量、日程时长和提醒状态；完成一条后更新摘要", async () => {
  const { data, clock } = await prepare();
  await data.events.create({
    title: "设计评审",
    notes: "会议室 B\n草稿与参考",
    start_at: clock.now + 3_600_000,
    end_at: clock.now + 5_400_000,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
  const overdue = await data.reminders.create({ title: "更新草稿", due_at: clock.now - 60_000 });
  await data.reminders.create({ title: "归档记录", due_at: clock.now + 3_600_000 });
  await data.memos.create({ title: "设计回顾", content: "**本周进展**\n\n下周计划", pinned: true });
  await render();

  expect(document.querySelector("h1")?.textContent?.trim()).toBe("12月11日 星期五");
  expect(container.textContent).toContain("今天 1 项日程 · 2 条提醒");
  const cards = [...container.querySelectorAll("button")];
  const review = cards.find((button) => button.textContent?.includes("设计评审"));
  expect(review?.textContent).toContain("会议室 B");
  expect(review?.textContent).toContain("30 分钟");
  expect(review?.textContent).not.toContain("草稿与参考");
  const later = cards.find((button) => button.textContent?.includes("归档记录"));
  expect(later?.textContent).toContain("今日到期");
  const late = cards.find((button) => button.textContent?.includes("更新草稿"));
  expect(late?.textContent).toContain("逾期");
  expect(container.textContent).toContain("本周进展\n下周计划");

  await click("完成 更新草稿");

  expect((await data.reminders.get(overdue.id))?.completed_at).toBe(clock.now);
  expect(container.textContent).toContain("今天 1 项日程 · 1 条提醒");
  expect(container.textContent).not.toContain("更新草稿");
  expect(container.textContent).toContain("归档记录");
});

it("用方向键切换工作台，保留焦点及页签与面板的关联", async () => {
  await prepare();
  await render();
  const today = findButton("今天", "tab");
  const memos = findButton("备忘录", "tab");
  expect(today.getAttribute("aria-selected")).toBe("true");
  await act(async () => today.focus());
  await press(today, "ArrowRight");
  expect(memos.getAttribute("aria-selected")).toBe("true");
  expect(today.getAttribute("aria-selected")).toBe("false");
  expect(document.activeElement).toBe(memos);
  const panel = document.getElementById(memos.getAttribute("aria-controls") ?? "");
  expect(panel?.getAttribute("role")).toBe("tabpanel");
  expect(panel?.getAttribute("aria-labelledby")).toBe(memos.id);
  expect(panel?.hidden).toBe(false);
  expect(document.getElementById(today.getAttribute("aria-controls") ?? "")?.hidden).toBe(true);
  expect(document.querySelector("h1")?.textContent).toBe("备忘录");
});

it("四个页签共享标题栏，页面工具按顺序放在标题与内容之间", async () => {
  await prepare();
  await render();
  const header = container.querySelector("header.general-page-header");
  const tabs = header?.querySelector('[role="tablist"][aria-label="综合工作台页签"]');
  if (!header || !tabs) throw new Error("未找到标题栏与页签");
  expect(header.firstElementChild?.querySelector("h1")?.textContent).toBe("12月11日 星期五");
  expect(header.lastElementChild?.firstElementChild).toBe(tabs);
  expect(header.querySelectorAll("button")).toHaveLength(4);
  expect(container.querySelector(".general-page-toolbar")).toBeNull();

  for (const { title, controls } of [
    { title: "备忘录", controls: ["搜索备忘录", "按标签筛选", "新建备忘录"] },
    {
      title: "日程",
      controls: ["上一个时间段", "今天", "下一个时间段", "月", "周", "日", "新建日程"],
    },
    { title: "提醒事项", controls: ["提醒分组", "新建提醒"] },
  ]) {
    await press(findButton(title, "tab"), "Enter");
    await vi.waitFor(
      async () => {
        await act(async () => undefined);
        const toolbars = container.querySelectorAll(".general-page-toolbar");
        expect(toolbars).toHaveLength(1);
        const toolbar = toolbars[0];
        const panel = container.querySelector('[role="tabpanel"]:not([hidden])');
        if (!toolbar || !panel) throw new Error(`未找到${title}工具栏与内容面板`);
        expect(toolbar.getAttribute("aria-label")).toBe(`${title}工具栏`);
        expect(toolbar.previousElementSibling).toBe(header);
        expect(header.querySelector("h1")?.textContent).toBe(title);
        expect(header.lastElementChild?.firstElementChild).toBe(tabs);
        expect(header.querySelectorAll("button, input, select")).toHaveLength(4);
        expect(
          [...toolbar.querySelectorAll("button, input, select")].map(
            (control) => control.getAttribute("aria-label") ?? control.textContent?.trim(),
          ),
        ).toEqual(controls);
        expect(toolbar.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
      },
      { timeout: 3000 },
    );
  }

  await press(findButton("今天", "tab"), "Enter");
  expect(header.querySelector("h1")?.textContent).toBe("12月11日 星期五");
  expect(container.querySelector(".general-page-toolbar")).toBeNull();
});

it.each([
  { action: "新建日程", page: "calendar", dialog: "新建日程" },
  { action: "新建提醒", page: "reminders", dialog: "新建提醒" },
  { action: "去备忘录", page: "memos" },
])("点空状态的 $action 进入对应流程", async ({ action, page, dialog }) => {
  await prepare();
  await render();
  expect(container.textContent).toContain("今天 0 项日程 · 0 条提醒");

  await click(action);

  expect(workspace.useWorkspace.getState().page).toBe(page);
  if (dialog) {
    await vi.waitFor(
      async () => {
        await act(async () => undefined);
        const visible = document.querySelector('[role="dialog"]');
        expect(visible).not.toBeNull();
        const title = document.getElementById(visible?.getAttribute("aria-labelledby") ?? "");
        expect(title?.textContent).toBe(dialog);
      },
      { timeout: 3000 },
    );
  } else {
    expect(document.querySelector("h1")?.textContent).toBe("备忘录");
  }
});
