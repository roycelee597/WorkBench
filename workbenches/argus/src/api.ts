import { createWorkbenchSdk, WorkbenchError, type JsonValue } from "@workbench/sdk";

export const argusStatuses = [
  "not_installed",
  "not_running",
  "ai_access_off",
  "busy",
  "version_mismatch",
  "ready",
] as const;

export type ArgusStatus = (typeof argusStatuses)[number];
export type ArgusRequest = Record<string, JsonValue> & { command: string };
export type ArgusResponse = Record<string, JsonValue> & { status: ArgusStatus };
export interface ArgusApi {
  request(input: ArgusRequest, signal: AbortSignal): Promise<ArgusResponse>;
}

const sdk = createWorkbenchSdk();

function waitForProgress(signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, 250);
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
  async request(input, signal) {
    signal.throwIfAborted();
    let taskId: string | undefined;
    let completed = false;
    try {
      ({ taskId } = await sdk.engine.start({ input }));
      for (;;) {
        signal.throwIfAborted();
        const state = await sdk.engine.progress(taskId);
        signal.throwIfAborted();
        if (state.status === "running") {
          await waitForProgress(signal);
          continue;
        }
        completed = true;
        if (state.status !== "succeeded") {
          throw new WorkbenchError(state.error?.code ?? "ARGUS_ENGINE", "读取系统数据失败。");
        }
        const result = state.result;
        if (result && typeof result === "object" && !Array.isArray(result)) {
          const status = argusStatuses.find((value) => value === result.status);
          if (status) return { ...result, status };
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
      case "WINDOWS_TIMEOUT":
        return "读取 Windows 系统数据超时，请重试。";
      case "WINDOWS_UNAVAILABLE":
        return "Windows 系统数据暂时不可用，请重试。";
      case "WINDOWS_TOO_LARGE":
        return "有一项 Windows 读数超过传输上限，请重试。";
    }
  }
  return "暂时无法读取系统数据，请重新检测。";
}
