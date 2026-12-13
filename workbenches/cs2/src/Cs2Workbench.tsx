import { useEffect, useRef, useState } from "react";
import { Button, Dialog } from "@workbench/ui";
import {
  WorkbenchError,
  type Cs2DemoHandle,
  type EngineWarning,
  type JsonValue,
} from "@workbench/sdk";
import {
  cs2Api,
  defaultRecordingContent,
  defaults,
  displayError,
  payload,
  recordingRows,
  recordingSettings,
  requireArchiveEntries,
  requirePayload,
  tools,
  validMatchTime,
  type BatchResult,
  type Candidates,
  type Cs2Api,
  type DemoArchiveEntry,
  type DemoNaming,
  type Highlight,
  type Inspection,
  type PathRole,
  type PathSource,
  type Player,
  type RecordingBookmark,
  type RecordingContent,
  type SelectedPath,
  type SelectedPaths,
  type Settings,
  type SpaceCheck,
  type TaskState,
  type Tool,
} from "./api";
import { DemoArchiveDialog } from "./DemoArchiveDialog";
import { Cs2Settings, type Cs2SettingsGuard } from "./Cs2Settings";
import { ArchiveExtractionProgress, ImportStep } from "./ImportStep";
import { DiskSpaceDetails, RecordingOptions, type RecordingBlocker } from "./RecordingOptions";
import { RecordingOutputs } from "./RecordingOutputs";
import { RecordingProgress } from "./RecordingProgress";
import { SelectStep } from "./SelectStep";
import { WizardIcon } from "./WizardIcon";
import { WizardStepper, type WizardStep } from "./WizardStepper";
import { conciseDuration, hideShareCodes } from "./cs2-display";

const stepKinds = ["import", "select", "record", "result"] as const;
const typeNames: Record<string, string> = {
  multikill: "多杀",
  clutch: "残局",
  quick_kills: "快速击杀",
  special: "特殊击杀",
  knife: "刀杀",
  zeus: "电击击杀",
  noscope: "盲狙",
  onetap: "一发爆头",
  wallbang: "穿墙击杀",
  airborne: "空中击杀",
  blind: "致盲击杀",
  through_smoke: "穿烟击杀",
  ace: "团灭",
  sniper: "狙杀",
  kill: "击杀",
};

const typeName = (value: string) => typeNames[value] ?? value;
const isTool = (role: PathRole): role is Tool => tools.some((tool) => tool === role);

function isAdditionalClip(row: Highlight) {
  return row.types.includes("sniper") || row.types.includes("kill");
}

function rowKey(row: Highlight) {
  // 类型、编号和录制窗口可以随录制内容变化，附加片段用回合内的击杀事件识别。
  if (row.kill_indices?.length && row.kill_ticks?.length) {
    return JSON.stringify([row.round, row.kill_indices, row.kill_ticks]);
  }
  const [start, end] = row.highlight_ticks ?? [row.start_tick, row.end_tick];
  return JSON.stringify([row.round, start, end]);
}

type ToolCheck = { ok: boolean; label: string };
type Action =
  | "setup"
  | "metadata"
  | "archive-list"
  | "archive-extract"
  | "close-demo"
  | "inspect"
  | "highlights"
  | "preflight"
  | "record"
  | "open";

const actionLabel: Record<Action, string> = {
  setup: "检查录制环境",
  metadata: "读取 Demo 信息",
  "archive-list": "读取压缩包目录",
  "archive-extract": "正在解压…",
  "close-demo": "关闭 Demo",
  inspect: "解析 Demo",
  highlights: "筛出玩家高光",
  preflight: "检查磁盘空间",
  record: "录制高光",
  open: "打开成品",
};

const stageLabel: Record<string, string> = {
  parse: "解析 Demo",
  prepare: "准备录制",
  record: "录制片段",
  "batch-record": "录制与编码",
  "batch-compose": "拼接合集",
  compose: "编码与校验",
};

const warningLabel: Record<EngineWarning["reason"], string> = {
  seek_timeout: "等待跳转落点超时",
  seek_past_start: "跳转落点已越过片段起点",
  armed_observer: "开录窗口已过，第一人称视角未就绪",
  armed_crosshair: "开录窗口已过，准星未就绪",
  armed_observer_and_crosshair: "开录窗口已过，第一人称视角和准星均未就绪",
  armed_past_start: "第一人称视角和准星已就绪，但错过开录窗口",
  view_lost: "录制中丢失目标视角",
  rewind_round_end: "开录起点已过去，回跳会跨过已播放的回合结束",
  encode_failed: "录制帧编码或校验失败",
  session_failed: "整批录制会话未能处理该片段",
};

function pause(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(stop, 650);
    signal.addEventListener("abort", stop, { once: true });
  });
}

function validSeconds(seconds: string) {
  return seconds.trim() !== "" && Number.isFinite(Number(seconds)) && Number(seconds) >= 0;
}

function demoAction(demo: Cs2DemoHandle) {
  return /(?:\.zip|\.dem\.gz|\.dem\.bz2)$/iu.test(demo.name) ? "archive-list" : "metadata";
}

interface Plan {
  paths: string[];
  execPaths: string[];
  input: Record<string, JsonValue>;
}

export function Cs2Workbench({ api = cs2Api }: { api?: Cs2Api }) {
  const [paths, setPaths] = useState<SelectedPaths>({});
  const [pendingDemoName, setPendingDemoName] = useState<string | null>(null);
  const [archiveChoice, setArchiveChoice] = useState<{
    source: Cs2DemoHandle;
    entries: DemoArchiveEntry[];
  } | null>(null);
  const [demoNaming, setDemoNaming] = useState<(DemoNaming & { handle: string }) | null>(null);
  const [demoSizeBytes, setDemoSizeBytes] = useState<number | null>(null);
  const [candidates, setCandidates] = useState<Candidates>({});
  const [verified, setVerified] = useState<Partial<Record<Tool, ToolCheck>>>({});
  const [available, setAvailable] = useState(false);
  const [step, setStep] = useState<WizardStep>(0);
  const [reached, setReached] = useState<WizardStep>(0);
  const [settingsPage, setSettingsPage] = useState<
    "root" | Exclude<RecordingBlocker["destination"], "select"> | null
  >(null);
  const [settings, setSettings] = useState<Settings>(defaults);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [savedVictimAfter, setSavedVictimAfter] = useState(defaults.victimAfter);
  const [myCrosshairCode, setMyCrosshairCode] = useState<string | null>(null);
  const [players, setPlayers] = useState<Player[] | null>(null);
  const [playerId, setPlayerId] = useState("");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [content, setContent] = useState(defaultRecordingContent);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [xrayOverrides, setXrayOverrides] = useState<Map<number, boolean>>(() => new Map());
  const [space, setSpace] = useState<SpaceCheck | null>(null);
  const [action, setAction] = useState<Action | null>("setup");
  const [progress, setProgress] = useState<TaskState["progress"]>();
  const [warnings, setWarnings] = useState<EngineWarning[]>([]);
  const [recordId, setRecordId] = useState<string | null>(null);
  const [recordStartedAt, setRecordStartedAt] = useState<number | null>(null);
  const [extractId, setExtractId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [output, setOutput] = useState<{
    recording: RecordingBookmark;
    status: TaskState["status"];
    result: BatchResult | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lifecycle = useRef<AbortController | null>(null);
  const working = useRef(false);
  const extracting = useRef(false);
  const pendingDemo = useRef<Cs2DemoHandle | null>(null);
  const settingsGuard = useRef<Cs2SettingsGuard>(null);

  function reachStep(next: WizardStep) {
    setStep(next);
    setReached((current) => (next > current ? next : current));
  }

  function loadPendingDemo() {
    if (working.current || !pendingDemo.current) return;
    // 文件授权早于拖放事件，保留新句柄，等用户处理设置草稿后再打开。
    if (settingsGuard.current?.tryLeave() === false) return;
    const demo = pendingDemo.current;
    pendingDemo.current = null;
    setPendingDemoName(null);
    launch(demoAction(demo), (signal) => openDemo(demo, signal));
  }

  function launch(next: Action, run: (signal: AbortSignal) => Promise<void>) {
    const signal = lifecycle.current?.signal;
    if (!signal || signal.aborted || working.current) return;
    working.current = true;
    setAction(next);
    setError(null);
    setProgress(undefined);
    void run(signal)
      .catch((caught: unknown) => {
        if (!signal.aborted) setError(displayError(caught));
      })
      .finally(() => {
        if (signal.aborted) return;
        working.current = false;
        setAction(null);
        setProgress(undefined);
        setRecordId(null);
        setRecordStartedAt(null);
        setExtractId(null);
        setCancelling(false);
        loadPendingDemo();
      });
  }

  async function track(id: string, signal: AbortSignal, recording = false): Promise<TaskState> {
    for (;;) {
      signal.throwIfAborted();
      const state = await api.progress(id);
      signal.throwIfAborted();
      setProgress(state.progress);
      if (recording) setWarnings(state.warnings ?? []);
      if (state.status !== "running") return state;
      await pause(signal);
    }
  }

  async function start(input: JsonValue, read: string[], signal: AbortSignal, exec?: string[]) {
    signal.throwIfAborted();
    const { taskId } = await api.start(input, read, exec);
    return track(taskId, signal);
  }

  function setCurrentDemo(
    demo: Cs2DemoHandle | null,
    metadata?: DemoNaming,
    options?: { sizeBytes?: number | null; preserveResult?: boolean },
  ) {
    setPaths((previous) => {
      const next = { ...previous };
      if (demo) next.demo = { handle: demo.handle, name: demo.name };
      else delete next.demo;
      return next;
    });
    setDemoNaming(
      demo
        ? {
            ...(metadata ?? { platform: "其他", matchTime: "", timeSource: null }),
            handle: demo.handle,
          }
        : null,
    );
    setPlayers(null);
    setDemoSizeBytes(options?.sizeBytes ?? null);
    setPlayerId("");
    setInspection(null);
    setSelected(new Set());
    setXrayOverrides(new Map());
    setFilter("");
    setSpace(null);
    if (!options?.preserveResult) {
      setStep(0);
      setReached(0);
      setOutput(null);
      setWarnings([]);
      setSettingsPage(null);
    }
  }

  async function chooseDemo(demo: Cs2DemoHandle, signal: AbortSignal, preserveResult = false) {
    const { handle } = demo;
    setAction("metadata");
    setCurrentDemo(demo, undefined, { preserveResult });
    try {
      const state = await start({ operation: "demo_metadata" }, [handle], signal);
      const naming = requirePayload<DemoNaming>(state, "metadata");
      setDemoNaming({ ...naming, handle });
    } catch (caught) {
      signal.throwIfAborted();
      setError(`无法自动读取 Demo 信息，可以手动填写。${displayError(caught)}`);
    }
  }

  async function extractDemo(archive: Cs2DemoHandle, entry: DemoArchiveEntry, signal: AbortSignal) {
    signal.throwIfAborted();
    extracting.current = true;
    setAction("archive-extract");
    setProgress(undefined);
    let taskId: string | undefined;
    try {
      ({ taskId } = await api.start({ operation: "archive_extract", entryId: entry.id }, [
        archive.handle,
      ]));
      signal.throwIfAborted();
      setExtractId(taskId);
      const state = await track(taskId, signal);
      if (state.status === "cancelled") {
        setError(null);
        return;
      }
      const { demo, metadata } = requirePayload<{ demo: Cs2DemoHandle; metadata: DemoNaming }>(
        state,
        "archiveExtract",
      );
      if (!demo?.handle || !demo.name || !metadata) {
        throw new Error("未能接收解压后的 Demo。");
      }
      setCurrentDemo(demo, metadata, { sizeBytes: entry.sizeBytes });
    } finally {
      extracting.current = false;
      if (signal.aborted && taskId) void api.cancel(taskId).catch(() => undefined);
    }
  }

  async function openDemo(demo: Cs2DemoHandle, signal: AbortSignal) {
    setArchiveChoice(null);
    if (demoAction(demo) === "metadata") {
      await chooseDemo(demo, signal);
      return;
    }
    setAction("archive-list");
    const state = await start({ operation: "archive_list" }, [demo.handle], signal);
    if (pendingDemo.current) return;
    const entries = requireArchiveEntries(state);
    if (entries.length === 1) await extractDemo(demo, entries[0]!, signal);
    else setArchiveChoice({ source: demo, entries });
  }

  async function validateTool(tool: Tool, path: SelectedPath, signal: AbortSignal) {
    try {
      const state = await start({ operation: "validate_tool", tool }, [path.handle], signal);
      const { version } = requirePayload<{ version?: string }>(state, "tool");
      const label = version ? `已验证 · ${version}` : "已验证";
      setVerified((previous) => ({ ...previous, [tool]: { ok: true, label } }));
      return true;
    } catch (caught) {
      signal.throwIfAborted();
      const label = displayError(caught);
      setVerified((previous) => ({ ...previous, [tool]: { ok: false, label } }));
      return false;
    }
  }

  async function finishRecording(bookmark: RecordingBookmark, signal: AbortSignal) {
    setRecordId(bookmark.taskId);
    const state = await track(bookmark.taskId, signal, true);
    setRecordId(null);
    setCancelling(false);
    const result = payload<BatchResult>(state, "batch") ?? null;
    setOutput({ recording: bookmark, status: state.status, result });
    reachStep(3);
    if (state.error && state.status !== "cancelled") {
      setError(displayError(new WorkbenchError(state.error.code, state.error.message)));
    }
  }

  async function initialize(signal: AbortSignal) {
    setPendingDemoName(null);
    const [probe, preferences, saved, crosshair] = await Promise.allSettled([
      api.probe(),
      api.loadSettings(),
      api.loadBookmark(),
      api.loadCrosshairCode(),
    ]);
    signal.throwIfAborted();
    if (preferences.status === "fulfilled") {
      setSettings(preferences.value);
      setSavedVictimAfter(preferences.value.victimAfter);
      setSettingsLoaded(true);
    } else {
      setError(displayError(preferences.reason));
    }
    if (crosshair.status === "fulfilled") {
      setMyCrosshairCode(crosshair.value);
    } else {
      setError("未能读取我的准星设置。");
    }
    if (probe.status === "rejected") throw probe.reason;
    const detected = probe.value.cs2?.candidates ?? {};
    const savedPaths = probe.value.cs2?.selected ?? {};
    setCandidates(detected);
    setPaths(savedPaths);
    setAvailable(probe.value.available);
    if (!probe.value.available) throw new Error(probe.value.error ?? "CS2 引擎暂不可用。");

    let restored = false;
    if (saved.status === "fulfilled" && saved.value) {
      setAction("record");
      try {
        await finishRecording(saved.value, signal);
        restored = true;
      } catch (caught) {
        if (!(caught instanceof WorkbenchError && caught.code === "NOT_FOUND")) throw caught;
        void api.saveBookmark(null).catch(() => undefined);
      }
      signal.throwIfAborted();
      setRecordId(null);
      setAction("setup");
    } else if (saved.status === "rejected") {
      setError(displayError(saved.reason));
    }
    for (const tool of tools) {
      const path = savedPaths[tool];
      if (path) await validateTool(tool, path, signal);
    }
    if (savedPaths.demo && !pendingDemo.current)
      await chooseDemo(savedPaths.demo, signal, restored);
  }

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = controller;
    launch("setup", initialize);
    const unsubscribe = api.onDemoDrop((demo) => {
      if (extracting.current) {
        setError("正在解压，请稍候或先取消");
        return;
      }
      pendingDemo.current = demo;
      setPendingDemoName(demo.name);
      loadPendingDemo();
    });
    return () => {
      unsubscribe();
      controller.abort();
      lifecycle.current = null;
      working.current = false;
      pendingDemo.current = null;
    };
  }, [api]);

  useEffect(() => {
    if (!settingsLoaded || !validSeconds(settings.victimAfter)) return;
    const signal = lifecycle.current?.signal;
    let current = true;
    const timer = setTimeout(() => {
      void api
        .saveSettings(settings)
        .then(() => {
          if (current && !signal?.aborted) setSavedVictimAfter(settings.victimAfter);
        })
        .catch((caught: unknown) => {
          if (!signal?.aborted) setError(displayError(caught));
        });
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, settings, settingsLoaded]);

  function pick(role: PathRole, source?: PathSource) {
    launch("setup", async (signal) => {
      const path = await api.pick(role, source);
      signal.throwIfAborted();
      if (!path) return;
      if (role === "demo") {
        await openDemo(path, signal);
        return;
      }
      if (role === "output") {
        // 宿主会在成品目录变化时撤销由它推导的旧工作目录。
        setPaths((previous) => {
          const next = { ...previous, output: path };
          delete next.work;
          return next;
        });
        const { cs2 } = await api.probe();
        signal.throwIfAborted();
        if (cs2) setPaths(cs2.selected);
        return;
      }
      setPaths((previous) => ({ ...previous, [role]: path }));
      if (isTool(role)) {
        setVerified((previous) => ({ ...previous, [role]: { ok: false, label: "正在验证" } }));
        await validateTool(role, path, signal);
      }
    });
  }

  function closeDemo() {
    const demo = paths.demo;
    if (!demo) return;
    launch("close-demo", async (signal) => {
      await api.closeDemo(demo.handle);
      signal.throwIfAborted();
      setCurrentDemo(null);
    });
  }

  function detect() {
    launch("setup", async (signal) => {
      const probe = await api.probe();
      signal.throwIfAborted();
      setCandidates(probe.cs2?.candidates ?? {});
      setAvailable(probe.available);
      if (!probe.available) throw new Error(probe.error ?? "CS2 引擎暂不可用。");
      if (probe.cs2) {
        setPaths(probe.cs2.selected);
        for (const tool of tools) {
          const path = probe.cs2.selected[tool];
          if (path) await validateTool(tool, path, signal);
        }
      }
    });
  }

  function inspect(target?: string) {
    const demo = paths.demo;
    if (!demo) return;
    launch(target ? "highlights" : "inspect", async (signal) => {
      if (!target) setPlayers(null);
      setPlayerId(target ?? "");
      setInspection(null);
      setFilter("");
      setSelected(new Set());
      setXrayOverrides(new Map());
      const input: Record<string, JsonValue> = { operation: "inspect" };
      if (target) {
        input.playerId = target;
        input.includeRecordingChoices = true;
      }
      const state = await start(input, [demo.handle], signal);
      const parsed = requirePayload<Inspection>(state, "inspect");
      setPlayers(parsed.players);
      if (target) {
        setInspection(parsed);
        const addedRows = recordingRows(parsed, content).filter(isAdditionalClip);
        setSelected(new Set(addedRows.map((row) => row.id)));
      } else {
        reachStep(1);
      }
    });
  }

  function updateRecordingContent(next: RecordingContent) {
    const previousRows = new Map(highlights.map((row) => [rowKey(row), row]));
    const nextRows = recordingRows(inspection, next);
    const nextSelected = new Set<number>();
    const nextXray = new Map<number, boolean>();
    for (const row of nextRows) {
      const previous = previousRows.get(rowKey(row));
      if (previous ? selected.has(previous.id) : isAdditionalClip(row)) nextSelected.add(row.id);
      const xray = previous && xrayOverrides.get(previous.id);
      if (xray !== undefined) nextXray.set(row.id, xray);
    }
    setContent(next);
    setSelected(nextSelected);
    setXrayOverrides(nextXray);
    setSpace(null);
    if (!nextRows.some((row) => row.types.includes(filter))) setFilter("");
  }

  const busy = action !== null || archiveChoice !== null;
  const demoName = pendingDemoName ?? paths.demo?.name;
  const toolCount = tools.filter((tool) => paths[tool] && verified[tool]?.ok).length;
  const highlights = recordingRows(inspection, content);
  const hasContent = content.highlights || content.snipers || content.kills;
  const highlightsOnly = content.highlights && !content.snipers && !content.kills;
  const types = [...new Set(highlights.flatMap((highlight) => highlight.types))];
  const visible = highlights.filter((highlight) => !filter || highlight.types.includes(filter));
  const highlightXray = (id: number) => xrayOverrides.get(id) ?? settings.xray;
  const naming = demoNaming?.handle === paths.demo?.handle ? demoNaming : null;

  let blocked: RecordingBlocker | null = null;
  if (!hasContent) {
    blocked = { message: "请至少选择一种录制内容", destination: "select" };
  } else if (!available) {
    blocked = { message: "请先确认引擎可用。", destination: "environment" };
  } else if (toolCount !== tools.length) {
    blocked = { message: "请先确认 CS2、HLAE 和 FFmpeg 路径。", destination: "environment" };
  } else if (!selected.size) {
    blocked = {
      message: highlightsOnly ? "请选择至少一个高光。" : "请选择至少一个片段。",
      destination: "select",
    };
  } else if (!paths.output || !paths.work) {
    blocked = { message: "请确认成品目录和工作目录。", destination: "output" };
  } else if (!naming || !validMatchTime(naming.matchTime)) {
    blocked = { message: "请填写有效的比赛时间。", destination: "output" };
  } else if (settings.victimCompilation && !validSeconds(settings.victimAfter)) {
    blocked = { message: "受害者死亡后的时长须为非负秒数。", destination: "advanced" };
  }

  let plan: Plan | null = null;
  if (!blocked && paths.demo && paths.output && paths.work && playerId && naming) {
    const read = [paths.demo.handle, paths.output.handle, paths.work.handle];
    const execute = tools.flatMap((tool) => paths[tool]?.handle ?? []);
    const configuration = recordingSettings({
      ...settings,
      victimAfter: validSeconds(settings.victimAfter) ? settings.victimAfter : defaults.victimAfter,
    });
    const selectedIds = [...selected].sort((a, b) => a - b);
    const input = {
      playerId,
      selectedIds,
      xrayByHighlight: Object.fromEntries(selectedIds.map((id) => [String(id), highlightXray(id)])),
      platform: naming.platform,
      matchTime: naming.matchTime,
      ...configuration,
      ...(!highlightsOnly && { recordingContent: { ...content } }),
    };
    plan = { paths: read, execPaths: execute, input };
  }

  function record() {
    if (!plan) return;
    const request = plan;
    launch("preflight", async (signal) => {
      setSpace(null);
      const state = await start(
        { operation: "preflight", ...request.input },
        request.paths,
        signal,
        request.execPaths,
      );
      const spaceCheck = requirePayload<SpaceCheck>(state, "preflight");
      if (!spaceCheck.sufficient) {
        setSpace(spaceCheck);
        return;
      }
      signal.throwIfAborted();
      setAction("record");
      setProgress(undefined);
      setRecordStartedAt(Date.now());
      setOutput(null);
      setWarnings([]);
      const { taskId } = await api.start(
        { operation: "record", ...request.input, ...(myCrosshairCode && { myCrosshairCode }) },
        request.paths,
        request.execPaths,
      );
      const bookmark = { taskId, victimCompilation: settings.victimCompilation };
      setRecordId(taskId);
      // 只持久化任务标识，下一次挂载仍通过宿主查询任务。
      void api.saveBookmark(bookmark).catch((caught: unknown) => {
        if (!signal.aborted) setError(displayError(caught));
      });
      signal.throwIfAborted();
      await finishRecording(bookmark, signal);
    });
  }

  async function updateCrosshairCode(code: string | null) {
    const signal = lifecycle.current?.signal;
    await api.saveCrosshairCode(code);
    if (!signal?.aborted) setMyCrosshairCode(code);
  }

  function cancel() {
    const taskId = extractId ?? recordId;
    if (!taskId || cancelling) return;
    setCancelling(true);
    void api.cancel(taskId).catch((caught: unknown) => {
      if (lifecycle.current?.signal.aborted !== false) return;
      setCancelling(false);
      setError(displayError(caught));
    });
  }

  function toggle(id: number, checked: boolean) {
    setSelected((previous) => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  const recording = action === "record";
  const showingExtraction = action === "archive-extract";
  const displayStep = recording ? 2 : showingExtraction || action === "archive-list" ? 0 : step;
  const current = progress?.message ?? progress?.current;
  const stage = progress?.stage && stageLabel[progress.stage];
  const selectedDuration = highlights.reduce(
    (seconds, row) => (selected.has(row.id) ? seconds + row.duration_s : seconds),
    0,
  );
  const emptySelection = !hasContent
    ? "未选择录制内容。"
    : !inspection
      ? "选择玩家后，即可查看可录制的片段。"
      : !highlights.length
        ? highlightsOnly
          ? "该玩家没有符合默认规则的高光。"
          : "该玩家没有符合所选录制内容的片段。"
        : "没有符合当前筛选条件的片段。";
  const selectionSummary = selected.size
    ? "已选 " + selected.size + " 段 · 约 " + conciseDuration(selectedDuration)
    : hasContent
      ? highlightsOnly
        ? "已选 0 段 · 请选择至少一个高光。"
        : "已选 0 段 · 请选择至少一个片段。"
      : "请至少选择一种录制内容";
  const summary = pendingDemoName
    ? pendingDemoName + " · 等待当前步骤完成后读取"
    : displayStep === 0
      ? (demoName ?? "请选择 Demo")
      : displayStep === 3
        ? output?.result
          ? "已发布 " + output.result.segments.length + " 个单段"
          : ""
        : selectionSummary;

  const warningDetails = warnings.length > 0 && (
    <section className="cs2-result-group" aria-labelledby="recording-warnings">
      <h3 id="recording-warnings">整批录制警告</h3>
      <ul>
        {warnings.map(({ highlightId, perspective, take, reason }, index) => (
          <li key={index}>
            片段 {highlightId} · {perspective === "victim" ? "受害者视角" : "主视角"} · 会话第{" "}
            {take} 段 · {warningLabel[reason]}
          </li>
        ))}
      </ul>
    </section>
  );

  const updateSettings = (patch: Partial<Settings>) =>
    setSettings((previous) => ({ ...previous, ...patch }));

  const archiveDialog = archiveChoice && (
    <DemoArchiveDialog
      key={archiveChoice.source.handle}
      archiveName={hideShareCodes(archiveChoice.source.name)}
      entries={archiveChoice.entries}
      onCancel={() => setArchiveChoice(null)}
      onConfirm={(entryId) => {
        const entry = archiveChoice.entries.find((candidate) => candidate.id === entryId);
        if (!entry) return;
        setArchiveChoice(null);
        launch("archive-extract", (signal) => extractDemo(archiveChoice.source, entry, signal));
      }}
    />
  );
  const archiveProgress = showingExtraction && (
    <ArchiveExtractionProgress
      percent={Math.min(progress?.done ?? 0, 100)}
      cancellable={extractId !== null}
      cancelling={cancelling}
      onCancel={cancel}
    />
  );

  if (settingsPage) {
    return (
      <>
        <Cs2Settings
          ref={settingsGuard}
          paths={paths}
          candidates={candidates}
          verified={verified}
          available={available}
          busy={busy}
          settings={settings}
          savedVictimAfter={savedVictimAfter}
          naming={pendingDemoName ? demoNaming : naming}
          crosshairSaved={myCrosshairCode !== null}
          focusEnvironment={settingsPage === "environment"}
          focusOutput={settingsPage === "output"}
          focusAdvanced={settingsPage === "advanced"}
          error={error ? hideShareCodes(error) : null}
          archiveProgress={archiveProgress}
          queuedDemo={pendingDemoName !== null}
          onBack={() => {
            setSettingsPage(null);
            loadPendingDemo();
          }}
          onDetect={detect}
          onPick={pick}
          onChange={updateSettings}
          onNamingChange={(patch) => {
            setDemoNaming((previous) => (previous ? { ...previous, ...patch } : null));
            setSpace(null);
          }}
          onCrosshairSave={updateCrosshairCode}
        />
        {archiveDialog}
      </>
    );
  }

  return (
    <main className="cs2-wizard">
      <WizardStepper
        step={displayStep}
        reached={reached}
        locked={busy}
        onStep={setStep}
        onSettings={() => setSettingsPage("root")}
      />
      {!recording && toolCount !== tools.length && (
        <button
          className="cs2-environment-banner"
          type="button"
          disabled={busy}
          onClick={() => setSettingsPage("environment")}
        >
          <WizardIcon name="alert" />
          <span>录制环境未就绪</span>
          <span className="cs2-banner-detail">
            已验证 {toolCount} / {tools.length} · 去设置
          </span>
        </button>
      )}
      <div className="cs2-stage" data-step={stepKinds[displayStep]}>
        {error && (
          <div className="cs2-inline-alert" role="alert">
            {hideShareCodes(error)}
          </div>
        )}
        {displayStep === 0 && (
          <ImportStep
            name={demoName ? hideShareCodes(demoName) : undefined}
            sizeBytes={demoSizeBytes}
            pending={pendingDemoName !== null}
            imported={Boolean(paths.demo)}
            busy={busy}
            status={
              action
                ? action === "inspect"
                  ? "正在解析 Demo，请稍候。"
                  : typeof current === "string" && current
                    ? current
                    : actionLabel[action]
                : undefined
            }
            extraction={archiveProgress}
            onPick={() => pick("demo")}
            onClose={closeDemo}
          />
        )}
        {displayStep === 1 && (
          <SelectStep
            players={players ?? []}
            playerId={playerId}
            content={content}
            busy={busy}
            inspecting={action === "highlights"}
            rows={visible}
            filter={filter}
            types={types}
            typeName={typeName}
            selected={selected}
            xray={settings.xray}
            xrayOverrides={xrayOverrides}
            empty={emptySelection}
            onPlayer={inspect}
            onContent={updateRecordingContent}
            onFilter={setFilter}
            onToggle={toggle}
            onXray={(id, checked) =>
              setXrayOverrides((previous) => new Map(previous).set(id, checked))
            }
            onSelectAll={() =>
              setSelected((previous) => new Set([...previous, ...visible.map((row) => row.id)]))
            }
            onClear={() => setSelected(new Set())}
          />
        )}
        {displayStep === 2 &&
          (recording ? (
            <>
              <RecordingProgress
                startedAt={recordStartedAt}
                progress={progress}
                stage={stage || undefined}
              />
              {warningDetails}
            </>
          ) : (
            <RecordingOptions
              settings={settings}
              output={paths.output}
              busy={busy}
              preflighting={action === "preflight"}
              blocked={blocked}
              onChange={updateSettings}
              onResolve={(destination) => {
                if (destination === "select") setStep(1);
                else setSettingsPage(destination);
              }}
            />
          ))}
        {displayStep === 3 && output && (
          <>
            <RecordingOutputs
              {...output}
              busy={busy}
              onOpen={(path) =>
                launch("open", async () => {
                  await api.openOutput(output.recording.taskId, path);
                })
              }
            />
            {warningDetails}
          </>
        )}
      </div>
      <footer className="cs2-footer" role="group" aria-label="步骤操作">
        <div className="cs2-footer-back">
          {displayStep > 0 && !recording && (
            <Button
              variant="ghost"
              onClick={() => setStep((displayStep - 1) as WizardStep)}
              disabled={busy}
            >
              <WizardIcon name="back" />
              上一步
            </Button>
          )}
        </div>
        <div
          className="cs2-footer-summary"
          aria-live="polite"
          title={summary ? hideShareCodes(summary) : undefined}
        >
          {!recording && hideShareCodes(summary)}
        </div>
        <div className="cs2-footer-actions">
          {displayStep === 0 && (
            <Button
              disabled={busy || !paths.demo || !available}
              loading={action === "inspect"}
              onClick={() => (players === null ? inspect() : reachStep(1))}
            >
              {players === null ? "解析 Demo" : "下一步"}
            </Button>
          )}
          {displayStep === 1 && (
            <Button
              disabled={busy || !hasContent || !selected.size}
              aria-label="下一步"
              onClick={() => reachStep(2)}
            >
              下一步
            </Button>
          )}
          {displayStep === 2 &&
            (recording ? (
              <Button variant="outline" disabled={!recordId || cancelling} onClick={cancel}>
                {cancelling ? "正在取消…" : "取消录制"}
              </Button>
            ) : (
              <Button disabled={busy || !plan} loading={action === "preflight"} onClick={record}>
                开始录制
              </Button>
            ))}
          {displayStep === 3 && (
            <>
              <Button
                disabled={busy}
                variant="outline"
                onClick={() => (paths.demo ? closeDemo() : setCurrentDemo(null))}
              >
                换个 Demo
              </Button>
              <Button
                disabled={busy || !paths.demo}
                onClick={() => (players === null ? inspect() : reachStep(1))}
              >
                再录一次
              </Button>
            </>
          )}
        </div>
      </footer>
      {space && (
        <Dialog
          open
          onOpenChange={(open) => !open && setSpace(null)}
          title="磁盘空间不足"
          description="录制需要额外的磁盘空间。可更换目录后重试。"
          footer={
            <>
              <Button variant="outline" onClick={() => setSpace(null)}>
                取消
              </Button>
              <Button
                onClick={() => {
                  setSpace(null);
                  setSettingsPage("output");
                }}
              >
                去设置更换目录
              </Button>
            </>
          }
        >
          <DiskSpaceDetails {...space} />
        </Dialog>
      )}
      {archiveDialog}
    </main>
  );
}
