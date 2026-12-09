import {
  createWorkbenchSdk,
  WorkbenchError,
  type Cs2DemoHandle,
  type Cs2PathRole,
  type Cs2Tool,
  type EngineProgress,
  type JsonValue,
  type ModulePathHandle,
} from "@workbench/sdk";

export type Tool = Cs2Tool;
export const tools = ["cs2", "hlae", "ffmpeg"] as const satisfies readonly Tool[];
export type PathRole = Cs2PathRole;
export type PathSource = "pick" | "detected" | "default";

export type SelectedPath = ModulePathHandle;

export type SelectedPaths = Partial<Record<PathRole, SelectedPath>>;
export type Candidates = Partial<Record<Tool, { name: string; path: string }>>;

export const demoPlatforms = ["官匹", "完美", "5E", "FACEIT", "其他"] as const;
export type DemoPlatform = (typeof demoPlatforms)[number];

export interface DemoNaming {
  platform: DemoPlatform;
  matchTime: string;
  timeSource: "match" | "archive" | "file" | null;
}

export interface DemoArchiveEntry {
  id: number;
  name: string;
  sizeBytes: number | null;
}

export function validMatchTime(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}_\d{4}$/u.test(value) || value.startsWith("0000")) return false;
  const iso = `${value.slice(0, 10)}T${value.slice(11, 13)}:${value.slice(13)}:00.000Z`;
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) && date.toISOString() === iso;
}

export function normalizeCrosshairCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const code = value.trim();
  // 旧格式为五组 5 位字符，新格式为 CS 后接 44 位相同字母表的字符。
  const format = /^(?:CSGO(?:-[A-HJ-Za-fh-km-z2-9]{5}){5}|CS[A-HJ-Za-fh-km-z2-9]{44})$/u;
  return format.test(code) ? code : null;
}

export interface Settings {
  aspect: "16:9" | "4:3-stretched";
  xray: boolean;
  hideAllUi: boolean;
  victimCompilation: boolean;
  victimAfter: string;
  keepRaw: boolean;
}

export const defaults: Settings = {
  aspect: "16:9",
  xray: false,
  hideAllUi: false,
  victimCompilation: false,
  victimAfter: "1",
  keepRaw: false,
};

export interface Player {
  steamid64: string;
  name: string;
}

export interface Highlight {
  id: number;
  round: number;
  types: string[];
  tags: string[];
  duration_s: number;
  start_tick: number;
  end_tick: number;
  highlight_ticks?: [number, number];
  kill_indices?: number[];
  kill_ticks?: number[];
}

export interface RecordingContent {
  highlights: boolean;
  snipers: boolean;
  kills: boolean;
}

type RecordingChoice = "h" | "s" | "k" | "hs" | "hk" | "sk" | "hsk";

export interface Inspection {
  players: Player[];
  highlights: Highlight[];
  recordingChoices?: Record<RecordingChoice, Highlight[]>;
}

export const defaultRecordingContent: RecordingContent = {
  highlights: true,
  snipers: false,
  kills: false,
};

export function recordingRows(inspection: Inspection | null, content: RecordingContent) {
  if (!inspection) return [];
  const choice = `${content.highlights ? "h" : ""}${content.snipers ? "s" : ""}${content.kills ? "k" : ""}`;
  if (choice === "h") return inspection.highlights;
  if (choice === "") return [];
  return inspection.recordingChoices?.[choice as RecordingChoice] ?? [];
}

export interface SpaceCheck {
  sufficient: boolean;
  volumes: {
    label: string;
    requiredBytes: number;
    availableBytes: number;
    missingBytes: number;
  }[];
}

export interface ClipIdentity {
  id?: number;
  round?: number;
  kill_index?: number | null;
  perspective?: "player" | "victim";
}

export interface OutputFile {
  output: string;
  probe?: { duration_s?: number } | null;
}

export interface OutputClip extends ClipIdentity, OutputFile {
  crosshair_source?: "demo" | "personal" | "default" | null;
  crosshair_confirmed?: boolean | null;
}

export interface BatchResult {
  output_dir: string;
  summary?: string | null;
  segments: OutputClip[];
  compilations: Partial<Record<"player" | "victim", OutputFile>>;
  failures: (ClipIdentity & { code: string; message: string })[];
  uncompleted?: ClipIdentity[];
}

export type TaskState = EngineProgress;

export interface RecordingBookmark {
  taskId: string;
  victimCompilation: boolean;
}

function object(value: JsonValue | undefined) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : undefined;
}

export function payload<T>(state: TaskState, key: string): T | undefined {
  const value = object(state.result)?.[key];
  return object(value) ? (value as T) : undefined;
}

function requireTaskSuccess(state: TaskState) {
  if (state.error) throw new WorkbenchError(state.error.code, state.error.message);
  if (state.status !== "succeeded") throw new Error("引擎任务未完成。");
}

export function requirePayload<T>(state: TaskState, key: string): T {
  requireTaskSuccess(state);
  const result = payload<T>(state, key);
  if (!result) throw new Error("引擎没有返回本次任务的结果。");
  return result;
}

export function requireArchiveEntries(state: TaskState): DemoArchiveEntry[] {
  requireTaskSuccess(state);
  const values = object(state.result)?.archiveEntries;
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error("引擎没有返回压缩包中的 Demo 列表。");
  }
  return values.map((value) => {
    const entry = object(value);
    const id = entry?.id;
    const name = entry?.name;
    const sizeBytes = entry?.sizeBytes;
    if (
      typeof id !== "number" ||
      !Number.isSafeInteger(id) ||
      id < 0 ||
      typeof name !== "string" ||
      !name ||
      (sizeBytes !== null &&
        (typeof sizeBytes !== "number" || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0))
    ) {
      throw new Error("引擎返回的压缩包目录无效。");
    }
    return { id, name, sizeBytes };
  });
}

export function parseSettings(value: JsonValue): Settings {
  const data = object(value);
  const after = data?.victimAfter;
  return {
    aspect: data?.aspect === "4:3-stretched" ? data.aspect : defaults.aspect,
    xray: data?.xray === true,
    hideAllUi: data?.hideAllUi === true,
    victimCompilation: data?.victimCompilation === true,
    victimAfter:
      typeof after === "number" && Number.isFinite(after) && after >= 0
        ? String(after)
        : defaults.victimAfter,
    keepRaw: data?.keepRaw === true,
  };
}

export function recordingSettings(settings: Settings) {
  return {
    aspect: settings.aspect,
    xray: settings.xray,
    hideAllUi: settings.hideAllUi,
    victimCompilation: settings.victimCompilation,
    victimAfter: Number(settings.victimAfter),
    keepRaw: settings.keepRaw,
  };
}

const sdk = createWorkbenchSdk({ timeoutMs: 120_000 });
const settingsKey = "recording-options";
const recordingKey = "last-recording";
const crosshairKey = "my-crosshair-code";

export interface Cs2Api {
  probe: () => Promise<{
    available: boolean;
    error?: string;
    cs2?: { selected: SelectedPaths; candidates: Candidates };
  }>;
  pick: (role: PathRole, source?: PathSource) => Promise<SelectedPath | null>;
  onDemoDrop: (listener: (demo: Cs2DemoHandle) => void) => () => void;
  closeDemo: (handle: string) => Promise<null>;
  start: (input: JsonValue, paths: string[], execPaths?: string[]) => Promise<{ taskId: string }>;
  progress: (id: string) => Promise<TaskState>;
  cancel: (id: string) => Promise<null>;
  openOutput: (id: string, path?: string) => Promise<null>;
  loadSettings: () => Promise<Settings>;
  saveSettings: (settings: Settings) => Promise<null>;
  loadCrosshairCode: () => Promise<string | null>;
  saveCrosshairCode: (code: string | null) => Promise<null>;
  loadBookmark: () => Promise<RecordingBookmark | null>;
  saveBookmark: (recording: RecordingBookmark | null) => Promise<null>;
}

export const cs2Api: Cs2Api = {
  probe: () => sdk.engine.probe({ cs2: true }),
  pick: (role, source = "pick") => sdk.dialog.open({ cs2: { role, source } }),
  onDemoDrop: sdk.dialog.onCs2DemoDrop,
  closeDemo: (handle) => sdk.dialog.closeCs2Demo(handle),
  start: (input, paths, execPaths) =>
    sdk.engine.start({ input, paths, ...(execPaths && { execPaths }) }),
  progress: sdk.engine.progress,
  cancel: sdk.engine.cancel,
  openOutput: sdk.engine.openOutput,
  async loadSettings() {
    return parseSettings(await sdk.storage.get(settingsKey));
  },
  saveSettings: (settings) => sdk.storage.set(settingsKey, recordingSettings(settings)),
  async loadCrosshairCode() {
    return normalizeCrosshairCode(await sdk.storage.get(crosshairKey));
  },
  async saveCrosshairCode(code) {
    if (code === null) return sdk.storage.remove(crosshairKey);
    const valid = normalizeCrosshairCode(code);
    if (!valid) throw new Error("准星分享码格式不正确。");
    return sdk.storage.set(crosshairKey, valid);
  },
  async loadBookmark() {
    const value = object(await sdk.storage.get(recordingKey));
    return typeof value?.taskId === "string"
      ? { taskId: value.taskId, victimCompilation: value.victimCompilation === true }
      : null;
  },
  saveBookmark: (recording) =>
    recording
      ? sdk.storage.set(recordingKey, {
          taskId: recording.taskId,
          victimCompilation: recording.victimCompilation,
        })
      : sdk.storage.remove(recordingKey),
};

export function connectCs2Module() {
  const applyTheme = (theme: string) =>
    document.documentElement.classList.toggle("dark", theme === "dark");
  let active = true;
  let receivedTheme = false;
  const unsubscribe = sdk.app.onThemeChange((theme) => {
    receivedTheme = true;
    applyTheme(theme);
  });
  void sdk.app
    .getTheme()
    .then((theme) => {
      if (active && !receivedTheme) applyTheme(theme);
    })
    .catch(() => undefined);
  return () => {
    active = false;
    unsubscribe();
    sdk.dispose();
  };
}

// 宿主将模块授权和路径限制共用一个错误码，只有明确的授权消息才改写为操作提示。
const modulePermissionMessages = new Set([
  "该模块未获此权限，或权限已撤销",
  "操作期间权限已撤销",
  "该模块未获执行路径权限",
  "模块权限未授予或已撤销",
  "CS2 模块未获此权限，或权限已撤销",
  "缺少权限 engine.exec_paths",
  "缺少权限 dialog.open",
]);

export function displayError(error: unknown): string {
  if (error instanceof WorkbenchError) {
    if (error.code === "PERMISSION_DENIED") {
      if (modulePermissionMessages.has(error.message)) {
        return "权限已撤销或未授权。请在设置的模块管理中检查权限。";
      }
      if (error.message === "路径授权无效或已失效，请重新选择") {
        return "路径授权已失效，请重新选择";
      }
    }
    if (error.code === "HLAE_TOO_OLD" || error.code === "HLAE_VERSION_UNKNOWN") {
      return "请更新到 HLAE 2.193.2 或更新版本，然后重新选择 HLAE.exe。";
    }
  }
  return error instanceof Error ? error.message : "CS2 操作未完成，请重试。";
}
