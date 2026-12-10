import { useEffect, useRef, useState } from "react";
import { Button } from "@workbench/ui";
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
import { RecordingOptions } from "./RecordingOptions";
import { RecordingOutputs } from "./RecordingOutputs";

const toolNames = { cs2: "CS2", hlae: "HLAE", ffmpeg: "FFmpeg" };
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

function rowTitle(row: Highlight) {
  const kind = row.types.includes("sniper") ? "狙杀" : row.types.includes("kill") ? "击杀" : "高光";
  return `${kind} ${row.id}`;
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
  key: string;
}

export function Cs2Workbench({ api = cs2Api }: { api?: Cs2Api }) {
  const [paths, setPaths] = useState<SelectedPaths>({});
  const [pendingDemoName, setPendingDemoName] = useState<string | null>(null);
  const [archiveChoice, setArchiveChoice] = useState<{
    source: Cs2DemoHandle;
    entries: DemoArchiveEntry[];
  } | null>(null);
  const [demoNaming, setDemoNaming] = useState<(DemoNaming & { handle: string }) | null>(null);
  const [candidates, setCandidates] = useState<Candidates>({});
  const [verified, setVerified] = useState<Partial<Record<Tool, ToolCheck>>>({});
  const [available, setAvailable] = useState(false);
  const [setupOpen, setSetupOpen] = useState(true);
  const [settings, setSettings] = useState<Settings>(defaults);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [myCrosshairCode, setMyCrosshairCode] = useState<string | null>(null);
  const [players, setPlayers] = useState<Player[] | null>(null);
  const [playerId, setPlayerId] = useState("");
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [content, setContent] = useState(defaultRecordingContent);
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [xrayOverrides, setXrayOverrides] = useState<Map<number, boolean>>(() => new Map());
  const [space, setSpace] = useState<{ key: string; value: SpaceCheck } | null>(null);
  const [action, setAction] = useState<Action | null>("setup");
  const [progress, setProgress] = useState<TaskState["progress"]>();
  const [warnings, setWarnings] = useState<EngineWarning[]>([]);
  const [recordId, setRecordId] = useState<string | null>(null);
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

  function loadPendingDemo() {
    if (working.current || !pendingDemo.current) return;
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

  function setCurrentDemo(demo: Cs2DemoHandle | null, metadata?: DemoNaming) {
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
    setPlayerId("");
    setInspection(null);
    setSelected(new Set());
    setXrayOverrides(new Map());
    setFilter("");
    setSpace(null);
  }

  async function chooseDemo(demo: Cs2DemoHandle, signal: AbortSignal) {
    const { handle } = demo;
    setAction("metadata");
    setCurrentDemo(demo);
    try {
      const state = await start({ operation: "demo_metadata" }, [handle], signal);
      const naming = requirePayload<DemoNaming>(state, "metadata");
      setDemoNaming({ ...naming, handle });
    } catch (caught) {
      signal.throwIfAborted();
      setError(`无法自动读取 Demo 信息，可以手动填写。${displayError(caught)}`);
    }
  }

  async function extractDemo(archive: Cs2DemoHandle, entryId: number, signal: AbortSignal) {
    signal.throwIfAborted();
    extracting.current = true;
    setAction("archive-extract");
    setProgress(undefined);
    let taskId: string | undefined;
    try {
      ({ taskId } = await api.start({ operation: "archive_extract", entryId }, [archive.handle]));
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
      setCurrentDemo(demo, metadata);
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
    if (entries.length === 1) await extractDemo(demo, entries[0]!.id, signal);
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

    if (saved.status === "fulfilled" && saved.value) {
      setAction("record");
      try {
        await finishRecording(saved.value, signal);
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
    let ready = true;
    for (const tool of tools) {
      const path = savedPaths[tool];
      if (!path || !(await validateTool(tool, path, signal))) ready = false;
    }
    if (ready) setSetupOpen(false);
    if (savedPaths.demo && !pendingDemo.current) await chooseDemo(savedPaths.demo, signal);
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
      if (working.current) setPendingDemoName(demo.name);
      else loadPendingDemo();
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
    const timer = setTimeout(() => {
      void api.saveSettings(settings).catch((caught: unknown) => {
        if (!signal?.aborted) setError(displayError(caught));
      });
    }, 300);
    return () => clearTimeout(timer);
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
  const counts = new Map<string, number>();
  for (const player of players ?? []) counts.set(player.name, (counts.get(player.name) ?? 0) + 1);
  const naming = demoNaming?.handle === paths.demo?.handle ? demoNaming : null;

  const environmentBlocked = !available
    ? "请先确认引擎可用。"
    : toolCount !== tools.length
      ? "请先确认 CS2、HLAE 和 FFmpeg 路径。"
      : !selected.size
        ? highlightsOnly
          ? "请选择至少一个高光。"
          : "请选择至少一个片段。"
        : !paths.output || !paths.work
          ? "请确认成品目录和工作目录。"
          : !naming || !validMatchTime(naming.matchTime)
            ? "请填写有效的比赛时间。"
            : settings.victimCompilation && !validSeconds(settings.victimAfter)
              ? "受害者死亡后的时长须为非负秒数。"
              : null;
  const blocked = hasContent ? environmentBlocked : "请至少选择一种录制内容";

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
    plan = { paths: read, execPaths: execute, input, key: JSON.stringify([read, execute, input]) };
  }
  const activeSpace = plan && space?.key === plan.key ? space.value : null;

  function preflight() {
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
      setSpace({ key: request.key, value: requirePayload<SpaceCheck>(state, "preflight") });
    });
  }

  function record() {
    if (!plan || !activeSpace?.sufficient) return;
    const request = plan;
    launch("record", async (signal) => {
      setOutput(null);
      setWarnings([]);
      setSpace(null);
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

  const done = progress?.done ?? 0;
  const total = progress?.total ?? 0;
  const current = progress?.message ?? progress?.current;
  const stage = progress?.stage && stageLabel[progress.stage];
  const showingExtraction = action === "archive-extract";

  return (
    <main className="cs2-page">
      <header className="cs2-header">
        <h1>CS2 高光</h1>
        <p>解析本地 Demo，选择片段并导出录制合集。</p>
      </header>

      <details
        className="cs2-panel cs2-setup"
        open={setupOpen}
        onToggle={(event) => setSetupOpen(event.currentTarget.open)}
      >
        <summary>
          <span>录制环境</span>
          <span className="cs2-quiet">已验证 {toolCount} / 3</span>
        </summary>
        <div className="cs2-setup-body">
          <div className="cs2-action-row">
            <p className="cs2-quiet">
              本模块包含完全信任的本地引擎。录制会以 <code>-insecure</code> 启动
              CS2，期间请勿进入启用 VAC 的服务器。请先打开并登录 Steam，并退出正在运行的 CS2。
            </p>
            <Button size="sm" variant="outline" disabled={busy} onClick={detect}>
              重新探测
            </Button>
          </div>
          <ul className="cs2-tools">
            {tools.map((tool) => (
              <li key={tool}>
                <div className="cs2-action-row">
                  <strong>{toolNames[tool]}</strong>
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => pick(tool)}>
                    浏览 {toolNames[tool]}
                  </Button>
                </div>
                <p className="cs2-path" title={paths[tool]?.path ?? candidates[tool]?.path}>
                  {paths[tool]?.path ??
                    paths[tool]?.name ??
                    candidates[tool]?.path ??
                    "未探测到本地安装"}
                </p>
                {verified[tool] ? (
                  <p className={verified[tool].ok ? "cs2-quiet" : "cs2-problem"}>
                    {verified[tool].label}
                  </p>
                ) : (
                  candidates[tool] && (
                    <Button
                      size="sm"
                      variant="default"
                      disabled={busy || !available}
                      onClick={() => pick(tool, "detected")}
                    >
                      确认探测到的 {toolNames[tool]}
                    </Button>
                  )
                )}
                {tool === "hlae" && <p className="cs2-quiet">需要 HLAE 2.193.2 或更新版本。</p>}
              </li>
            ))}
          </ul>
        </div>
      </details>

      {error && (
        <div className="cs2-error" role="alert">
          {error}
        </div>
      )}

      {action && (
        <section className="cs2-panel cs2-progress" aria-label="任务进度" aria-live="polite">
          <div className="cs2-section-heading">
            <h2>{stage || actionLabel[action]}</h2>
            {(recordId || showingExtraction) && (
              <Button
                size="sm"
                variant="outline"
                disabled={cancelling || (showingExtraction && !extractId)}
                onClick={cancel}
              >
                {cancelling ? "正在取消…" : showingExtraction ? "取消解压" : "取消录制"}
              </Button>
            )}
          </div>
          <p className="cs2-quiet">
            {typeof current === "string" && current ? current : "正在处理，请稍候。"}
          </p>
          {showingExtraction ? (
            <>
              <progress max={100} value={Math.min(done, 100)} aria-label="解压进度" />
              <span className="cs2-quiet">{Math.min(done, 100)}%</span>
            </>
          ) : total > 0 ? (
            <>
              <progress max={total} value={Math.min(done, total)} aria-label="任务完成进度" />
              <span className="cs2-quiet">
                {action === "record" && total > 1 && progress?.stage !== "batch-compose"
                  ? `第 ${Math.min(done + 1, total)} / ${total} 段`
                  : `${done} / ${total}`}
              </span>
            </>
          ) : null}
        </section>
      )}

      <div className="cs2-layout">
        <section className="cs2-panel" aria-labelledby="demo-highlights">
          <div className="cs2-section-heading">
            <h2 id="demo-highlights">Demo 和高光</h2>
            <Button size="sm" variant="outline" disabled={busy} onClick={() => pick("demo")}>
              选择 Demo
            </Button>
          </div>
          <div className="cs2-demo-row">
            <div className="cs2-demo-selection" aria-live="polite">
              <span className="cs2-path" title={demoName}>
                {demoName ?? "拖入 .dem、.zip、.dem.gz 或 .dem.bz2"}
              </span>
              {pendingDemoName !== null && (
                <small className="cs2-quiet">等待当前步骤完成后读取</small>
              )}
            </div>
            <div className="cs2-button-group">
              {paths.demo && (
                <Button size="sm" variant="ghost" disabled={busy} onClick={closeDemo}>
                  关闭 Demo
                </Button>
              )}
              <Button
                size="sm"
                disabled={busy || !paths.demo || !available}
                onClick={() => inspect()}
              >
                解析 Demo
              </Button>
            </div>
          </div>
          {players && (
            <label className="cs2-field">
              <span>玩家</span>
              <select
                value={playerId}
                disabled={busy || !players.length}
                onChange={(event) => inspect(event.currentTarget.value)}
              >
                <option value="" disabled>
                  {players.length ? "请选择玩家" : "未找到可选玩家"}
                </option>
                {players.map((player) => (
                  <option key={player.steamid64} value={player.steamid64}>
                    {player.name}
                    {(counts.get(player.name) ?? 0) > 1 ? ` · ${player.steamid64}` : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {highlights.length ? (
            <>
              <div className="cs2-highlight-controls">
                <label className="cs2-field">
                  <span>筛选类型</span>
                  <select
                    value={filter}
                    disabled={busy}
                    onChange={(event) => setFilter(event.currentTarget.value)}
                  >
                    <option value="">全部类型</option>
                    {types.map((type) => (
                      <option key={type} value={type}>
                        {typeName(type)}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="cs2-button-group">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !visible.length}
                    onClick={() =>
                      setSelected(
                        (previous) => new Set([...previous, ...visible.map((row) => row.id)]),
                      )
                    }
                  >
                    {filter ? "全选当前列表" : "全选"}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || !selected.size}
                    onClick={() => setSelected(new Set())}
                  >
                    全不选
                  </Button>
                </div>
              </div>
              <div className="cs2-table-frame">
                <table className="cs2-highlights">
                  <thead>
                    <tr>
                      <th scope="col">选择</th>
                      <th scope="col">编号</th>
                      <th scope="col">X 光</th>
                      <th scope="col">回合</th>
                      <th scope="col">类型与标签</th>
                      <th scope="col">时长</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((highlight) => (
                      <tr key={rowKey(highlight)} data-checked={selected.has(highlight.id)}>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`选择${rowTitle(highlight)}`}
                            checked={selected.has(highlight.id)}
                            disabled={busy}
                            onChange={(event) => toggle(highlight.id, event.currentTarget.checked)}
                          />
                        </td>
                        <td>{highlight.id}</td>
                        <td>
                          <input
                            type="checkbox"
                            aria-label={`显示${rowTitle(highlight)} 的 X 光轮廓`}
                            checked={highlightXray(highlight.id)}
                            disabled={busy}
                            onChange={(event) => {
                              const checked = event.currentTarget.checked;
                              setXrayOverrides((previous) =>
                                new Map(previous).set(highlight.id, checked),
                              );
                            }}
                          />
                        </td>
                        <td>{highlight.round}</td>
                        <td>
                          {highlight.types.map(typeName).join(" · ")}
                          {highlight.tags.length > 0 && (
                            <small className="cs2-tags">
                              {highlight.tags.map(typeName).join(" · ")}
                            </small>
                          )}
                        </td>
                        <td className="cs2-duration">{highlight.duration_s.toFixed(1)} 秒</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : inspection ? (
            hasContent && (
              <p className="cs2-empty">
                {highlightsOnly
                  ? "该玩家没有符合默认规则的高光。"
                  : "该玩家没有符合所选录制内容的片段。"}
              </p>
            )
          ) : (
            !busy && <p className="cs2-empty">解析 Demo 并选择玩家后，即可查看高光。</p>
          )}
        </section>

        <RecordingOptions
          paths={paths}
          settings={settings}
          content={content}
          naming={naming}
          busy={busy}
          pickedCount={selected.size}
          blocked={blocked}
          space={activeSpace}
          crosshairSaved={myCrosshairCode !== null}
          onPick={pick}
          onChange={(patch) => setSettings((previous) => ({ ...previous, ...patch }))}
          onContentChange={updateRecordingContent}
          onCrosshairSave={updateCrosshairCode}
          onNamingChange={(patch) => {
            setDemoNaming((previous) => (previous ? { ...previous, ...patch } : null));
            setSpace(null);
          }}
          onCheck={preflight}
          onRecord={record}
        />
      </div>

      {warnings.length > 0 && (
        <section className="cs2-panel" aria-labelledby="recording-warnings">
          <h2 id="recording-warnings">整批录制警告</h2>
          <ul>
            {warnings.map(({ highlightId, perspective, take, reason }, index) => (
              <li key={index}>
                片段 {highlightId} · {perspective === "victim" ? "受害者视角" : "主视角"} · 会话第{" "}
                {take} 段 · {warningLabel[reason]}
              </li>
            ))}
          </ul>
        </section>
      )}

      {archiveChoice && (
        <DemoArchiveDialog
          key={archiveChoice.source.handle}
          archiveName={archiveChoice.source.name}
          entries={archiveChoice.entries}
          onCancel={() => setArchiveChoice(null)}
          onConfirm={(entryId) => {
            setArchiveChoice(null);
            launch("archive-extract", (signal) =>
              extractDemo(archiveChoice.source, entryId, signal),
            );
          }}
        />
      )}

      {output && (
        <RecordingOutputs
          {...output}
          busy={busy}
          onOpen={(path) =>
            launch("open", async () => {
              await api.openOutput(output.recording.taskId, path);
            })
          }
        />
      )}
    </main>
  );
}
