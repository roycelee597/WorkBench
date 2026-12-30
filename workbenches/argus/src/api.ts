import {
  createWorkbenchSdk,
  WorkbenchError,
  type JsonValue,
  type ProgramMetadataRequest,
  type ProgramMetadataTarget,
  type MonitorSessionOptions,
} from "@workbench/sdk";
import type { ProcessPreferences } from "./views/monitor-data";

export type { MonitorSessionOptions, ProgramMetadataTarget } from "@workbench/sdk";

export type ArgusRequest = Record<string, JsonValue> & { command: string };
export type ArgusResponse = Record<string, JsonValue> & { status: "ready" };
export interface ProgramMetadataItem {
  target: ProgramMetadataTarget;
  programKey?: string | undefined;
  description?: string | undefined;
  publisher?: string | undefined;
  fileVersion?: string | undefined;
  imagePath?: string | undefined;
  architecture?: string | undefined;
  png?: string | undefined;
}

export interface ProgramMetadataSource {
  read(
    targets: readonly ProgramMetadataTarget[],
    signal: AbortSignal,
  ): Promise<ProgramMetadataItem[]>;
}

export interface ArgusRealtimeApi {
  configure(options: MonitorSessionOptions | null): Promise<{ sessionId: string } | null>;
  subscribe(listener: (event: { sessionId: string; frame: JsonValue }) => void): () => void;
  subscribeVisibility?(listener: (visible: boolean) => void): () => void;
  requestPrograms?(request: ProgramMetadataRequest): Promise<null>;
}

export interface ArgusApi {
  request(input: ArgusRequest, signal: AbortSignal): Promise<ArgusResponse>;
  realtime?: ArgusRealtimeApi;
  processPreferences?: ProcessPreferenceStorage;
}

export interface ProcessPreferenceStorage {
  read(): Promise<unknown>;
  write(preferences: ProcessPreferences): Promise<unknown>;
}

const sdk = createWorkbenchSdk();
const processPreferencesKey = "process-view-preferences";

export function waitForEngine(delay: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      window.clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function cancelTask(taskId: string) {
  try {
    await sdk.engine.cancel(taskId);
    // 宿主先发出结束信号，再由读取进程输出的线程更新任务状态。
    for (let attempt = 0; attempt < 6; attempt++) {
      const state = await sdk.engine.progress(taskId);
      if (state.status !== "running") return;
      await new Promise<void>((resolve) => window.setTimeout(resolve, 150));
    }
  } catch {
    // 页面离开后桥接可能已关闭，宿主的进程清理仍会继续。
  }
}

export const argusApi: ArgusApi = {
  processPreferences: {
    read: () => sdk.storage.get(processPreferencesKey),
    write: (preferences) => sdk.storage.set(processPreferencesKey, { ...preferences }),
  },
  realtime: {
    configure: (options) => sdk.engine.setMonitorSession(options),
    subscribe: (listener) => sdk.engine.onMonitorSample(listener),
    subscribeVisibility: (listener) => sdk.engine.onMonitorVisibility(listener),
    requestPrograms: (request) => sdk.engine.requestMonitorPrograms(request),
  },
  async request(input, signal) {
    signal.throwIfAborted();
    let taskId: string | undefined;
    let completed = false;
    try {
      ({ taskId } = await sdk.engine.start({ input }));
      for (;;) {
        // 短任务通常在第一个进度间隔内结束，避免启动后立即查询占用桥接额度。
        await waitForEngine(250, signal);
        signal.throwIfAborted();
        const state = await sdk.engine.progress(taskId);
        signal.throwIfAborted();
        if (state.status === "running") continue;
        completed = true;
        if (state.status !== "succeeded") {
          throw new WorkbenchError(state.error?.code ?? "ARGUS_ENGINE", "读取系统数据失败。");
        }
        const result = state.result;
        if (
          result &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          result.status === "ready"
        ) {
          return { ...result, status: "ready" };
        }
        throw new Error("系统监控引擎返回了无法识别的数据。");
      }
    } finally {
      if (taskId !== undefined && !completed) await cancelTask(taskId);
    }
  },
};

export function connectArgusTheme() {
  const apply = (theme: string) =>
    document.documentElement.classList.toggle("dark", theme === "dark");
  let active = true;
  let eventReceived = false;
  const unsubscribe = sdk.app.onThemeChange((theme) => {
    eventReceived = true;
    apply(theme);
  });
  void sdk.app
    .getTheme()
    .then((theme) => {
      if (active && !eventReceived) apply(theme);
    })
    .catch(() => undefined);
  return () => {
    active = false;
    unsubscribe();
    sdk.dispose();
  };
}

export function monitorError(error: unknown) {
  if (error instanceof WorkbenchError) {
    switch (error.code) {
      case "PERMISSION_DENIED":
        return "请在设置的模块管理里检查系统监控的本地引擎权限。";
      case "ENGINE_BUSY":
        return "系统监控正在读取数据，请稍后重试。";
      case "RATE_LIMITED":
        return "系统监控请求较多，请稍后重试。";
      case "MONITOR_HISTORY_UNAVAILABLE":
        return "暂时无法访问本机历史记录，请重试。";
      case "WINDOWS_TIMEOUT":
        return "读取 Windows 系统数据超时，请重试。";
      case "WINDOWS_UNAVAILABLE":
        return "Windows 系统数据暂时不可用，请重试。";
      case "WINDOWS_RESULT_TOO_LARGE":
        return "有一项 Windows 读数超过传输上限，请重试。";
    }
  }
  return "暂时无法读取系统数据，请重试。";
}
