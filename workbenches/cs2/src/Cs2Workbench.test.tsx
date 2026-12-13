// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  defaults,
  type Cs2Api,
  type DemoArchiveEntry,
  type DemoNaming,
  type PathRole,
  type SelectedPaths,
  type Settings,
  type TaskState,
} from "./api";
import { Cs2Workbench } from "./Cs2Workbench";
import { RecordingOutputs } from "./RecordingOutputs";

const players = [
  { name: "合成玩家", steamid64: "00000000000000001" },
  { name: "合成玩家", steamid64: "00000000000000002" },
];
const highlights = [
  {
    id: 1,
    round: 3,
    types: ["multikill"],
    tags: ["ace"],
    start_tick: 640,
    end_tick: 2064,
    parts: [
      { start_tick: 640, end_tick: 992 },
      { start_tick: 1680, end_tick: 2064 },
    ],
    duration_s: 11.5,
  },
  {
    id: 2,
    round: 6,
    types: ["clutch"],
    tags: [],
    start_tick: 2400,
    end_tick: 2707,
    duration_s: 4.8,
  },
];
const individualKill = {
  id: 1,
  round: 2,
  types: ["kill"],
  tags: [],
  start_tick: 210,
  end_tick: 498,
  duration_s: 4.5,
  kill_indices: [0],
  kill_ticks: [402],
};
const sniperKill = {
  ...individualKill,
  round: 7,
  types: ["sniper"],
  start_tick: 2900,
  end_tick: 3188,
  kill_ticks: [3092],
};
const sniperAsKill = {
  ...sniperKill,
  id: 2,
  types: ["kill"],
  start_tick: 2892,
  end_tick: 3196,
  duration_s: 4.75,
};
const highlightWithExtraKill = {
  ...highlights[0]!,
  end_tick: 2080,
  duration_s: 11.75,
  highlight_ticks: [640, 2064],
};
const recordingChoices = {
  h: highlights,
  s: [sniperKill],
  k: [individualKill, sniperAsKill],
  hs: [...highlights, { ...sniperKill, id: 3 }],
  hk: [
    highlightWithExtraKill,
    highlights[1]!,
    { ...individualKill, id: 3 },
    { ...sniperAsKill, id: 4 },
  ],
  sk: [individualKill, { ...sniperKill, id: 2 }],
  hsk: [
    highlightWithExtraKill,
    highlights[1]!,
    { ...individualKill, id: 3 },
    { ...sniperKill, id: 4 },
  ],
};
const path = (role: PathRole) => ({
  handle: `fixture-${role}`,
  name: role === "demo" ? "fixture.dem" : role,
  path: `D:/fixture/${role}`,
});
const outputDirectory = "D:/fixture/output/5E_2026-12-01_2130";
const compilation = `${outputDirectory}/高光合集.mp4`;
const metadata: DemoNaming = { platform: "5E", matchTime: "2026-12-01_2130", timeSource: "match" };

function fixture() {
  const selected: SelectedPaths = { cs2: path("cs2"), hlae: path("hlae"), ffmpeg: path("ffmpeg") };
  const responses = new Map<string, TaskState>();
  const controls = {
    enough: true,
    recording: false,
    warnings: [] as NonNullable<TaskState["warnings"]>,
    metadata: { ...metadata },
    extracting: false,
    archiveEntries: [{ id: 0, name: "nested/fixture.DEM", sizeBytes: 4096 }] as DemoArchiveEntry[],
  };
  type DropListener = Parameters<Cs2Api["onDemoDrop"]>[0];
  let acceptDrop: DropListener | undefined;
  let sequence = 0;
  let savedCrosshair: string | null = null;
  let savedSettings = { ...defaults };
  const api = {
    probe: vi.fn<Cs2Api["probe"]>(async () => ({
      available: true,
      cs2: { selected: { ...selected }, candidates: {} },
    })),
    pick: vi.fn<Cs2Api["pick"]>(async (role) => {
      const selection = path(role);
      selected[role] = selection;
      return selection;
    }),
    onDemoDrop: vi.fn<Cs2Api["onDemoDrop"]>((listener) => {
      acceptDrop = listener;
      return () => {
        acceptDrop = undefined;
      };
    }),
    closeDemo: vi.fn<Cs2Api["closeDemo"]>(async () => {
      delete selected.demo;
      return null;
    }),
    start: vi.fn<Cs2Api["start"]>(async (input) => {
      const task = typeof input === "object" && input && !Array.isArray(input) ? input : {};
      const taskId =
        task.operation === "record"
          ? "record-task"
          : task.operation === "archive_extract"
            ? "extract-task"
            : `synthetic-${++sequence}`;
      if (task.operation === "validate_tool") {
        responses.set(taskId, {
          status: "succeeded",
          result: { type: "result", tool: { valid: true, version: "2.193.2" } },
        });
      } else if (task.operation === "demo_metadata") {
        responses.set(taskId, {
          status: "succeeded",
          result: { type: "result", metadata: controls.metadata },
        });
      } else if (task.operation === "archive_list") {
        responses.set(taskId, {
          status: "succeeded",
          result: {
            type: "result",
            archiveEntries: controls.archiveEntries.map((entry) => ({ ...entry })),
          },
        });
      } else if (task.operation === "archive_extract") {
        responses.set(taskId, {
          status: "succeeded",
          result: {
            type: "result",
            archiveExtract: {
              demo: { handle: "imported-demo", name: "fixture.ZIP › fixture.DEM" },
              metadata: controls.metadata,
            },
          },
        });
      } else if (task.operation === "inspect") {
        responses.set(taskId, {
          status: "succeeded",
          result: {
            type: "result",
            inspect: {
              players,
              highlights: task.playerId ? highlights : [],
              ...(task.includeRecordingChoices && { recordingChoices }),
            },
          },
        });
      } else if (task.operation === "preflight") {
        responses.set(taskId, {
          status: "succeeded",
          result: {
            type: "result",
            preflight: {
              sufficient: controls.enough,
              volumes: [
                {
                  label: "D:",
                  requiredBytes: 2_000_000_000,
                  availableBytes: controls.enough ? 4_000_000_000 : 1_000_000_000,
                  missingBytes: controls.enough ? 0 : 1_000_000_000,
                },
              ],
            },
          },
        });
      } else {
        responses.set(taskId, {
          status: "succeeded",
          result: {
            type: "result",
            batch: {
              output_dir: outputDirectory,
              segments: [],
              compilations: { player: { output: compilation } },
              failures: [],
            },
          },
        });
      }
      return { taskId };
    }),
    progress: vi.fn<Cs2Api["progress"]>(async (id) => {
      if (id === "extract-task" && controls.extracting) {
        return {
          status: "running",
          progress: { done: 54, total: 100, current: "正在解压…", stage: "archive-extract" },
        };
      }
      if (id === "record-task" && controls.recording) {
        return {
          status: "running",
          progress: { done: 1, total: 3, current: "正在录制", stage: "record" },
          warnings: controls.warnings,
        };
      }
      const response = responses.get(id);
      if (!response) throw new Error("没有合成响应");
      return id === "record-task" ? { ...response, warnings: controls.warnings } : response;
    }),
    cancel: vi.fn<Cs2Api["cancel"]>(async (id) => {
      if (id === "extract-task") {
        controls.extracting = false;
        responses.set(id, { status: "cancelled" });
        return null;
      }
      controls.recording = false;
      responses.set(id, {
        status: "cancelled",
        result: {
          type: "result",
          batch: {
            output_dir: outputDirectory,
            segments: [{ id: 1, output: `${outputDirectory}/player-clips/001.mp4` }],
            compilations: {},
            failures: [],
            uncompleted: [{ id: 2, perspective: "player" }],
          },
        },
      });
      return null;
    }),
    openOutput: vi.fn<Cs2Api["openOutput"]>(async () => null),
    loadSettings: vi.fn<Cs2Api["loadSettings"]>(async () => ({ ...savedSettings })),
    saveSettings: vi.fn<Cs2Api["saveSettings"]>(async (settings: Settings) => {
      savedSettings = { ...settings };
      return null;
    }),
    loadCrosshairCode: vi.fn<Cs2Api["loadCrosshairCode"]>(async () => savedCrosshair),
    saveCrosshairCode: vi.fn<Cs2Api["saveCrosshairCode"]>(async (code) => {
      savedCrosshair = code;
      return null;
    }),
    loadBookmark: vi.fn<Cs2Api["loadBookmark"]>(async () => null),
    saveBookmark: vi.fn<Cs2Api["saveBookmark"]>(async () => null),
  } satisfies Cs2Api;
  return {
    api,
    controls,
    selected,
    responses,
    drop: (...args: Parameters<DropListener>) => {
      if (!controls.extracting && /\.dem$/iu.test(args[0].name)) selected.demo = args[0];
      acceptDrop?.(...args);
    },
  };
}

let container: HTMLDivElement;
let root: Root;
const originalScrollIntoView = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  if (originalScrollIntoView) {
    Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
  } else {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
  }
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Name = string | RegExp;

const normalize = (value: string | null) => value?.trim().replace(/\s+/gu, " ") ?? "";
const matches = (actual: string, name?: Name) =>
  name === undefined || (typeof name === "string" ? actual === name : name.test(actual));

// 只查询用例里的原生角色和显式 ARIA 角色，避免测试依赖样式或布局。
function roleOf(element: Element): string | null {
  const explicit = element.getAttribute("role");
  if (explicit) return explicit;
  if (element instanceof HTMLInputElement) {
    if (["checkbox", "radio"].includes(element.type)) return element.type;
    return null;
  }
  switch (element.tagName) {
    case "BUTTON":
      return "button";
    case "SELECT":
      return "combobox";
    case "OPTION":
      return "option";
    case "PROGRESS":
      return "progressbar";
    case "NAV":
      return "navigation";
    case "OL":
    case "UL":
      return "list";
    case "LI":
      return "listitem";
    case "TR":
      return "row";
    case "SECTION":
      return element.hasAttribute("aria-label") || element.hasAttribute("aria-labelledby")
        ? "region"
        : null;
    default:
      return /^H[1-6]$/u.test(element.tagName) ? "heading" : null;
  }
}

function visible(element: Element): boolean {
  for (let ancestor: Element | null = element; ancestor; ancestor = ancestor.parentElement) {
    if (ancestor.hasAttribute("hidden") || ancestor.getAttribute("aria-hidden") === "true")
      return false;
  }
  return true;
}

function nameOf(element: HTMLElement): string {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const text = labelledBy
      .split(/\s+/u)
      .map((id) => document.getElementById(id)?.textContent)
      .join(" ");
    return normalize(text);
  }
  const label = element.getAttribute("aria-label");
  if (label !== null) return normalize(label);
  if (
    element instanceof HTMLButtonElement ||
    element instanceof HTMLInputElement ||
    element instanceof HTMLSelectElement
  ) {
    const labels = [...(element.labels ?? [])];
    if (labels.length) {
      const labelText = labels.map((source) => {
        const copy = source.cloneNode(true) as HTMLElement;
        for (const child of Array.from(copy.getElementsByTagName("*"))) {
          if (["BUTTON", "INPUT", "SELECT", "SMALL"].includes(child.tagName)) child.remove();
        }
        return copy.textContent;
      });
      return normalize(labelText.join(" "));
    }
  }
  const clone = element.cloneNode(true) as HTMLElement;
  for (const child of Array.from(clone.getElementsByTagName("*"))) {
    if (child.getAttribute("aria-hidden") === "true") child.remove();
  }
  return normalize(clone.textContent);
}

function allByRole(role: string, name?: Name, scope: Element = container): HTMLElement[] {
  return Array.from(scope.getElementsByTagName("*")).filter(
    (element): element is HTMLElement =>
      element instanceof HTMLElement &&
      roleOf(element) === role &&
      visible(element) &&
      matches(nameOf(element), name),
  );
}

function getByRole(role: string, name?: Name, scope: Element = container): HTMLElement {
  const found = allByRole(role, name, scope);
  if (found.length !== 1) {
    throw new Error(`预期一个 ${role} ${String(name ?? "")}，找到 ${found.length} 个`);
  }
  return found[0]!;
}

function button(label: Name, scope: Element = container) {
  return getByRole("button", label, scope) as HTMLButtonElement;
}

async function click(label: Name, scope: Element = container) {
  await act(async () => button(label, scope).click());
}

function input(label: string) {
  const field = Array.from(container.getElementsByTagName("input")).find(
    (candidate) => visible(candidate) && nameOf(candidate) === label,
  );
  if (!field) throw new Error(`未找到字段 ${label}`);
  return field;
}

async function select(label: string, value: string, optionName: Name = value) {
  const control = getByRole("combobox", label);
  if (control instanceof HTMLSelectElement) {
    await act(async () => {
      control.value = value;
      control.dispatchEvent(new Event("change", { bubbles: true }));
    });
    return;
  }
  await act(async () => {
    control.focus();
    control.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  const option = getByRole("option", optionName, document.body);
  await act(async () => option.click());
}

async function editInput(label: string, value: string) {
  const control = input(label);
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(control, value);
    control.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const editTime = (value: string) => editInput("用于命名的时间", value);
const steps = () => getByRole("navigation", "录制步骤");
const clips = () => getByRole("list", "片段列表");
const demo = () => getByRole("region", "Demo 文件");
const dialogs = () => allByRole("dialog", undefined, document.body);
const dialog = (title?: Name) => getByRole("dialog", title, document.body);
const picks = () =>
  allByRole("checkbox", /^选择(?:高光|狙杀|击杀) \d+$/u, getByRole("region", "选择片段"));
const rowPick = (id: number) =>
  getByRole("checkbox", new RegExp(`^选择(?:高光|狙杀|击杀) ${id}$`, "u"), clips());
const rowXray = (id: number) =>
  getByRole("switch", new RegExp(`^显示(?:高光|狙杀|击杀) ${id} 的 X 光轮廓$`, "u"), clips());
const checkBox = (label: string) => getByRole("checkbox", label);
const switchControl = (label: string) => getByRole("switch", label);
const checked = (element: HTMLElement) =>
  element instanceof HTMLInputElement
    ? element.checked
    : element.getAttribute("aria-checked") === "true";

async function toggle(control: HTMLElement) {
  await act(async () => control.click());
}

const toggleCheckBox = (label: string) => toggle(checkBox(label));
const toggleSwitch = (label: string) => toggle(switchControl(label));
const choosePlayer = (index: number) => {
  const player = players[index]!;
  return select("玩家", player.steamid64, `${player.name} · ${player.steamid64}`);
};
const selectFilter = (value: string) =>
  select("筛选类型", value, { clutch: "残局", sniper: "狙杀", kill: "击杀" }[value] ?? /^全部/u);
const goStep = (name: string) => click(name, steps());
const readSettings = () => click("设置");
const returnFromSettings = () => click("返回 CS2 高光");
const next = () => click("下一步");
const startRecording = () => click("开始录制");
const operationOf = (request: Parameters<Cs2Api["start"]>[0]) =>
  typeof request === "object" && request !== null && !Array.isArray(request)
    ? request.operation
    : undefined;

async function demoAndDirectories() {
  await click("选择文件");
  await click("解析 Demo");
  const playerSelect = getByRole("combobox", "玩家");
  if (playerSelect instanceof HTMLSelectElement) {
    expect(getByRole("option", "合成玩家 · 00000000000000001", playerSelect)).toBeTruthy();
  }
  await choosePlayer(0);
  await readSettings();
  await click("选择成品目录");
  await click("确认默认工作目录");
  await returnFromSettings();
}

it("根据筛选勾选高光，开始录制时自动检查空间并阻止空间不足的任务", async () => {
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  expect(api.pick).toHaveBeenCalledWith("work", "default");
  await click("全选");
  await click("全不选");
  await selectFilter("clutch");
  expect(picks()).toHaveLength(1);
  await click("全选当前列表");
  await next();
  controls.enough = false;
  await startRecording();
  expect(dialog("磁盘空间不足").textContent).toContain("2.00 GB");
  expect(dialog("磁盘空间不足").textContent).toContain("1.00 GB");
  expect(api.start.mock.lastCall?.[0]).toMatchObject({ operation: "preflight", selectedIds: [2] });
  expect(api.start.mock.calls.some(([request]) => operationOf(request) === "record")).toBe(false);
  await click("取消", dialog("磁盘空间不足"));

  controls.enough = true;
  await toggleSwitch("显示 X 光轮廓");
  await startRecording();
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({
    operation: "preflight",
    selectedIds: [2],
    xray: true,
  });
  expect(api.start).toHaveBeenLastCalledWith(
    {
      operation: "record",
      playerId: players[0]!.steamid64,
      selectedIds: [2],
      platform: "5E",
      matchTime: "2026-12-01_2130",
      aspect: "16:9",
      xray: true,
      xrayByHighlight: { 2: true },
      hideAllUi: false,
      victimCompilation: false,
      victimAfter: 1,
      keepRaw: false,
    },
    ["fixture-demo", "fixture-output", "fixture-work"],
    ["fixture-cs2", "fixture-hlae", "fixture-ffmpeg"],
  );
  await click("打开输出文件夹");
  expect(api.openOutput).toHaveBeenCalledWith("record-task", undefined);
  await click("用系统播放器打开 高光合集.mp4");
  expect(api.openOutput).toHaveBeenCalledWith("record-task", compilation);
});

it("默认仅录制高光，保留手动勾选，关闭所有录制内容后阻止预检和录制", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  expect(api.start).toHaveBeenCalledWith(
    { operation: "inspect", playerId: players[0]!.steamid64, includeRecordingChoices: true },
    ["fixture-demo"],
    undefined,
  );
  expect(["录制高光", "全部狙杀", "全部击杀"].map((label) => checked(checkBox(label)))).toEqual([
    true,
    false,
    false,
  ]);
  expect(picks()).toHaveLength(2);
  expect([checked(rowPick(1)), checked(rowPick(2))]).toEqual([false, false]);
  expect(container.textContent).toMatch(/已选\s*0/u);
  expect(button("下一步").disabled).toBe(true);
  await click("全选");
  expect(button("下一步").disabled).toBe(false);
  await toggleCheckBox("录制高光");
  expect(container.textContent).toContain("请至少选择一种录制内容");
  expect(picks()).toHaveLength(0);
  expect(button("下一步").disabled).toBe(true);
  await next();
  expect(allByRole("button", "开始录制")).toHaveLength(0);
  expect(api.start.mock.calls.some(([request]) => operationOf(request) === "preflight")).toBe(
    false,
  );
  await toggleCheckBox("录制高光");
  expect([checked(rowPick(1)), checked(rowPick(2))]).toEqual([false, false]);
});

it("切换录制内容不会重新解析，新增片段自动勾选，勾选和 X 光按片段身份保留", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  const taskStarts = api.start.mock.calls.length;
  await act(async () => rowPick(1).click());
  await act(async () => rowXray(1).click());
  await toggleCheckBox("全部狙杀");
  expect([1, 2, 3].map((id) => checked(rowPick(id)))).toEqual([true, false, true]);
  expect(container.textContent).toMatch(/已选\s*2/u);
  await selectFilter("sniper");
  expect(picks()).toHaveLength(1);
  expect(nameOf(picks()[0]!)).toBe("选择狙杀 3");
  await act(async () => rowPick(3).click());
  await act(async () => rowXray(3).click());
  await toggleCheckBox("全部击杀");
  expect(picks()).toHaveLength(1);
  expect([checked(rowPick(4)), checked(rowXray(4))]).toEqual([false, true]);
  expect(getByRole("option", "击杀", getByRole("combobox", "筛选类型"))).toBeTruthy();
  await selectFilter("kill");
  expect(picks()).toHaveLength(1);
  expect([checked(rowPick(3)), checked(rowXray(3))]).toEqual([true, false]);
  await selectFilter("");
  expect([checked(rowPick(1)), checked(rowXray(1))]).toEqual([true, true]);
  await toggleCheckBox("录制高光");
  expect(picks()).toHaveLength(2);
  expect([checked(rowPick(1)), checked(rowXray(1))]).toEqual([true, false]);
  expect([checked(rowPick(2)), checked(rowXray(2))]).toEqual([false, true]);
  expect(api.start.mock.calls).toHaveLength(taskStarts);
  await next();
  await startRecording();
  const configuration = {
    recordingContent: { highlights: false, snipers: true, kills: true },
    selectedIds: [1],
    xrayByHighlight: { 1: false },
  };
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({
    operation: "preflight",
    ...configuration,
  });
  expect(api.start.mock.calls.at(-1)?.[0]).toMatchObject({ operation: "record", ...configuration });
});

it("关闭狙杀时移除无效的筛选和勾选，重新显示片段时恢复默认勾选", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggleCheckBox("全部狙杀");
  await selectFilter("sniper");
  await act(async () => rowPick(3).click());
  expect(checked(rowPick(3))).toBe(false);
  await toggleCheckBox("全部狙杀");
  expect(getByRole("combobox", "筛选类型")).toHaveProperty("value", "");
  expect(picks()).toHaveLength(2);
  await toggleCheckBox("全部狙杀");
  expect(checked(rowPick(3))).toBe(true);
});

it("单独开启狙杀或击杀时，只显示对应片段并自动勾选新片段", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggleCheckBox("录制高光");
  await toggleCheckBox("全部狙杀");
  expect(picks()).toHaveLength(1);
  expect(rowPick(1).getAttribute("aria-label")).toBe("选择狙杀 1");
  expect(checked(rowPick(1))).toBe(true);
  await toggleCheckBox("全部击杀");
  await act(async () => rowPick(2).click());
  await act(async () => rowXray(2).click());
  expect([checked(rowPick(2)), checked(rowXray(2))]).toEqual([false, true]);
  await toggleCheckBox("全部狙杀");
  expect(picks()).toHaveLength(2);
  expect([1, 2].map((id) => rowPick(id).getAttribute("aria-label"))).toEqual([
    "选择击杀 1",
    "选择击杀 2",
  ]);
  expect([checked(rowPick(1)), checked(rowPick(2))]).toEqual([true, false]);
  expect(checked(rowXray(2))).toBe(true);
  await toggleCheckBox("录制高光");
  expect(picks()).toHaveLength(4);
  expect([1, 2, 3, 4].map((id) => checked(rowPick(id)))).toEqual([false, false, true, false]);
});

it("开关全部狙杀改变同一击杀的分类时，保留手动取消勾选和 X 光", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggleCheckBox("全部击杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择击杀 4");
  expect(checked(rowPick(4))).toBe(true);
  await act(async () => rowPick(4).click());
  await act(async () => rowXray(4).click());

  await toggleCheckBox("全部狙杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择狙杀 4");
  expect([checked(rowPick(4)), checked(rowXray(4))]).toEqual([false, true]);
  await toggleCheckBox("全部狙杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择击杀 4");
  expect([checked(rowPick(4)), checked(rowXray(4))]).toEqual([false, true]);
  await toggleCheckBox("全部狙杀");
  await next();
  await startRecording();
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({
    operation: "preflight",
    selectedIds: [3],
    xrayByHighlight: { 3: false },
  });
});

it("高光吸收相邻击杀延长录制窗口时，保留同一高光的勾选和 X 光", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await act(async () => rowPick(1).click());
  await act(async () => rowXray(1).click());
  await toggleCheckBox("全部击杀");
  expect(clips().textContent).toContain("11.8 秒");
  expect([checked(rowPick(1)), checked(rowXray(1))]).toEqual([true, true]);
  await toggleCheckBox("全部击杀");
  expect(clips().textContent).toContain("11.5 秒");
  expect([checked(rowPick(1)), checked(rowXray(1))]).toEqual([true, true]);
});

it("逐段 X 光保留手动修改，未修改的段跟随总开关，并随录制选项提交", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await readSettings();
  expect(container.textContent).toContain("请先打开并登录 Steam，并退出正在运行的 CS2。");
  await returnFromSettings();
  await demoAndDirectories();
  expect(clips().textContent?.match(/\d+\.\d+\s*秒/gu)).toEqual(["11.5 秒", "4.8 秒"]);
  await click("全选");
  expect([checked(rowXray(1)), checked(rowXray(2))]).toEqual([false, false]);
  await next();
  expect([
    checked(switchControl("显示 X 光轮廓")),
    checked(switchControl("去掉所有界面（只保留准星）")),
  ]).toEqual([false, false]);
  await toggleSwitch("显示 X 光轮廓");
  await click("上一步");
  expect([checked(rowXray(1)), checked(rowXray(2))]).toEqual([true, true]);
  await toggle(rowXray(1));
  await next();
  await toggleSwitch("显示 X 光轮廓");
  await click("上一步");
  expect([checked(rowXray(1)), checked(rowXray(2))]).toEqual([false, false]);
  expect(rowXray(1).hasAttribute("aria-description")).toBe(false);
  await next();
  await toggleSwitch("显示 X 光轮廓");
  await click("上一步");
  expect([checked(rowXray(1)), checked(rowXray(2))]).toEqual([false, true]);
  expect(rowXray(1).getAttribute("aria-description")).toBe("已单独设置，与全局 X 光不同");
  await next();
  await toggleSwitch("去掉所有界面（只保留准星）");
  await toggleSwitch("录制受害者视角与合集");
  await startRecording();
  const configuration = {
    selectedIds: [1, 2],
    xray: true,
    xrayByHighlight: { 1: false, 2: true },
    hideAllUi: true,
    victimCompilation: true,
  };
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({
    operation: "preflight",
    ...configuration,
  });
  expect(api.start.mock.calls.at(-1)?.[0]).toMatchObject({ operation: "record", ...configuration });
});

it("逐段 X 光与全局不同时显示标记和无障碍说明，恢复一致后移除", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  expect(rowXray(1).hasAttribute("aria-description")).toBe(false);

  await toggle(rowXray(1));
  expect(rowXray(1).getAttribute("aria-description")).toBe("已单独设置，与全局 X 光不同");
  expect(clips().textContent).toContain("单独设置");
  expect(rowXray(2).hasAttribute("aria-description")).toBe(false);

  await toggle(rowXray(1));
  expect(rowXray(1).hasAttribute("aria-description")).toBe(false);
  expect(clips().textContent).not.toContain("单独设置");
});

it("只提交选中的高光设置，重新生成高光时恢复跟随总开关", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await act(async () => rowXray(1).click());
  expect(checked(rowXray(1))).toBe(true);

  await selectFilter("clutch");
  await click("全选当前列表");
  await next();
  await startRecording();
  const request = api.start.mock.calls.at(-2)?.[0];
  expect(request).toMatchObject({ operation: "preflight", selectedIds: [2], xray: false });
  expect(request).toHaveProperty("xrayByHighlight", { 2: false });
  await click("再录一次");
  await selectFilter("");
  expect(checked(rowXray(1))).toBe(true);
  await choosePlayer(1);
  expect([checked(rowXray(1)), checked(rowXray(2))]).toEqual([false, false]);
});

it("将第二位同名玩家和 4:3 拉伸选项送到预检及录制任务", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await choosePlayer(1);
  await click("全选");
  await next();
  await select("画面比例", "4:3-stretched", "4:3 拉伸");
  await toggleSwitch("录制受害者视角与合集");
  await startRecording();

  const configuration = {
    playerId: players[1]!.steamid64,
    aspect: "4:3-stretched",
    xray: false,
    victimCompilation: true,
  };
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({
    operation: "preflight",
    ...configuration,
  });
  expect(api.start.mock.calls.at(-1)?.[0]).toMatchObject({
    operation: "record",
    ...configuration,
  });
});

it("遮住备用准星输入，只把已保存且通过格式校验的设置交给录制请求", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await readSettings();

  const label = "我的准星分享码";
  expect(
    Array.from(container.getElementsByTagName("input")).some((field) => field.type === "password"),
  ).toBe(false);
  await click("设置准星分享码");
  const password = input(label);
  expect(password.type).toBe("password");
  await editInput(label, "无效输入");
  expect(password.getAttribute("aria-invalid")).toBe("true");
  expect(container.textContent).toContain("分享码格式不正确");
  expect(button("保存分享码").disabled).toBe(true);
  expect(api.saveCrosshairCode).not.toHaveBeenCalled();

  // 格式正确但不含真实准星数据的夹具。
  const syntheticShape = `CS${"A".repeat(44)}`;
  await editInput(label, syntheticShape);
  await click("保存分享码");
  expect(api.saveCrosshairCode.mock.lastCall?.[0] === syntheticShape).toBe(true);
  expect(password.value).toBe("");
  expect(container.textContent).toContain("已设置");
  expect(container.textContent?.includes(syntheticShape)).toBe(false);

  await returnFromSettings();
  await next();
  await startRecording();
  expect(api.start.mock.calls.at(-2)?.[0]).not.toHaveProperty("myCrosshairCode");
  const request = api.start.mock.lastCall?.[0];
  expect(
    typeof request === "object" &&
      request !== null &&
      !Array.isArray(request) &&
      request.myCrosshairCode === syntheticShape,
  ).toBe(true);

  expect(container.textContent?.includes(syntheticShape)).toBe(false);
  await readSettings();
  expect(
    Array.from(container.getElementsByTagName("input")).some((field) => field.type === "password"),
  ).toBe(false);
  await click("设置准星分享码");
  expect(input(label).value).toBe("");
  await click("清除分享码");
  expect(api.saveCrosshairCode).toHaveBeenLastCalledWith(null);
  expect(container.textContent).toContain("未设置");
  await returnFromSettings();
  await click("再录一次");
  await next();
  await startRecording();
  expect(api.start.mock.lastCall?.[0]).not.toHaveProperty("myCrosshairCode");
});

it("录制结果只显示识别出的准星来源和确认状态", async () => {
  await act(async () => {
    root.render(
      <RecordingOutputs
        recording={{ taskId: "record-task", victimCompilation: true }}
        status="succeeded"
        result={{
          output_dir: outputDirectory,
          segments: [
            { id: 1, output: "001.mp4", crosshair_source: "demo", crosshair_confirmed: true },
            { id: 2, output: "002.mp4", crosshair_source: "personal", crosshair_confirmed: true },
            { id: 3, output: "003.mp4", crosshair_source: "default", crosshair_confirmed: false },
            { id: 4, output: "004.mp4" },
          ],
          compilations: {},
          failures: [],
        }}
        busy={false}
        onOpen={() => undefined}
      />,
    );
  });
  expect(container.textContent).toContain("准星 录像 · 已确认应用");
  expect(container.textContent).toContain("准星 我的 · 已确认应用");
  expect(container.textContent).toContain("准星 默认 · 未确认应用分享码");
  expect(container.textContent?.match(/准星/gu)).toHaveLength(3);
});

it("接收宿主认可的拖入并重新读取预填信息，不沿用上一份 Demo 的高光和预检", async () => {
  const { api, controls, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await readSettings();
  expect(getByRole("region", "输出").textContent).toContain("比赛时间");
  await returnFromSettings();
  await click("全选");
  await next();
  controls.enough = false;
  await startRecording();
  await click("取消", dialog("磁盘空间不足"));
  expect(button("开始录制").disabled).toBe(false);
  expect(api.start.mock.lastCall?.[0]).toMatchObject({ operation: "preflight", platform: "5E" });

  controls.metadata = { platform: "完美", matchTime: "2026-12-02_1030", timeSource: "file" };
  await act(async () => drop({ handle: "synthetic-drop", name: "合成回放.dem" }));
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    ["synthetic-drop"],
    undefined,
  );
  expect(demo().textContent).toContain("合成回放.dem");
  expect(allByRole("list", "片段列表")).toHaveLength(0);
  expect(button("录制", steps()).disabled).toBe(true);
  expect(button("解析 Demo").disabled).toBe(false);
  await readSettings();
  expect(getByRole("combobox", "平台")).toHaveProperty("value", "完美");
  expect(input("用于命名的时间").value).toBe("2026-12-02T10:30");
  expect(getByRole("region", "输出").textContent).toContain("文件时间");
  expect(api.start.mock.calls.some(([request]) => operationOf(request) === "record")).toBe(false);
});

it("拖入仅有一份 Demo 的 ZIP 后直接解压并沿用现有解析流程", async () => {
  const { api, controls, drop } = fixture();
  controls.metadata = { platform: "5E", matchTime: "2026-12-09_1300", timeSource: "archive" };
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await act(async () => drop({ handle: "zip-source", name: "fixture.ZIP" }));

  expect(dialogs()).toHaveLength(0);
  expect(api.start.mock.calls.slice(-2)).toEqual([
    [{ operation: "archive_list" }, ["zip-source"], undefined],
    [{ operation: "archive_extract", entryId: 0 }, ["zip-source"]],
  ]);
  expect(demo().textContent).toContain("fixture.ZIP › fixture.DEM");
  expect(demo().textContent).toContain("4.0 KiB");
  await readSettings();
  expect(getByRole("region", "输出").textContent).toContain("压缩包时间");
  expect(input("用于命名的时间").value).toBe("2026-12-09T13:00");
  expect(getByRole("combobox", "平台")).toHaveProperty("value", "5E");
  await returnFromSettings();
  await click("解析 Demo");
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "inspect" },
    ["imported-demo"],
    undefined,
  );
});

it("弹出多条目列表并解压明确选中的子目录 Demo", async () => {
  const { api, controls, drop } = fixture();
  controls.archiveEntries = [
    { id: 3, name: "第一份.dem", sizeBytes: 2048 },
    { id: 6, name: "第二层/更深层/第二份.DEM", sizeBytes: 2_097_152 },
  ];
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await act(async () => drop({ handle: "zip-source", name: "fixture.ZIP" }));

  const archive = dialog("选择要导入的 Demo");
  expect(archive.textContent).toContain("第一份.dem");
  expect(archive.textContent).toContain("2.0 KiB");
  expect(archive.textContent).toContain("第二层/更深层/第二份.DEM");
  expect(archive.textContent).toContain("2.0 MiB");
  expect(button("解压所选 Demo", archive).disabled).toBe(true);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "archive_list" },
    ["zip-source"],
    undefined,
  );
  await toggle(getByRole("radio", /第二份\.DEM/u, archive));
  await click("解压所选 Demo", archive);

  expect(dialogs()).toHaveLength(0);
  expect(api.start).toHaveBeenLastCalledWith({ operation: "archive_extract", entryId: 6 }, [
    "zip-source",
  ]);
  expect(demo().textContent).toContain("fixture.ZIP › fixture.DEM");
  expect(demo().textContent).toContain("2.0 MiB");
});

it("取消多条目选择时保留当前 Demo、高光和原录制配置", async () => {
  const { api, controls, drop } = fixture();
  controls.archiveEntries.push({ id: 1, name: "其他.dem", sizeBytes: 542 });
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  controls.enough = false;
  await startRecording();
  expect(api.start.mock.lastCall?.[0]).toMatchObject({
    operation: "preflight",
    selectedIds: [1, 2],
  });
  await click("取消", dialog("磁盘空间不足"));

  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  await click("取消", dialog("选择要导入的 Demo"));
  expect(dialogs()).toHaveLength(0);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "archive_list" },
    ["zip-source"],
    undefined,
  );
  await goStep("导入");
  expect(demo().textContent).toContain("fixture.dem");
  await goStep("选择");
  expect(picks().map(checked)).toEqual([true, true]);
  await goStep("录制");
  expect(button("开始录制").disabled).toBe(false);
  controls.enough = true;
  await startRecording();
  expect(api.start.mock.calls.at(-2)).toEqual([
    expect.objectContaining({ operation: "preflight", selectedIds: [1, 2] }),
    ["fixture-demo", "fixture-output", "fixture-work"],
    ["fixture-cs2", "fixture-hlae", "fixture-ffmpeg"],
  ]);
});

it("显示解压百分比，拒绝并发拖入并在取消后保留原 Demo", async () => {
  vi.useFakeTimers();
  const { api, controls, drop } = fixture();
  controls.extracting = true;
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click("选择文件");
  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  expect(demo().textContent).toContain("正在解压…");
  expect(demo().textContent).toContain("54%");
  expect(getByRole("progressbar", "解压进度")).toHaveProperty("value", 54);

  await act(async () => drop({ handle: "new-drop", name: "另一个合成回放.dem" }));
  expect(getByRole("alert").textContent).toBe("正在解压，请稍候或先取消");
  await click("取消解压");
  expect(api.cancel).toHaveBeenCalledWith("extract-task");
  await act(async () => vi.advanceTimersByTimeAsync(650));

  expect(demo().textContent).toContain("fixture.dem");
  expect(container.textContent).not.toContain("另一个合成回放.dem");
  expect(button("解析 Demo").disabled).toBe(false);
  expect(api.start).not.toHaveBeenCalledWith(
    { operation: "demo_metadata" },
    ["new-drop"],
    undefined,
  );
});

it("在选择页拖入压缩包时仍能取消解压，并回到原来的片段选择", async () => {
  vi.useFakeTimers();
  const { api, controls, drop } = fixture();
  controls.extracting = true;
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");

  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  expect(getByRole("progressbar", "解压进度")).toHaveProperty("value", 54);
  await click("取消解压");
  expect(api.cancel).toHaveBeenCalledWith("extract-task");
  await act(async () => vi.advanceTimersByTimeAsync(650));

  expect(button("选择", steps()).getAttribute("aria-current")).toBe("step");
  expect(picks().map(checked)).toEqual([true, true]);
});

it("在设置页拖入多 Demo 包能选择条目并取消解压", async () => {
  vi.useFakeTimers();
  const { api, controls, drop } = fixture();
  controls.archiveEntries.push({ id: 7, name: "其他.dem", sizeBytes: 542 });
  controls.extracting = true;
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click("设置");

  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  const archive = dialog("选择要导入的 Demo");
  await toggle(getByRole("radio", /其他\.dem/u, archive));
  await click("解压所选 Demo", archive);
  expect(getByRole("progressbar", "解压进度")).toHaveProperty("value", 54);
  expect(getByRole("heading", "设置")).toBeTruthy();
  await click("取消解压");
  expect(api.cancel).toHaveBeenCalledWith("extract-task");
  await act(async () => vi.advanceTimersByTimeAsync(650));

  expect(getByRole("heading", "设置")).toBeTruthy();
  expect(button("返回 CS2 高光").disabled).toBe(false);
  await click("返回 CS2 高光");
  expect(button("选择文件").disabled).toBe(false);
});

it("关闭已导入的 Demo 会交还宿主授权并清除当前 Demo 信息", async () => {
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  await click("解析 Demo");
  await goStep("导入");
  await click("关闭 Demo");

  expect(api.closeDemo).toHaveBeenCalledWith("imported-demo");
  expect(demo().textContent).toContain("拖入 Demo 或压缩包");
  expect(demo().textContent).not.toContain("fixture.DEM");
  expect(container.textContent).not.toContain("合成玩家");
  expect(button("解析 Demo").disabled).toBe(true);
  expect(button("选择", steps()).disabled).toBe(true);
});

it("环境检查期间立即显示拖入的 Demo，检查完成后才读取新文件", async () => {
  vi.useFakeTimers();
  const { api, selected, drop } = fixture();
  selected.demo = path("demo");
  api.progress.mockResolvedValueOnce({ status: "running" });
  await act(async () => root.render(<Cs2Workbench api={api} />));
  expect(api.start).toHaveBeenCalledExactlyOnceWith(
    { operation: "validate_tool", tool: "cs2" },
    ["fixture-cs2"],
    undefined,
  );

  await act(async () => drop({ handle: "startup-drop", name: "启动时拖入.dem" }));
  expect(demo().textContent).toContain("启动时拖入.dem");
  expect(demo().textContent).toContain("等待当前步骤完成后读取");
  expect(api.start).toHaveBeenCalledTimes(1);

  await act(async () => vi.advanceTimersByTimeAsync(650));
  expect(api.start).not.toHaveBeenCalledWith(
    { operation: "demo_metadata" },
    ["fixture-demo"],
    undefined,
  );
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    ["startup-drop"],
    undefined,
  );
  expect(demo().textContent).toContain("启动时拖入.dem");
  expect(demo().textContent).not.toContain("等待当前步骤完成后读取");
  expect(button("解析 Demo").disabled).toBe(false);
});

it("解析期间立即更新排队的文件名，完成后读取最后拖入的 Demo", async () => {
  vi.useFakeTimers();
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click("选择文件");
  api.progress.mockResolvedValueOnce({ status: "running" });
  await click("解析 Demo");
  expect(api.start).toHaveBeenLastCalledWith({ operation: "inspect" }, ["fixture-demo"], undefined);

  await act(async () => drop({ handle: "first-drop", name: "第一份合成回放.dem" }));
  expect(demo().textContent).toContain("第一份合成回放.dem");
  expect(demo().textContent).toContain("等待当前步骤完成后读取");
  await act(async () => drop({ handle: "last-drop", name: "最后一份合成回放.dem" }));
  expect(demo().textContent).toContain("最后一份合成回放.dem");
  expect(demo().textContent).not.toContain("第一份合成回放.dem");
  expect(button("解析 Demo").disabled).toBe(true);
  expect(api.start).toHaveBeenLastCalledWith({ operation: "inspect" }, ["fixture-demo"], undefined);

  await act(async () => vi.advanceTimersByTimeAsync(650));
  expect(api.start).not.toHaveBeenCalledWith(
    { operation: "demo_metadata" },
    ["first-drop"],
    undefined,
  );
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    ["last-drop"],
    undefined,
  );
  expect(demo().textContent).toContain("最后一份合成回放.dem");
  expect(demo().textContent).not.toContain("等待当前步骤完成后读取");
  expect(container.textContent).not.toContain("合成玩家");
  expect(button("解析 Demo").disabled).toBe(false);
});

it("编辑平台和时间后使用新值重新预检", async () => {
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  controls.enough = false;
  await startRecording();
  expect(api.start.mock.lastCall?.[0]).toMatchObject({
    operation: "preflight",
    platform: "5E",
    matchTime: "2026-12-01_2130",
  });
  await click("去设置更换目录", dialog("磁盘空间不足"));
  expect(document.activeElement).toBe(getByRole("heading", "输出"));
  await select("平台", "FACEIT");
  await editTime("2026-12-03T09:25");
  expect(getByRole("region", "输出").textContent).toContain("手动填写");
  await returnFromSettings();
  controls.enough = true;
  await startRecording();
  const naming = { platform: "FACEIT", matchTime: "2026-12-03_0925" };
  expect(api.start.mock.calls.at(-2)?.[0]).toMatchObject({ operation: "preflight", ...naming });
  expect(api.start).toHaveBeenLastCalledWith(
    expect.objectContaining({ operation: "record", ...naming }),
    ["fixture-demo", "fixture-output", "fixture-work"],
    ["fixture-cs2", "fixture-hlae", "fixture-ffmpeg"],
  );
});

it("录制中锁定步骤和设置，取消后恢复并展示已发布单段及未完成明细", async () => {
  vi.useFakeTimers();
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  controls.recording = true;
  await startRecording();
  expect(allByRole("button", undefined, steps())).toHaveLength(4);
  expect(
    allByRole("button", undefined, steps()).every(
      (control) => (control as HTMLButtonElement).disabled,
    ),
  ).toBe(true);
  expect(button("设置").disabled).toBe(true);
  expect(container.textContent).toContain("第 2 / 3 段");
  expect(allByRole("combobox", "画面比例")).toHaveLength(0);
  await click("取消录制");
  await act(async () => vi.advanceTimersByTimeAsync(660));
  expect(api.cancel).toHaveBeenCalledWith("record-task");
  expect(getByRole("heading", "已取消录制")).toBeTruthy();
  expect(button("用系统播放器打开 001.mp4")).toBeTruthy();
  expect(getByRole("region", "未完成的片段").textContent).toContain("录制被取消");
  expect(button("导入", steps()).disabled).toBe(false);
  expect(button("设置").disabled).toBe(false);
});

it("录制中和结束后都展示警告原因，只使用宿主提供的结构化字段", async () => {
  vi.useFakeTimers();
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  const warning = {
    code: "CS2_BATCH_TAKE",
    highlightId: 2,
    perspective: "player",
    take: 1,
    reason: "armed_observer",
    message: "模拟原始消息不可展示",
  } as const;
  controls.warnings = [warning];
  controls.recording = true;
  await startRecording();
  const visibleWarnings = () => allByRole("region", "整批录制警告")[0];
  expect(visibleWarnings()?.textContent).toContain(
    "片段 2 · 主视角 · 会话第 1 段 · 开录窗口已过，第一人称视角未就绪",
  );
  expect(visibleWarnings()?.textContent).not.toContain(warning.message);
  await click("取消录制");
  await act(async () => vi.advanceTimersByTimeAsync(660));
  expect(getByRole("heading", "已取消录制")).toBeTruthy();
  expect(visibleWarnings()?.textContent).toContain("第一人称视角未就绪");

  controls.warnings = [];
  await click("再录一次");
  await next();
  await startRecording();
  expect(visibleWarnings()).toBeUndefined();
});

it("HLAE 版本过低时提示升级，保持空间预检关闭", async () => {
  const { api, selected, responses } = fixture();
  delete selected.hlae;
  api.probe.mockImplementation(async () => ({
    available: true,
    cs2: { selected: { ...selected }, candidates: { hlae: path("hlae") } },
  }));
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click(/^录制环境未就绪/u);
  expect(document.activeElement).toBe(getByRole("heading", "录制环境"));
  api.start.mockImplementationOnce(async () => {
    responses.set("old-hlae", {
      status: "failed",
      error: { code: "HLAE_TOO_OLD", message: "模拟版本过低" },
    });
    return { taskId: "old-hlae" };
  });
  await click("确认探测到的 HLAE");
  expect(api.pick).toHaveBeenCalledWith("hlae", "detected");
  expect(container.textContent).toContain("请更新到 HLAE 2.193.2 或更新版本");
  await returnFromSettings();
  await demoAndDirectories();
  await click("全选");
  await next();
  expect(button("开始录制").disabled).toBe(true);
  expect(container.textContent).toContain("请先确认 CS2、HLAE 和 FFmpeg 路径");
  expect(api.start.mock.calls.some(([request]) => operationOf(request) === "preflight")).toBe(
    false,
  );
  await click("去设置");
  expect(document.activeElement).toBe(getByRole("heading", "录制环境"));
});

it("片段或录制内容缺失时返回选择并保留玩家、筛选和录制选项", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggle(rowPick(2));
  await next();
  await toggleSwitch("显示 X 光轮廓");
  await goStep("选择");
  await selectFilter("clutch");
  await click("全不选");
  await goStep("录制");
  expect(container.textContent).toContain("请选择至少一个高光");
  expect(allByRole("button", "去设置")).toHaveLength(0);
  await click("返回选择");
  expect(getByRole("combobox", "玩家")).toHaveProperty("value", players[0]!.steamid64);
  expect(getByRole("combobox", "筛选类型")).toHaveProperty("value", "clutch");
  expect(checked(rowPick(2))).toBe(false);

  await toggleCheckBox("录制高光");
  await goStep("录制");
  expect(container.textContent).toContain("请至少选择一种录制内容");
  expect(checked(switchControl("显示 X 光轮廓"))).toBe(true);
  await click("返回选择");
  expect(button("选择", steps()).getAttribute("aria-current")).toBe("step");
  expect(checked(checkBox("录制高光"))).toBe(false);
});

it.each([
  { problem: "目录", message: "请确认成品目录和工作目录" },
  { problem: "比赛时间", message: "请填写有效的比赛时间" },
])("缺少$problem时去设置聚焦输出分组", async ({ problem, message }) => {
  const { api, controls } = fixture();
  if (problem === "比赛时间") controls.metadata.matchTime = "";
  await act(async () => root.render(<Cs2Workbench api={api} />));
  if (problem === "目录") {
    await click("选择文件");
    await click("解析 Demo");
    await choosePlayer(0);
  } else {
    await demoAndDirectories();
  }
  await click("全选");
  await next();
  expect(button("开始录制").disabled).toBe(true);
  expect(container.textContent).toContain(message);
  expect(allByRole("button", "返回选择")).toHaveLength(0);
  await click("去设置");
  expect(document.activeElement).toBe(getByRole("heading", "输出"));
});

it("仅到达过的步骤可点击，来回切换保留玩家、选择、逐段 X 光和录制选项", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  expect(button("导入", steps()).getAttribute("aria-current")).toBe("step");
  for (const step of ["选择", "录制", "结果"]) expect(button(step, steps()).disabled).toBe(true);
  await demoAndDirectories();
  await choosePlayer(1);
  expect(button("选择", steps()).getAttribute("aria-current")).toBe("step");
  expect(button("下一步").disabled).toBe(true);
  await toggle(rowPick(1));
  await toggle(rowXray(1));
  const footerSummary = () => getByRole("group", "步骤操作").textContent;
  expect(footerSummary()).toContain("已选 1 段 · 约 12 秒");
  await toggle(rowPick(2));
  expect(footerSummary()).toContain("已选 2 段 · 约 16 秒");
  await next();
  await select("画面比例", "4:3-stretched", "4:3 拉伸");
  await toggleSwitch("去掉所有界面（只保留准星）");
  const launches = api.start.mock.calls.length;
  await goStep("导入");
  expect(demo().textContent).toContain("fixture.dem");
  await next();
  expect(getByRole("combobox", "玩家")).toHaveProperty("value", players[1]!.steamid64);
  expect(picks().map(checked)).toEqual([true, true]);
  expect(checked(rowXray(1))).toBe(true);
  await goStep("录制");
  expect(getByRole("combobox", "画面比例").textContent).toContain("4:3 拉伸");
  expect(checked(switchControl("去掉所有界面（只保留准星）"))).toBe(true);
  expect(api.start.mock.calls).toHaveLength(launches);
});

it("结果页再录一次保留选择，更换 Demo 会清空并回到导入", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggle(rowPick(2));
  await toggle(rowXray(2));
  await next();
  await startRecording();
  await click("再录一次");
  expect(button("选择", steps()).getAttribute("aria-current")).toBe("step");
  expect(picks().map(checked)).toEqual([false, true]);
  expect(checked(rowXray(2))).toBe(true);
  await goStep("结果");
  await click("换个 Demo");
  expect(api.closeDemo).toHaveBeenCalledWith("fixture-demo");
  expect(button("导入", steps()).getAttribute("aria-current")).toBe("step");
  expect(button("选择", steps()).disabled).toBe(true);
  expect(button("结果", steps()).disabled).toBe(true);
  expect(demo().textContent).toContain("拖入 Demo 或压缩包");
});

const pressSettingsEscape = () =>
  act(async () => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
    );
  });

it("准星草稿失去输入焦点后仍拦截 Esc 和返回按钮，无草稿时照常返回", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await readSettings();
  expect(getByRole("navigation", "当前路径").textContent).toContain("CS2 高光");
  await click("设置准星分享码");
  const label = "我的准星分享码";
  await editInput(label, "合成未保存输入");
  button("取消编辑").focus();
  expect(document.activeElement).not.toBe(input(label));
  await pressSettingsEscape();
  expect(getByRole("heading", "设置")).toBeTruthy();
  expect(getByRole("alert").textContent).toContain("未保存的修改");
  expect(input(label).value).toBe("合成未保存输入");
  expect(api.saveCrosshairCode).not.toHaveBeenCalled();
  await returnFromSettings();
  expect(input(label).value).toBe("合成未保存输入");
  await editInput(label, "");
  await pressSettingsEscape();
  expect(button("导入", steps()).getAttribute("aria-current")).toBe("step");
  await readSettings();
  await returnFromSettings();
  expect(button("导入", steps()).getAttribute("aria-current")).toBe("step");
});

it("数字和命名时间的未完成草稿拦截 Esc 与返回，撤销后恢复原值", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  await toggleSwitch("录制受害者视角与合集");
  await readSettings();

  const seconds = "受害者死亡后的秒数";
  await editInput(seconds, "-2");
  await editTime("");
  button("返回 CS2 高光").focus();
  await pressSettingsEscape();
  expect(input(seconds).value).toBe("-2");
  expect(input("用于命名的时间").value).toBe("");
  await click("还原秒数");
  expect(input(seconds).value).toBe("1");

  await returnFromSettings();
  expect(input("用于命名的时间").value).toBe("");
  await click("还原命名时间");
  expect(input("用于命名的时间").value).toBe("2026-12-01T21:30");

  await returnFromSettings();
  expect(button("录制", steps()).getAttribute("aria-current")).toBe("step");
});

it("秒数在自动保存完成前受保护，旧保存的回执晚到时不会再次拦截", async () => {
  vi.useFakeTimers();
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  await toggleSwitch("录制受害者视角与合集");
  await readSettings();
  let finishFirstSave: (() => void) | undefined;
  api.saveSettings.mockImplementationOnce(
    () => new Promise((resolve) => (finishFirstSave = () => resolve(null))),
  );

  const seconds = "受害者死亡后的秒数";
  await editInput(seconds, "2");
  await act(async () => vi.advanceTimersByTimeAsync(300));
  await editInput(seconds, "3");
  await returnFromSettings();
  expect(input(seconds).value).toBe("3");
  await act(async () => vi.advanceTimersByTimeAsync(300));
  expect(api.saveSettings.mock.lastCall?.[0].victimAfter).toBe("3");
  expect(finishFirstSave).toBeTypeOf("function");
  await act(async () => finishFirstSave?.());

  await returnFromSettings();
  expect(button("录制", steps()).getAttribute("aria-current")).toBe("step");
});

it("有设置草稿时暂缓加载拖入的 Demo，处理草稿并返回后才读取", async () => {
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await readSettings();
  const label = "我的准星分享码";
  await click("设置准星分享码");
  await editInput(label, "合成未保存输入");
  button("取消编辑").focus();

  const dropped = { handle: "settings-drop", name: "设置中拖入的合成回放.dem" };
  await act(async () => drop(dropped));
  expect(input(label).value).toBe("合成未保存输入");
  expect(getByRole("alert").textContent).toContain("未保存的修改");
  expect(container.textContent).toContain("待导入的 Demo 将在返回后打开");
  expect(api.start).not.toHaveBeenCalledWith(
    { operation: "demo_metadata" },
    [dropped.handle],
    undefined,
  );
  await click("取消编辑");
  await returnFromSettings();
  expect(demo().textContent).toContain(dropped.name);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    [dropped.handle],
    undefined,
  );
});

it("没有草稿时拖入 Demo 仍立即关闭设置并导入", async () => {
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await readSettings();
  const dropped = { handle: "clean-settings-drop", name: "合成回放.dem" };
  await act(async () => drop(dropped));
  expect(demo().textContent).toContain(dropped.name);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    [dropped.handle],
    undefined,
  );
});

it("受害者死亡后秒数通过 aria-describedby 说明禁用原因", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  await readSettings();
  const seconds = () => input("受害者死亡后的秒数");
  const help = () =>
    document.getElementById(seconds().getAttribute("aria-describedby") ?? "")?.textContent;
  expect(Array.from(seconds().labels ?? [], (label) => label.textContent)).toEqual([
    "受害者死亡后的秒数",
  ]);
  expect(seconds().disabled).toBe(true);
  expect(help()).toBe("需先在录制步骤开启受害者视角");
  await returnFromSettings();
  await toggleSwitch("录制受害者视角与合集");
  await readSettings();
  expect(seconds().disabled).toBe(false);
  expect(help()).toBe("死亡前固定为 3 秒。");
});

it("录制选项仍在修改后保存，重新打开恢复原值", async () => {
  vi.useFakeTimers();
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await next();
  await toggleSwitch("录制受害者视角与合集");
  await readSettings();
  await editInput("受害者死亡后的秒数", "2.5");
  await toggleCheckBox("保留原始 TGA / WAV");
  await act(async () => vi.advanceTimersByTimeAsync(310));
  expect(api.saveSettings.mock.lastCall?.[0]).toEqual({
    ...defaults,
    victimCompilation: true,
    victimAfter: "2.5",
    keepRaw: true,
  });
  await act(async () => root.render(null));
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await readSettings();
  expect(input("受害者死亡后的秒数").value).toBe("2.5");
  expect(checked(checkBox("保留原始 TGA / WAV"))).toBe(true);
});
