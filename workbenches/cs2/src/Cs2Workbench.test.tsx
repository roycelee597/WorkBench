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
    loadSettings: vi.fn<Cs2Api["loadSettings"]>(async () => defaults),
    saveSettings: vi.fn<Cs2Api["saveSettings"]>(async () => null),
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

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function button(label: string, within: Element = container) {
  const match = [...within.querySelectorAll("button")].find(
    (candidate) => candidate.textContent?.trim() === label,
  );
  if (!match) throw new Error(`未找到按钮 ${label}`);
  return match;
}

async function click(label: string, within: Element = container) {
  await act(async () => button(label, within).click());
}

function field(label: string) {
  const match = [...container.querySelectorAll("label")].find(
    (candidate) => candidate.querySelector("span")?.textContent === label,
  );
  if (!match) throw new Error(`未找到字段 ${label}`);
  return match;
}

async function select(label: string, value: string) {
  const control = field(label).querySelector("select")!;
  await act(async () => {
    control.value = value;
    control.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

async function editInput(label: string, value: string) {
  const control = field(label).querySelector("input")!;
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(control, value);
    control.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const editTime = (value: string) => editInput("用于命名的时间", value);

function rowXray(id: number) {
  const input = container.querySelector<HTMLInputElement>(
    `input[aria-label^="显示"][aria-label$=" ${id} 的 X 光轮廓"]`,
  );
  if (!input) throw new Error(`未找到高光 ${id} 的 X 光开关`);
  return input;
}

function rowPick(id: number) {
  const input = container.querySelector<HTMLInputElement>(
    `input[aria-label^="选择"][aria-label$=" ${id}"]`,
  );
  if (!input) throw new Error(`未找到片段 ${id} 的选择开关`);
  return input;
}

function checkBox(label: string) {
  return field(label).querySelector("input")!;
}

async function toggleCheckBox(label: string) {
  await act(async () => checkBox(label).click());
}

async function demoAndDirectories() {
  await click("选择 Demo");
  await click("解析 Demo");
  expect(field("玩家").textContent).toContain("合成玩家 · 00000000000000001");
  await select("玩家", players[0]!.steamid64);
  await click("选择成品目录");
  expect(button("检查磁盘空间").disabled).toBe(true);
  await click("确认默认工作目录");
}

it("根据合成结果筛选及勾选高光，只有通过本次空间预检才启用录制", async () => {
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  expect(api.pick).toHaveBeenCalledWith("work", "default");
  await click("全选");
  await click("全不选");
  await select("筛选类型", "clutch");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  await click("全选当前列表");
  controls.enough = false;
  await click("检查磁盘空间");
  expect(container.querySelector("[role=alert]")?.textContent).toContain("还差 1.00 GB");
  expect(button("开始录制").disabled).toBe(true);

  controls.enough = true;
  await click("检查磁盘空间");
  expect(button("开始录制").disabled).toBe(false);
  await act(async () => field("显示 X 光轮廓").querySelector("input")!.click());
  expect(button("开始录制").disabled).toBe(true);
  await click("检查磁盘空间");
  await click("开始录制");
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
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="用系统播放器打开 高光合集.mp4"]')!
      .click(),
  );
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
  expect(["录制高光", "全部狙杀", "全部击杀"].map((label) => checkBox(label).checked)).toEqual([
    true,
    false,
    false,
  ]);
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect([rowPick(1).checked, rowPick(2).checked]).toEqual([false, false]);
  expect(container.textContent).toContain("已选 0 个高光");
  await click("全选");
  await click("检查磁盘空间");
  expect(button("开始录制").disabled).toBe(false);
  await toggleCheckBox("录制高光");
  expect(container.textContent).toContain("请至少选择一种录制内容");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(0);
  expect(button("开始录制").disabled).toBe(true);
  expect(button("检查磁盘空间").disabled).toBe(true);
  await toggleCheckBox("录制高光");
  expect([rowPick(1).checked, rowPick(2).checked]).toEqual([false, false]);
});

it("切换录制内容不会重新解析，新增片段自动勾选，勾选和 X 光按片段身份保留", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  const taskStarts = api.start.mock.calls.length;
  await act(async () => rowPick(1).click());
  await act(async () => rowXray(1).click());
  await toggleCheckBox("全部狙杀");
  expect([rowPick(1).checked, rowPick(2).checked, rowPick(3).checked]).toEqual([true, false, true]);
  expect(container.textContent).toContain("已选 2 个片段");
  await select("筛选类型", "sniper");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(container.querySelector("tbody tr")?.textContent).toContain("狙杀");
  await act(async () => rowPick(3).click());
  await act(async () => rowXray(3).click());
  await toggleCheckBox("全部击杀");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  expect([rowPick(4).checked, rowXray(4).checked]).toEqual([false, true]);
  expect(field("筛选类型").textContent).toContain("击杀");
  await select("筛选类型", "kill");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  expect([rowPick(3).checked, rowXray(3).checked]).toEqual([true, false]);
  await select("筛选类型", "");
  expect([rowPick(1).checked, rowXray(1).checked]).toEqual([true, true]);
  await toggleCheckBox("录制高光");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect([rowPick(1).checked, rowXray(1).checked]).toEqual([true, false]);
  expect([rowPick(2).checked, rowXray(2).checked]).toEqual([false, true]);
  expect(api.start.mock.calls).toHaveLength(taskStarts);
  await click("检查磁盘空间");
  await click("开始录制");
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
  await select("筛选类型", "sniper");
  await act(async () => rowPick(3).click());
  expect(rowPick(3).checked).toBe(false);
  await toggleCheckBox("全部狙杀");
  expect(field("筛选类型").querySelector("select")!.value).toBe("");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  await toggleCheckBox("全部狙杀");
  expect(rowPick(3).checked).toBe(true);
});

it("单独开启狙杀或击杀时，只显示对应片段并自动勾选新片段", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggleCheckBox("录制高光");
  await toggleCheckBox("全部狙杀");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(1);
  expect(rowPick(1).getAttribute("aria-label")).toBe("选择狙杀 1");
  expect(rowPick(1).checked).toBe(true);
  await toggleCheckBox("全部击杀");
  await act(async () => rowPick(2).click());
  await act(async () => rowXray(2).click());
  expect([rowPick(2).checked, rowXray(2).checked]).toEqual([false, true]);
  await toggleCheckBox("全部狙杀");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect([1, 2].map((id) => rowPick(id).getAttribute("aria-label"))).toEqual([
    "选择击杀 1",
    "选择击杀 2",
  ]);
  expect([rowPick(1).checked, rowPick(2).checked]).toEqual([true, false]);
  expect(rowXray(2).checked).toBe(true);
  await toggleCheckBox("录制高光");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(4);
  expect([1, 2, 3, 4].map((id) => rowPick(id).checked)).toEqual([false, false, true, false]);
});

it("开关全部狙杀改变同一击杀的分类时，保留手动取消勾选和 X 光", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await toggleCheckBox("全部击杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择击杀 4");
  expect(rowPick(4).checked).toBe(true);
  await act(async () => rowPick(4).click());
  await act(async () => rowXray(4).click());

  await toggleCheckBox("全部狙杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择狙杀 4");
  expect([rowPick(4).checked, rowXray(4).checked]).toEqual([false, true]);
  await click("检查磁盘空间");
  expect(api.start.mock.lastCall?.[0]).toMatchObject({
    operation: "preflight",
    selectedIds: [3],
    xrayByHighlight: { 3: false },
  });

  await toggleCheckBox("全部狙杀");
  expect(rowPick(4).getAttribute("aria-label")).toBe("选择击杀 4");
  expect([rowPick(4).checked, rowXray(4).checked]).toEqual([false, true]);
});

it("高光吸收相邻击杀延长录制窗口时，保留同一高光的勾选和 X 光", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await act(async () => rowPick(1).click());
  await act(async () => rowXray(1).click());
  await toggleCheckBox("全部击杀");
  expect(rowPick(1).closest("tr")?.textContent).toContain("11.8 秒");
  expect([rowPick(1).checked, rowXray(1).checked]).toEqual([true, true]);
  await toggleCheckBox("全部击杀");
  expect(rowPick(1).closest("tr")?.textContent).toContain("11.5 秒");
  expect([rowPick(1).checked, rowXray(1).checked]).toEqual([true, true]);
});

it("逐段 X 光保留手动修改，未修改的段跟随总开关，并随录制选项提交", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  expect(container.querySelector(".cs2-setup")?.textContent).toContain(
    "请先打开并登录 Steam，并退出正在运行的 CS2。",
  );
  await demoAndDirectories();
  expect(
    [...container.querySelectorAll(".cs2-highlights tbody .cs2-duration")].map(
      (cell) => cell.textContent,
    ),
  ).toEqual(["11.5 秒", "4.8 秒"]);
  await click("全选");
  const globalXray = field("显示 X 光轮廓").querySelector("input")!;
  const hideUi = field("去掉所有界面（只保留准星）").querySelector("input")!;
  expect([globalXray.checked, rowXray(1).checked, rowXray(2).checked, hideUi.checked]).toEqual([
    false,
    false,
    false,
    false,
  ]);
  await act(async () => globalXray.click());
  expect([rowXray(1).checked, rowXray(2).checked]).toEqual([true, true]);
  await act(async () => rowXray(1).click());
  await act(async () => globalXray.click());
  expect([rowXray(1).checked, rowXray(2).checked]).toEqual([false, false]);
  await act(async () => globalXray.click());
  expect([rowXray(1).checked, rowXray(2).checked]).toEqual([false, true]);
  await act(async () => hideUi.click());
  await act(async () => field("录制受害者视角与合集").querySelector("input")!.click());

  await click("检查磁盘空间");
  await click("开始录制");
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

it("只提交选中的高光设置，重新生成高光时恢复跟随总开关", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await act(async () => rowXray(1).click());
  expect(rowXray(1).checked).toBe(true);

  await select("筛选类型", "clutch");
  await click("全选当前列表");
  await click("检查磁盘空间");
  const input = api.start.mock.lastCall?.[0];
  expect(input).toMatchObject({ operation: "preflight", selectedIds: [2], xray: false });
  expect(input).toHaveProperty("xrayByHighlight", { 2: false });
  await select("筛选类型", "");
  expect(rowXray(1).checked).toBe(true);
  await select("玩家", players[1]!.steamid64);
  expect([rowXray(1).checked, rowXray(2).checked]).toEqual([false, false]);
});

it("将第二位同名玩家和 4:3 拉伸选项送到预检及录制任务", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await select("玩家", players[1]!.steamid64);
  await click("全选");
  await select("画面比例", "4:3-stretched");
  await act(async () => field("录制受害者视角与合集").querySelector("input")!.click());
  await click("检查磁盘空间");
  await click("开始录制");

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
  container.querySelector<HTMLDetailsElement>(".cs2-advanced")!.open = true;

  const label = "我的准星分享码";
  const input = field(label).querySelector("input")!;
  expect(input.type).toBe("password");
  await editInput(label, "无效输入");
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(container.textContent).toContain("分享码格式不正确");
  expect(button("保存分享码").disabled).toBe(true);
  expect(api.saveCrosshairCode).not.toHaveBeenCalled();

  // 格式正确但不含真实准星数据的夹具。
  const syntheticShape = `CS${"A".repeat(44)}`;
  await editInput(label, syntheticShape);
  await click("保存分享码");
  expect(api.saveCrosshairCode.mock.lastCall?.[0] === syntheticShape).toBe(true);
  expect(input.value).toBe("");
  expect(container.textContent).toContain("已保存我的准星");
  expect(container.textContent?.includes(syntheticShape)).toBe(false);

  await click("检查磁盘空间");
  expect(api.start.mock.lastCall?.[0]).not.toHaveProperty("myCrosshairCode");
  await click("开始录制");
  const request = api.start.mock.lastCall?.[0];
  expect(
    typeof request === "object" &&
      request !== null &&
      !Array.isArray(request) &&
      request.myCrosshairCode === syntheticShape,
  ).toBe(true);

  await click("清除分享码");
  expect(api.saveCrosshairCode).toHaveBeenLastCalledWith(null);
  expect(container.textContent).toContain("未设置备用准星");
  await click("检查磁盘空间");
  await click("开始录制");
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
  await click("全选");
  await click("检查磁盘空间");
  expect(button("开始录制").disabled).toBe(false);
  expect(field("用于命名的时间").textContent).toContain("比赛时间，可修改");

  controls.metadata = { platform: "完美", matchTime: "2026-12-02_1030", timeSource: "file" };
  await act(async () => drop({ handle: "synthetic-drop", name: "合成回放.dem" }));
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "demo_metadata" },
    ["synthetic-drop"],
    undefined,
  );
  expect(container.textContent).toContain("合成回放.dem");
  expect(field("平台").querySelector("select")!.value).toBe("完美");
  expect(field("用于命名的时间").querySelector("input")!.value).toBe("2026-12-02T10:30");
  expect(field("用于命名的时间").textContent).toContain("文件时间，可修改");
  expect(container.querySelector("tbody")).toBeNull();
  expect(button("解析 Demo").disabled).toBe(false);
  expect(button("开始录制").disabled).toBe(true);
});

it("拖入仅有一份 Demo 的 ZIP 后直接解压并沿用现有解析流程", async () => {
  const { api, controls, drop } = fixture();
  controls.metadata = { platform: "5E", matchTime: "2026-12-09_1300", timeSource: "archive" };
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await act(async () => drop({ handle: "zip-source", name: "fixture.ZIP" }));

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(api.start.mock.calls.slice(-2)).toEqual([
    [{ operation: "archive_list" }, ["zip-source"], undefined],
    [{ operation: "archive_extract", entryId: 0 }, ["zip-source"]],
  ]);
  expect(container.querySelector(".cs2-demo-row")?.textContent).toContain(
    "fixture.ZIP › fixture.DEM",
  );
  expect(field("用于命名的时间").textContent).toContain("压缩包时间，可修改");
  expect(field("用于命名的时间").querySelector("input")!.value).toBe("2026-12-09T13:00");
  expect(field("平台").querySelector("select")!.value).toBe("5E");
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

  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain("第一份.dem");
  expect(dialog.textContent).toContain("2.0 KiB");
  expect(dialog.textContent).toContain("第二层/更深层/第二份.DEM");
  expect(dialog.textContent).toContain("2.0 MiB");
  expect(button("解压所选 Demo", dialog).disabled).toBe(true);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "archive_list" },
    ["zip-source"],
    undefined,
  );
  await act(async () =>
    dialog.querySelectorAll<HTMLInputElement>('input[type="radio"]')[1]!.click(),
  );
  await click("解压所选 Demo", dialog);

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(api.start).toHaveBeenLastCalledWith({ operation: "archive_extract", entryId: 6 }, [
    "zip-source",
  ]);
  expect(container.querySelector(".cs2-demo-row")?.textContent).toContain(
    "fixture.ZIP › fixture.DEM",
  );
});

it("取消多条目选择时保留当前 Demo、高光和预检结果", async () => {
  const { api, controls, drop } = fixture();
  controls.archiveEntries.push({ id: 1, name: "其他.dem", sizeBytes: 542 });
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await click("检查磁盘空间");
  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  const dialog = document.querySelector('[role="dialog"]')!;
  await click("取消", dialog);

  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(container.querySelector(".cs2-demo-row")?.textContent).toContain("fixture.dem");
  expect(container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(button("开始录制").disabled).toBe(false);
  expect(api.start).toHaveBeenLastCalledWith(
    { operation: "archive_list" },
    ["zip-source"],
    undefined,
  );
});

it("显示解压百分比，拒绝并发拖入并在取消后保留原 Demo", async () => {
  vi.useFakeTimers();
  const { api, controls, drop } = fixture();
  controls.extracting = true;
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click("选择 Demo");
  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  expect(container.querySelector(".cs2-progress")?.textContent).toContain("正在解压…");
  expect(container.querySelector(".cs2-progress")?.textContent).toContain("54%");
  expect(
    container.querySelector<HTMLProgressElement>('progress[aria-label="解压进度"]')?.value,
  ).toBe(54);

  await act(async () => drop({ handle: "new-drop", name: "另一个合成回放.dem" }));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("正在解压，请稍候或先取消");
  await click("取消解压");
  expect(api.cancel).toHaveBeenCalledWith("extract-task");
  await act(async () => vi.advanceTimersByTimeAsync(650));

  expect(container.querySelector(".cs2-demo-row")?.textContent).toContain("fixture.dem");
  expect(container.textContent).not.toContain("另一个合成回放.dem");
  expect(button("解析 Demo").disabled).toBe(false);
  expect(api.start).not.toHaveBeenCalledWith(
    { operation: "demo_metadata" },
    ["new-drop"],
    undefined,
  );
});

it("关闭已导入的 Demo 会交还宿主授权并清除当前 Demo 信息", async () => {
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await act(async () => drop({ handle: "zip-source", name: "fixture.zip" }));
  await click("解析 Demo");
  await click("关闭 Demo");

  expect(api.closeDemo).toHaveBeenCalledWith("imported-demo");
  expect(container.querySelector(".cs2-demo-row")?.textContent).toContain("拖入 .dem");
  expect(container.querySelector(".cs2-demo-row")?.textContent).not.toContain("fixture.DEM");
  expect(container.textContent).not.toContain("合成玩家");
  expect(button("解析 Demo").disabled).toBe(true);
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
  const demoRow = container.querySelector(".cs2-demo-row");
  expect(demoRow?.textContent).toContain("启动时拖入.dem");
  expect(demoRow?.textContent).toContain("等待当前步骤完成后读取");
  expect(api.start).toHaveBeenCalledTimes(1);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(650);
  });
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
  expect(demoRow?.textContent).toContain("启动时拖入.dem");
  expect(demoRow?.textContent).not.toContain("等待当前步骤完成后读取");
  expect(button("解析 Demo").disabled).toBe(false);
});

it("解析期间立即更新排队的文件名，完成后读取最后拖入的 Demo", async () => {
  vi.useFakeTimers();
  const { api, drop } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await click("选择 Demo");
  api.progress.mockResolvedValueOnce({ status: "running" });
  await click("解析 Demo");
  expect(api.start).toHaveBeenLastCalledWith({ operation: "inspect" }, ["fixture-demo"], undefined);

  await act(async () => drop({ handle: "first-drop", name: "第一份合成回放.dem" }));
  const demoRow = container.querySelector(".cs2-demo-row");
  expect(demoRow?.textContent).toContain("第一份合成回放.dem");
  expect(demoRow?.textContent).toContain("等待当前步骤完成后读取");
  await act(async () => drop({ handle: "last-drop", name: "最后一份合成回放.dem" }));
  expect(demoRow?.textContent).toContain("最后一份合成回放.dem");
  expect(demoRow?.textContent).not.toContain("第一份合成回放.dem");
  expect(button("解析 Demo").disabled).toBe(true);
  expect(api.start).toHaveBeenLastCalledWith({ operation: "inspect" }, ["fixture-demo"], undefined);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(650);
  });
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
  expect(demoRow?.textContent).toContain("最后一份合成回放.dem");
  expect(demoRow?.textContent).not.toContain("等待当前步骤完成后读取");
  expect(container.textContent).not.toContain("合成玩家");
  expect(button("解析 Demo").disabled).toBe(false);
});

it("编辑平台或时间都会清除之前的空间预检，提交时使用编辑后的命名字段", async () => {
  const { api } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await click("检查磁盘空间");
  expect(button("开始录制").disabled).toBe(false);

  await select("平台", "FACEIT");
  expect(button("开始录制").disabled).toBe(true);
  await click("检查磁盘空间");
  expect(button("开始录制").disabled).toBe(false);
  await editTime("");
  expect(button("检查磁盘空间").disabled).toBe(true);
  await editTime("2026-12-03T09:25");
  expect(field("用于命名的时间").textContent).toContain("手动填写");
  expect(button("开始录制").disabled).toBe(true);
  await click("检查磁盘空间");
  await click("开始录制");
  expect(api.start).toHaveBeenLastCalledWith(
    expect.objectContaining({
      operation: "record",
      platform: "FACEIT",
      matchTime: "2026-12-03_0925",
    }),
    ["fixture-demo", "fixture-output", "fixture-work"],
    ["fixture-cs2", "fixture-hlae", "fixture-ffmpeg"],
  );
});

it("录制中锁定解析，取消后展示正当发布的单段和未完成明细", async () => {
  vi.useFakeTimers();
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await click("检查磁盘空间");
  controls.recording = true;
  await click("开始录制");
  expect(button("解析 Demo").disabled).toBe(true);
  expect(container.textContent).toContain("第 2 / 3 段");
  await click("取消录制");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(660);
  });
  expect(api.cancel).toHaveBeenCalledWith("record-task");
  expect(container.textContent).toContain("已取消录制");
  expect(container.textContent).toContain("001.mp4");
  expect(container.textContent).toContain("未完成的片段");
  expect(button("解析 Demo").disabled).toBe(false);
});

it("录制中和结束后都展示警告原因，只使用宿主提供的结构化字段", async () => {
  vi.useFakeTimers();
  const { api, controls } = fixture();
  await act(async () => root.render(<Cs2Workbench api={api} />));
  await demoAndDirectories();
  await click("全选");
  await click("检查磁盘空间");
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
  await click("开始录制");
  const visibleWarnings = () => container.querySelector('[aria-labelledby="recording-warnings"]');
  expect(visibleWarnings()?.textContent).toContain(
    "片段 2 · 主视角 · 会话第 1 段 · 开录窗口已过，第一人称视角未就绪",
  );
  expect(visibleWarnings()?.textContent).not.toContain(warning.message);
  await click("取消录制");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(660);
  });
  expect(container.textContent).toContain("已取消录制");
  expect(visibleWarnings()?.textContent).toContain("第一人称视角未就绪");

  controls.warnings = [];
  await click("检查磁盘空间");
  await click("开始录制");
  expect(visibleWarnings()).toBeNull();
});

it("HLAE 版本过低时提示升级，保持空间预检关闭", async () => {
  const { api, selected, responses } = fixture();
  delete selected.hlae;
  api.probe.mockImplementation(async () => ({
    available: true,
    cs2: { selected: { ...selected }, candidates: { hlae: path("hlae") } },
  }));
  await act(async () => root.render(<Cs2Workbench api={api} />));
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
  await demoAndDirectories();
  await click("全选");
  expect(button("检查磁盘空间").disabled).toBe(true);
  expect(button("开始录制").disabled).toBe(true);
});
