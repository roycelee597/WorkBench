import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { AppIcon, Button, Card, Dialog, PageHeader, Skeleton, cn } from "@workbench/ui";
import { CS2_MODULE_ID } from "@workbench/manifest";
import { MODULE_CHANNEL_PARAM } from "@workbench/sdk";
import { ModuleBridge, ModuleRateLimiter } from "./bridge";
import { moduleMethods, type ModuleSurface } from "./methods";
import { argusModuleId, isModuleRemoving, moduleDataLayer, type ModuleRecord } from "./module-api";
import { financeMethods, subscribeFinanceModule } from "./finance-methods";
import { FINANCE_WORKBENCH } from "../core/finance/finance-target";
import { subscribeCs2Drop } from "./cs2-drop";
import { MonitorAutostartPrompt } from "./MonitorAutostartPrompt";
import { MonitorEnhancedData } from "./MonitorEnhancedData";
import { createMonitorSession } from "./monitor-session";

type Notice = { title: string; body?: string };
type Approval = { message: string; resolve: (value: boolean) => void };
type LoadState = "loading" | "ready" | "failed" | "timed-out";
const rateLimits = new WeakMap<ModuleRecord, ModuleRateLimiter>();
const FRAME_TIMEOUT_MS = 12_000;

function frameUrl(url: string, channel: string, financeSettings: boolean, loadId: string) {
  const source = new URL(url);
  source.searchParams.set("wb-load", loadId);
  const query = new URLSearchParams({ [MODULE_CHANNEL_PARAM]: channel });
  if (financeSettings) query.set("view", "settings");
  source.hash = query.toString();
  return source.href;
}

type ModuleLoaderProps = {
  record: ModuleRecord;
  onBadge: (id: string, count: number) => void;
  financeSettings?: boolean;
};

export function ModuleLoader(props: ModuleLoaderProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <ModuleSession key={attempt} {...props} onRetry={() => setAttempt((current) => current + 1)} />
  );
}

function ModuleSession({
  record,
  onBadge,
  onRetry,
  financeSettings = false,
}: ModuleLoaderProps & { onRetry: () => void }) {
  const element = useRef<HTMLIFrameElement>(null);
  const pendingApproval = useRef<Approval | null>(null);
  const [channel] = useState(() => crypto.randomUUID());
  const [loadId] = useState(() => crypto.randomUUID());
  const [native] = useState(isTauri);
  const [canMountFrame, setCanMountFrame] = useState(!native);
  const [loadState, setLoadState] = useState<LoadState>("loading");
  const [caption, setCaption] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [approval, setApproval] = useState<Approval | null>(null);
  const { id, name, icon, accent } = record.manifest;
  const [openedFrom] = useState(() => (id === argusModuleId ? document.activeElement : null));
  const attachFrame = useCallback((frame: HTMLIFrameElement | null) => {
    element.current = frame;
    if (!frame) return;
    const failed = () => setLoadState("failed");
    frame.addEventListener("error", failed);
    return () => {
      frame.removeEventListener("error", failed);
      element.current = null;
    };
  }, []);
  useEffect(() => {
    if (!native) return;
    let active = true;
    let stopListening: (() => void) | undefined;
    // 沙盒 iframe 的 load 事件也可能表示错误页。宿主仅报告入口读取失败。
    void listen<{ loadId: string }>("module-entry-failed", ({ payload }) => {
      if (active && payload?.loadId === loadId) setLoadState("failed");
    }).then(
      (stop) => {
        if (active) {
          stopListening = stop;
          setCanMountFrame(true);
        } else {
          stop();
        }
      },
      () => {
        if (active) setCanMountFrame(true);
      },
    );
    return () => {
      active = false;
      stopListening?.();
    };
  }, [loadId, native]);

  useEffect(() => {
    if (loadState !== "loading") return;
    const timeout = window.setTimeout(() => {
      setLoadState((current) => (current === "loading" ? "timed-out" : current));
    }, FRAME_TIMEOUT_MS);
    return () => window.clearTimeout(timeout);
  }, [loadState]);

  useLayoutEffect(() => {
    if (
      loadState === "ready" &&
      openedFrom === document.activeElement &&
      openedFrom?.matches(
        `#workbench-sidebar [data-workbench-id="${argusModuleId}"][aria-current="page"]`,
      ) &&
      document.hasFocus()
    ) {
      // 侧栏打开模块后把焦点交给页面，等待加载期间已转移的焦点保持原位。
      element.current?.focus({ preventScroll: true });
    }
  }, [loadState, openedFrom]);

  useLayoutEffect(() => {
    let active = true;
    let stopChanges: (() => void) | undefined;
    let timer: number | undefined;
    const theme = () => (document.documentElement.classList.contains("dark") ? "dark" : "light");
    const limiter = rateLimits.get(record) ?? new ModuleRateLimiter();
    rateLimits.set(record, limiter);
    const surface: ModuleSurface = {
      active: () => active && !isModuleRemoving(id),
      permissions: () => (isModuleRemoving(id) ? [] : record.grants),
      theme,
      notify(title, body) {
        if (!active) return;
        setNotice(body === undefined ? { title } : { title, body });
        window.clearTimeout(timer);
        timer = window.setTimeout(() => setNotice(null), 8_000);
        if (body !== undefined) void invoke("show_main").catch(() => undefined);
      },
      confirm(message) {
        if (!active || pendingApproval.current) return Promise.resolve(false);
        return new Promise<boolean>((resolve) => {
          const next = { message, resolve };
          pendingApproval.current = next;
          setApproval(next);
        });
      },
      setTitle: setCaption,
      setBadge: (count) => onBadge(id, count),
    };
    const monitor =
      native && id === argusModuleId && record.grants.includes("engine")
        ? createMonitorSession({
            allowed: () => surface.active() && surface.permissions().includes("engine"),
            publish: (event) => bridge.publish("monitor-sample", event),
            visibility: (visible) => bridge.publish("monitor-visibility", visible),
          })
        : undefined;
    const bridge = new ModuleBridge({
      source: () => (surface.active() ? (element.current?.contentWindow ?? null) : null),
      channel,
      permissions: surface.permissions,
      limiter,
      methods: {
        ...moduleMethods(id, surface),
        ...financeMethods(id, surface),
        ...monitor?.methods,
      },
    });
    monitor?.observeVisibility();
    const stopFinance =
      id === FINANCE_WORKBENCH && record.grants.includes("finance")
        ? subscribeFinanceModule((snapshot) => {
            if (surface.active()) bridge.publish("finance-changed", snapshot);
          })
        : undefined;
    // Shell 只为当前显示且已加载的模块挂载此组件。
    const stopDrop =
      id === CS2_MODULE_ID && record.grants.includes("dialog.open")
        ? subscribeCs2Drop(
            () => surface.active() && surface.permissions().includes("dialog.open"),
            () => bridge.subscribed,
            (selection) => bridge.publish("cs2-demo-dropped", selection),
            (message) => surface.notify(message),
          )
        : undefined;
    const receive = (event: MessageEvent<unknown>) => void bridge.receive(event);
    window.addEventListener("message", receive);
    let previousTheme = theme();
    const observer = new MutationObserver(() => {
      const current = theme();
      if (current !== previousTheme) {
        previousTheme = current;
        bridge.publish("theme-changed", current);
      }
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    if (
      ["memos:read", "reminders:read", "calendar:read"].some((permission) =>
        record.grants.some((grant) => grant === permission),
      )
    ) {
      void moduleDataLayer()
        .then(({ changes }) => {
          if (active) {
            stopChanges = changes.subscribe((tables) => {
              if (tables.has("memos")) bridge.dataChanged("memos");
              if (tables.has("events")) bridge.dataChanged("calendar");
              if (tables.has("reminders") || tables.has("reminder_occurrences"))
                bridge.dataChanged("reminders");
            });
          }
        })
        .catch(() => undefined);
    }
    return () => {
      active = false;
      window.removeEventListener("message", receive);
      window.clearTimeout(timer);
      observer.disconnect();
      bridge.close();
      stopChanges?.();
      stopFinance?.();
      stopDrop?.();
      monitor?.close();
      pendingApproval.current?.resolve(false);
      pendingApproval.current = null;
      onBadge(id, 0);
    };
  }, [channel, id, native, onBadge, record]);
  function settle(approved: boolean) {
    if (!pendingApproval.current) return;
    pendingApproval.current.resolve(approved);
    pendingApproval.current = null;
    setApproval(null);
  }
  const loading = loadState === "loading";
  const failed = loadState === "failed" || loadState === "timed-out";
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={name}>
      <PageHeader
        title={name}
        titleIcon={<AppIcon icon={icon} accent={accent} />}
        subtitle={caption && caption !== name ? caption : undefined}
      />
      {id === argusModuleId && native && !failed && <MonitorAutostartPrompt />}
      {id === argusModuleId && native && !failed && record.grants.includes("engine") && (
        <MonitorEnhancedData location="view" />
      )}
      {notice && (
        <div
          role="status"
          className="flex items-start justify-between gap-3 border-b border-border bg-card px-6 py-3"
        >
          <div className="min-w-0 break-words">
            <p className="font-medium">{notice.title}</p>
            {notice.body && <p className="text-sm text-muted-foreground">{notice.body}</p>}
          </div>
          <Button size="sm" variant="outline" onClick={() => setNotice(null)}>
            关闭通知
          </Button>
        </div>
      )}
      {loading && (
        <span className="sr-only" role="status">
          正在加载模块
        </span>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col" aria-busy={loading}>
        {failed ? (
          <div className="overflow-y-auto p-6">
            <Card className="mx-auto flex w-full max-w-md flex-col items-start gap-4 p-6">
              <div role="alert">
                <h2 className="text-base font-semibold">无法加载模块</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {loadState === "timed-out" ? "等待模块启动超时。" : "无法读取模块页面。"}
                </p>
              </div>
              <Button variant="outline" onClick={onRetry}>
                重试
              </Button>
            </Card>
          </div>
        ) : (
          <>
            {loading && (
              <div className="pointer-events-none absolute inset-0 overflow-hidden p-6">
                <Skeleton className="mb-4 h-8 w-40" />
                <div className="grid grid-cols-2 gap-4">
                  <Skeleton className="h-24" />
                  <Skeleton className="h-24" />
                </div>
                <Skeleton className="mt-4 h-48" />
              </div>
            )}
            {canMountFrame && (
              <iframe
                ref={attachFrame}
                title={name}
                src={frameUrl(
                  record.url,
                  channel,
                  id === FINANCE_WORKBENCH && financeSettings,
                  loadId,
                )}
                sandbox="allow-scripts allow-forms"
                referrerPolicy="no-referrer"
                className={cn("min-h-0 w-full flex-1 border-0", loading && "invisible")}
                onLoad={() =>
                  setLoadState((current) => (current === "loading" ? "ready" : current))
                }
              />
            )}
          </>
        )}
      </div>
      <Dialog
        open={approval !== null}
        onOpenChange={(open) => {
          if (!open) settle(false);
        }}
        title={`${name} 请求确认`}
        description={approval?.message ?? ""}
        footer={
          <>
            <Button variant="outline" autoFocus onClick={() => settle(false)}>
              取消
            </Button>
            <Button onClick={() => settle(true)}>确认</Button>
          </>
        }
      />
    </section>
  );
}
