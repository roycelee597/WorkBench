import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Button, Dialog, SettingsRow } from "@workbench/ui";
import { describeModuleError } from "./use-modules";

type Status = "notInstalled" | "ready" | "reauthorize" | "cleanupPending" | "unavailable";
type Operation = "enable" | "disable";
type Location = "view" | "settings" | "pending";

export function MonitorEnhancedData({ location }: { location: Location }) {
  const [status, setStatus] = useState<Status>();
  const [confirmation, setConfirmation] = useState<Operation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    function refresh() {
      void invoke<Status>("disk_enhanced_status").then(
        (next) => {
          if (active) setStatus(next);
        },
        () => {
          if (active) setStatus("unavailable");
        },
      );
    }
    refresh();
    const subscription = listen("disk-enhanced-state-changed", refresh);
    return () => {
      active = false;
      void subscription.then(
        (dispose) => dispose(),
        () => undefined,
      );
    };
  }, []);

  const pending = status === "cleanupPending";
  if (
    !status ||
    (location === "pending" ? !pending && !busy && !error : pending && !busy && !error)
  ) {
    return null;
  }
  if (location === "view" && (status === "unavailable" || status === "ready") && !busy && !error)
    return null;
  const enable = status === "notInstalled" || status === "reauthorize";
  const message = pending
    ? "增强数据服务仍待卸载。请重试并确认 Windows 管理员授权。"
    : status === "reauthorize"
      ? "增强数据服务需要重新授权才能读取逐进程磁盘数据。"
      : status === "ready"
        ? "已开启。按需采集逐进程磁盘读写。"
        : status === "notInstalled"
          ? "开启后可查看逐进程磁盘读写。"
          : "此实例暂时无法提供增强数据。";

  async function submit() {
    if (!confirmation || busy) return;
    const operation = confirmation;
    setConfirmation(undefined);
    setBusy(true);
    setError(undefined);
    try {
      await invoke(operation === "enable" ? "disk_enhanced_enable" : "disk_enhanced_disable");
    } catch (cause) {
      setError(describeModuleError(cause, "增强数据操作失败，请重试"));
    } finally {
      setStatus(await invoke<Status>("disk_enhanced_status").catch((): Status => "unavailable"));
      setBusy(false);
    }
  }

  const controls = (
    <div className="flex shrink-0 gap-2">
      {enable && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => setConfirmation("enable")}
        >
          {status === "reauthorize" ? "重新授权增强数据" : "开启增强数据"}
        </Button>
      )}
      {(pending || status === "ready" || (location === "settings" && status === "reauthorize")) && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => setConfirmation("disable")}
        >
          {pending ? "重试卸载增强数据" : "关闭增强数据"}
        </Button>
      )}
    </div>
  );
  return (
    <>
      {location === "settings" ? (
        <SettingsRow
          title="增强数据"
          description={message}
          trailing={controls}
          className="bg-card"
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-1 text-compact">
          <span className="text-muted-foreground" role={pending ? "alert" : undefined}>
            {message}
          </span>
          {controls}
        </div>
      )}
      {error && (
        <p className="px-4 text-compact text-destructive" role="alert">
          {error}
        </p>
      )}
      <Dialog
        open={confirmation !== undefined}
        onOpenChange={(open) => {
          if (!open) setConfirmation(undefined);
        }}
        title={confirmation === "disable" ? "关闭增强数据" : "开启增强数据"}
        description={
          confirmation === "disable"
            ? "Windows 将请求管理员授权以停止并卸载当前实例的采集服务。"
            : "Windows 将请求管理员授权以安装一个按需启动的后台服务。该服务只采集逐进程的磁盘读取和写入字节数。"
        }
        footer={
          <>
            <Button variant="outline" onClick={() => setConfirmation(undefined)}>
              取消
            </Button>
            <Button onClick={() => void submit()}>继续并授权</Button>
          </>
        }
      />
    </>
  );
}
