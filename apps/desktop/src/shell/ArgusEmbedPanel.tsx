import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Button, PageHeader } from "@workbench/ui";
import { argusEmbedApi, type ArgusEmbedBounds, type ArgusEmbedStatus } from "./argus-embed-api";
import { argusEmbedBounds, observeArgusEmbedLayout } from "./argus-embed-layout";

const description: Record<ArgusEmbedStatus["state"], string> = {
  unavailable: "未找到已安装的 Argus。",
  idle: "开始嵌入后，Argus 原生窗口会显示在此处。",
  starting: "正在等待 Argus 主窗口…",
  embedded: "",
  hidden: "Argus 窗口已隐藏。",
  "recovery-required": "仍需还原 Argus 窗口。请重试恢复。",
};

function hasSession(state: ArgusEmbedStatus["state"]) {
  return state !== "unavailable" && state !== "idle";
}

function acceptsLayout(state: ArgusEmbedStatus["state"]) {
  return state === "starting" || state === "embedded" || state === "hidden";
}

export function ArgusEmbedPanel({
  active,
  initialStatus,
}: {
  active: boolean;
  initialStatus: ArgusEmbedStatus;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState(initialStatus);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string>();
  const live = useRef(false);
  const nativeState = useRef(initialStatus.state);
  const operation = useRef<"start" | "stop" | undefined>(undefined);
  const bounds = useRef<ArgusEmbedBounds | null>(null);
  const sent = useRef<string | undefined>(undefined);
  const inFlight = useRef(false);
  const revision = useRef(0);

  const report = useCallback((next: ArgusEmbedStatus) => {
    nativeState.current = next.state;
    setStatus(next);
    setError(undefined);
  }, []);

  const update = useCallback(async () => {
    if (inFlight.current || !acceptsLayout(nativeState.current) || operation.current) return;
    inFlight.current = true;
    try {
      while (live.current && acceptsLayout(nativeState.current) && !operation.current) {
        const area = bounds.current;
        const key = JSON.stringify(area);
        if (key === sent.current) break;
        sent.current = key;
        const request = revision.current;
        try {
          const next = await argusEmbedApi.update(area);
          if (live.current && request === revision.current) report(next);
        } catch (failure) {
          if (live.current && request === revision.current) {
            setError(typeof failure === "string" ? failure : "未能同步 Argus 窗口位置。");
          }
        }
      }
    } finally {
      inFlight.current = false;
    }
  }, [report]);

  useLayoutEffect(() => {
    live.current = true;
    function restoreOnExit() {
      if (hasSession(nativeState.current) || operation.current === "start") {
        void argusEmbedApi.stop().catch(() => undefined);
      }
    }
    window.addEventListener("pagehide", restoreOnExit);
    return () => {
      live.current = false;
      window.removeEventListener("pagehide", restoreOnExit);
      restoreOnExit();
    };
  }, []);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!active || !element) {
      bounds.current = null;
      void update();
      return;
    }

    let animation: number | undefined;
    function sync() {
      animation = undefined;
      bounds.current = element ? argusEmbedBounds(element) : null;
      void update();
    }
    function schedule() {
      if (animation !== undefined) window.cancelAnimationFrame(animation);
      if (document.visibilityState === "hidden") {
        // 最小化期间 WebView 可能停止绘制，直接发送隐藏指令。
        sync();
      } else animation = window.requestAnimationFrame(sync);
    }
    sync();
    const disconnect = observeArgusEmbedLayout(schedule, element);
    return () => {
      disconnect();
      if (animation !== undefined) window.cancelAnimationFrame(animation);
    };
  }, [active, update]);

  useEffect(() => {
    if (!active || !hasSession(status.state)) return;
    let running = false;
    let disposed = false;
    const timer = window.setInterval(() => {
      if (running || operation.current || inFlight.current || !hasSession(nativeState.current))
        return;
      running = true;
      const request = revision.current;
      void argusEmbedApi
        .status()
        .then((next) => {
          if (!disposed && request === revision.current && !inFlight.current) {
            nativeState.current = next.state;
            setStatus(next);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          running = false;
        });
    }, 800);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [active, status.state]);

  async function run(action: "start" | "stop") {
    if (operation.current) return;
    const area = frame.current && argusEmbedBounds(frame.current);
    if (action === "start" && !area) return;
    revision.current++;
    operation.current = action;
    setWorking(true);
    setError(undefined);
    if (action === "start") setStatus({ state: "starting" });
    try {
      const next =
        action === "start" && area ? await argusEmbedApi.start(area) : await argusEmbedApi.stop();
      if (live.current) {
        sent.current = action === "start" ? JSON.stringify(area) : undefined;
        report(next);
      } else if (hasSession(next.state)) await argusEmbedApi.stop();
    } catch (failure) {
      if (live.current) {
        const next = await argusEmbedApi.status().catch(() => status);
        if (live.current) {
          report(next);
          setError(typeof failure === "string" ? failure : "未能操作 Argus 窗口，请重试。");
        }
      }
    } finally {
      operation.current = undefined;
      if (live.current) {
        setWorking(false);
        void update();
      }
    }
  }

  return (
    <section
      className={active ? "flex min-h-0 flex-1 flex-col" : "hidden"}
      aria-label="Argus 嵌入试验"
    >
      <PageHeader
        title="Argus 嵌入试验"
        actions={
          <>
            {status.state === "hidden" && (
              <Button
                size="sm"
                variant="outline"
                disabled={working}
                onClick={() => void run("start")}
              >
                显示 Argus
              </Button>
            )}
            {hasSession(status.state) ? (
              <Button size="sm" disabled={working} onClick={() => void run("stop")}>
                {status.state === "recovery-required" ? "恢复独立窗口" : "退出嵌入"}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={working || status.state === "unavailable"}
                onClick={() => void run("start")}
              >
                开始嵌入
              </Button>
            )}
          </>
        }
      />
      {error && (
        <p role="alert" className="shrink-0 px-6 py-2 text-sm text-destructive">
          {error}
        </p>
      )}
      <div ref={frame} data-argus-native-area="" className="min-h-0 flex-1 bg-background">
        {status.state !== "embedded" && (
          <div role="status" className="m-6 max-w-lg text-sm text-muted-foreground">
            <p>{status.message || description[status.state]}</p>
            {status.state === "idle" && (
              <p className="mt-2">
                切到其他工作台会暂时隐藏 Argus。点击「退出嵌入」会恢复独立窗口。
              </p>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
