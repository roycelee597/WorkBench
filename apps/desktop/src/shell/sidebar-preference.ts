import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";

const preferenceKey = "core.sidebar.collapsed";

async function settingsRepository() {
  const { initializeDataLayer } = await import("../core/repositories/initialize");
  return (await initializeDataLayer()).settings;
}

export function useSidebarPreference(reportError: (error: unknown) => void) {
  const desktop = isTauri();
  const [state, setState] = useState({ collapsed: false, ready: !desktop, motion: false });
  const desired = useRef(false);
  const persisted = useRef(false);
  const writing = useRef(false);
  useEffect(() => {
    if (!desktop) return;
    let current = true;
    void settingsRepository()
      .then((settings) => settings.getValue(preferenceKey))
      .then((value) => {
        if (!current) return;
        const collapsed = value === true;
        desired.current = collapsed;
        persisted.current = collapsed;
        setState({ collapsed, ready: true, motion: false });
      })
      .catch((error: unknown) => {
        if (!current) return;
        reportError(error);
        setState({ collapsed: false, ready: true, motion: false });
      });
    return () => {
      current = false;
    };
  }, [desktop, reportError]);

  async function savePreference() {
    writing.current = true;
    try {
      const settings = await settingsRepository();
      // 动画立即响应点击，写入按顺序提交，同一时刻只保存最新的目标宽度。
      while (desired.current !== persisted.current) {
        const next = desired.current;
        await settings.setValue(preferenceKey, next);
        persisted.current = next;
      }
    } catch (error) {
      const collapsed = persisted.current;
      desired.current = collapsed;
      setState({ collapsed, ready: true, motion: true });
      reportError(error);
    } finally {
      writing.current = false;
    }
  }

  function toggle() {
    if (!state.ready) return;
    const collapsed = !desired.current;
    desired.current = collapsed;
    setState({ collapsed, ready: true, motion: true });
    if (desktop && !writing.current) void savePreference();
  }

  return { ...state, toggleDisabled: !state.ready, toggle };
}
