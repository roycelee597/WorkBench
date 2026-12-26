import { useEffect, useState, type ReactNode } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Tooltip } from "@workbench/ui";
import "./window-title-bar.css";

const defaultTitle = "WorkBench";
const windowIcons = {
  minimize: "M3 8h10",
  maximize: "M3 3h10v10H3z",
  restore: "M6 5V2.5h7.5V10H11M3 5h8v8H3z",
  close: "m3.5 3.5 9 9m0-9-9 9",
};

function reportWindowError(error: unknown) {
  console.error("窗口操作失败", error);
}

function WindowButton({
  action,
  label,
  icon = action === "toggleMaximize" ? "maximize" : action,
}: {
  action: "minimize" | "toggleMaximize" | "close";
  label: string;
  icon?: keyof typeof windowIcons;
}) {
  return (
    <button
      type="button"
      className="window-caption-button"
      data-window-action={action}
      aria-label={label}
      title={label}
      onClick={() => void getCurrentWindow()[action]().catch(reportWindowError)}
    >
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path d={windowIcons[icon]} stroke="currentColor" data-window-icon={icon} />
      </svg>
    </button>
  );
}

export function WindowTitleBar({
  collapsed,
  toggleDisabled,
  onToggle,
  actions,
}: {
  collapsed: boolean;
  toggleDisabled: boolean;
  onToggle: () => void;
  actions?: ReactNode;
}) {
  const desktop = isTauri();
  const [title, setTitle] = useState(defaultTitle);
  const [focused, setFocused] = useState(true);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!desktop) return;
    const appWindow = getCurrentWindow();
    let active = true;
    let focusEvents = 0;
    let resizeRequest = 0;
    let titleRequest = 0;
    const listeners: Array<() => void> = [];
    const track = (unlisten: () => void) => {
      if (active) listeners.push(unlisten);
      else unlisten();
    };
    // 窗口可能在读取状态期间又调整了大小，仅使用最新一次查询。
    async function syncMaximized() {
      if (!active) return;
      const request = ++resizeRequest;
      const value = await appWindow.isMaximized();
      if (active && request === resizeRequest) setMaximized(value);
    }
    async function syncTitle() {
      if (!active) return;
      const request = ++titleRequest;
      const value = await appWindow.title();
      if (active && request === titleRequest && typeof value === "string") setTitle(value);
    }
    void appWindow
      .onResized(() => void syncMaximized().catch(reportWindowError))
      .then(track)
      .then(syncMaximized)
      .catch(reportWindowError);
    void appWindow
      .onFocusChanged(({ payload }) => {
        focusEvents++;
        if (active) setFocused(payload);
      })
      .then(track)
      .then(async () => {
        if (!active || focusEvents) return;
        const value = await appWindow.isFocused();
        if (active && !focusEvents) setFocused(value);
      })
      .catch(reportWindowError);
    void appWindow
      .listen("window-title-changed", () => void syncTitle().catch(reportWindowError))
      .then(track)
      .then(syncTitle)
      .catch(reportWindowError);
    return () => {
      active = false;
      listeners.forEach((unlisten) => unlisten());
    };
  }, [desktop]);

  const sidebarLabel = collapsed ? "展开侧栏" : "收起侧栏";
  return (
    <header className="window-title-bar" aria-label="窗口标题栏" data-window-focused={focused}>
      <div className="window-title-bar-sidebar">
        <div className="window-sidebar-drag" data-tauri-drag-region="" aria-hidden="true" />
        <Tooltip side="bottom" content={sidebarLabel}>
          <button
            type="button"
            className="window-sidebar-toggle"
            data-sidebar-toggle=""
            aria-label={sidebarLabel}
            aria-controls="workbench-sidebar"
            aria-expanded={!collapsed}
            disabled={toggleDisabled}
            onClick={onToggle}
          >
            <svg
              width="18"
              height="18"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path
                d={
                  collapsed
                    ? "M9 4H4v16h16V4H9Zm0 0v16m4-11 3 3-3 3"
                    : "M9 4H4v16h16V4H9Zm0 0v16m7-11-3 3 3 3"
                }
              />
            </svg>
          </button>
        </Tooltip>
      </div>
      <div className="window-title-bar-main">
        <div className="window-title-bar-caption" data-tauri-drag-region="">
          {title !== defaultTitle && <span className="window-title-bar-label">{title}</span>}
        </div>
        {import.meta.env.DEV && actions}
        {desktop && (
          <div className="window-caption-controls" role="group" aria-label="窗口控制">
            <WindowButton action="minimize" label="最小化" />
            <WindowButton
              action="toggleMaximize"
              label={maximized ? "还原" : "最大化"}
              icon={maximized ? "restore" : "maximize"}
            />
            <WindowButton action="close" label="关闭窗口" />
          </div>
        )}
      </div>
    </header>
  );
}
