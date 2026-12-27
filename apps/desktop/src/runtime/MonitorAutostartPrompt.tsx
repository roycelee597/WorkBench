import { useEffect, useState } from "react";
import { enable, isEnabled } from "@tauri-apps/plugin-autostart";
import { Button } from "@workbench/ui";

const dismissedKey = "workbench:monitor-autostart-prompt-dismissed";

function wasDismissed() {
  try {
    return window.sessionStorage.getItem(dismissedKey) === "1";
  } catch {
    return false;
  }
}

export function MonitorAutostartPrompt() {
  const [dismissed, setDismissed] = useState(wasDismissed);
  const [autostartEnabled, setAutostartEnabled] = useState<boolean>();
  const [enabling, setEnabling] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (dismissed) return;
    let active = true;
    void isEnabled().then(
      (value) => {
        if (active) setAutostartEnabled(value);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [dismissed]);

  if (dismissed || autostartEnabled !== false) return null;

  async function enableAutostart() {
    setEnabling(true);
    setFailed(false);
    try {
      await enable();
      setAutostartEnabled(true);
    } catch {
      setFailed(true);
    } finally {
      setEnabling(false);
    }
  }

  function dismiss() {
    setDismissed(true);
    try {
      window.sessionStorage.setItem(dismissedKey, "1");
    } catch {
      // 会话存储不可用时，仍然允许关闭当前提示。
    }
  }

  return (
    <div className="flex flex-none flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b border-border bg-card px-6 py-1.5 text-sm">
      <div className="text-muted-foreground">
        <p>开启开机自启后，重启电脑也会在后台自动记录历史。</p>
        {failed && (
          <p className="text-destructive" role="alert">
            未能开启开机自启，请重试。
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button size="sm" variant="outline" onClick={enableAutostart} disabled={enabling}>
          {enabling ? "正在开启…" : "开启开机自启"}
        </Button>
        <Button size="sm" variant="ghost" onClick={dismiss} aria-label="关闭开机自启提示">
          关闭
        </Button>
      </div>
    </div>
  );
}
