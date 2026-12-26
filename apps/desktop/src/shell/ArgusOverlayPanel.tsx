import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button } from "@workbench/ui";
import {
  argusOverlayApi,
  type ArgusOverlayBounds,
  type ArgusOverlayStatus,
} from "./argus-overlay-api";
import { argusOverlayBounds, observeArgusOverlayLayout } from "./argus-overlay-layout";

const description: Record<ArgusOverlayStatus["state"], string> = {
  unavailable: "未找到已安装的 Argus。",
  idle: "开始覆盖后，Argus 原生窗口会铺满这块内容区。切到其他工作台会暂时隐藏 Argus。",
  starting: "正在等待 Argus 主窗口…",
  overlaid: "",
  hidden: "Argus 窗口已隐藏。可以从标题栏重新显示。",
  "recovery-required": "仍需还原 Argus 窗口。请从标题栏重试恢复。",
};

function hasSession(state: ArgusOverlayStatus["state"]) {
  return state !== "idle" && state !== "unavailable";
}

function acceptsLayout(state: ArgusOverlayStatus["state"]) {
  return state === "overlaid" || state === "hidden";
}

export function ArgusOverlayPanel({
  active,
  controls,
  initialStatus,
}: {
  active: boolean;
  controls: HTMLElement | null;
  initialStatus: ArgusOverlayStatus;
}) {
  const frame = useRef<HTMLElement>(null);
  const [status, setStatus] = useState(initialStatus);
  const [working, setWorking] = useState<"start" | "stop" | "crop">();
  const [error, setError] = useState<string>();
  const live = useRef(false);
  const nativeState = useRef(initialStatus.state);
  const operation = useRef<Promise<void> | null>(null);
  const syncing = useRef<Promise<void> | null>(null);
  const desiredBounds = useRef<ArgusOverlayBounds | null>(null);
  const lastSent = useRef<string | undefined>(undefined);
  const revision = useRef(0);

  const receive = useCallback((next: ArgusOverlayStatus) => {
    nativeState.current = next.state;
    if (live.current) setStatus(next);
  }, []);

  const syncLayout = useCallback(
    function synchronize() {
      if (
        !live.current ||
        syncing.current ||
        operation.current ||
        !acceptsLayout(nativeState.current) ||
        JSON.stringify(desiredBounds.current) === lastSent.current
      )
        return;
      async function sendLatest() {
        while (live.current && acceptsLayout(nativeState.current) && !operation.current) {
          const bounds = desiredBounds.current;
          const key = JSON.stringify(bounds);
          if (key === lastSent.current) break;
          lastSent.current = key;
          revision.current++;
          try {
            receive(await argusOverlayApi.update(bounds));
            if (live.current) setError(undefined);
          } catch {
            if (live.current) setError("未能同步 Argus 窗口位置。");
          }
        }
      }
      syncing.current = sendLatest().finally(() => {
        syncing.current = null;
        synchronize();
      });
    },
    [receive],
  );

  useLayoutEffect(() => {
    live.current = true;
    function restoreOnExit() {
      if (!live.current) return;
      live.current = false;
      const pending = operation.current ?? syncing.current;
      void Promise.resolve(pending)
        .then(() => {
          if (!live.current && hasSession(nativeState.current)) return argusOverlayApi.stop();
          return undefined;
        })
        .then((next) => {
          if (next) receive(next);
        })
        .catch(() => undefined); // 宿主仍会在关闭及下次启动时尝试还原。
    }
    window.addEventListener("pagehide", restoreOnExit);
    return () => {
      window.removeEventListener("pagehide", restoreOnExit);
      restoreOnExit();
    };
  }, [receive]);

  useLayoutEffect(() => {
    const element = frame.current;
    if (!active || !element) {
      desiredBounds.current = null;
      syncLayout();
      return;
    }

    let animation: number | undefined;
    function sync() {
      animation = undefined;
      if (element) desiredBounds.current = argusOverlayBounds(element);
      syncLayout();
    }
    function schedule() {
      if (document.visibilityState === "hidden") {
        if (animation !== undefined) window.cancelAnimationFrame(animation);
        sync();
      } else {
        animation ??= window.requestAnimationFrame(sync);
      }
    }
    sync();
    const disconnect = observeArgusOverlayLayout(schedule, element);
    return () => {
      disconnect();
      if (animation !== undefined) window.cancelAnimationFrame(animation);
    };
  }, [active, syncLayout]);

  useEffect(() => {
    if (!active || !hasSession(status.state)) return;
    let reading = false;
    let stopped = false;
    const timer = window.setInterval(() => {
      if (reading || operation.current || syncing.current || !hasSession(nativeState.current))
        return;
      const request = revision.current;
      reading = true;
      void argusOverlayApi
        .status()
        .then((next) => {
          if (!stopped && live.current && request === revision.current) receive(next);
        })
        .catch(() => undefined)
        .finally(() => {
          reading = false;
        });
    }, 800);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [active, receive, status.state]);

  function run(action: "start" | "stop" | "crop") {
    if (operation.current) return;
    revision.current++;
    setWorking(action);
    setError(undefined);
    operation.current = Promise.resolve(syncing.current)
      .then(async () => {
        const bounds = desiredBounds.current;
        try {
          if (action === "start" && live.current && bounds) {
            receive(await argusOverlayApi.start(bounds));
            lastSent.current = JSON.stringify(bounds);
          } else if (action === "stop") {
            receive(await argusOverlayApi.stop());
            lastSent.current = undefined;
          } else if (action === "crop" && live.current) {
            receive(await argusOverlayApi.crop(status.cropHeight ? null : 38));
          }
        } catch (failure) {
          const recovered = await argusOverlayApi.status().catch(() => undefined);
          if (recovered) receive(recovered);
          if (live.current) {
            setError(typeof failure === "string" ? failure : "未能操作 Argus 窗口，请重试。");
          }
        }
      })
      .finally(() => {
        operation.current = null;
        if (live.current) {
          setWorking(undefined);
          syncLayout();
        }
      });
  }

  const starting = working === "start" || status.state === "starting";
  const session = hasSession(status.state);
  return (
    <section
      ref={frame}
      className={active ? "absolute inset-0 bg-background" : "hidden"}
      aria-label="Argus 覆盖试验"
      data-argus-native-area=""
    >
      {active &&
        controls &&
        (session || starting) &&
        createPortal(
          <>
            {error && status.state === "overlaid" && (
              <span className="text-xs text-destructive" role="alert">
                {error}
              </span>
            )}
            {status.state === "hidden" && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(working)}
                onClick={() => run("start")}
              >
                显示 Argus
              </Button>
            )}
            {status.state === "overlaid" && (
              <Button
                size="sm"
                variant="outline"
                disabled={Boolean(working)}
                onClick={() => run("crop")}
              >
                {status.cropHeight ? "恢复标题栏" : "裁剪标题栏"}
              </Button>
            )}
            <Button size="sm" disabled={Boolean(working)} onClick={() => run("stop")}>
              {status.state === "recovery-required" ? "恢复独立窗口" : "退出覆盖"}
            </Button>
          </>,
          controls,
        )}
      {status.state !== "overlaid" && (
        <div className="m-6 max-w-lg space-y-3">
          <h1 className="text-base font-semibold">Argus 覆盖试验</h1>
          <p role="status" className="text-sm text-muted-foreground">
            {starting ? description.starting : status.message || description[status.state]}
          </p>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          {status.state === "idle" && !starting && (
            <Button size="sm" onClick={() => run("start")}>
              开始覆盖
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
