import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";

const preferenceKey = "core.sidebar.collapsed";

async function settingsRepository() {
  const { initializeDataLayer } = await import("../core/repositories/initialize");
  return (await initializeDataLayer()).settings;
}

export function useSidebarPreference(reportError: (error: unknown) => void) {
  const desktop = isTauri();
  const [collapsed, setCollapsed] = useState(false);
  const [ready, setReady] = useState(!desktop);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  useEffect(() => {
    if (!desktop) return;
    let current = true;
    void settingsRepository()
      .then((settings) => settings.getValue(preferenceKey))
      .then((value) => {
        if (current) setCollapsed(value === true);
      })
      .catch(reportError)
      .finally(() => {
        if (current) setReady(true);
      });
    return () => {
      current = false;
    };
  }, [desktop, reportError]);

  async function toggle() {
    if (!ready || writing.current) return;
    const next = !collapsed;
    writing.current = true;
    setSaving(true);
    try {
      if (desktop) await (await settingsRepository()).setValue(preferenceKey, next);
      setCollapsed(next);
    } catch (error) {
      reportError(error);
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return { collapsed, toggleDisabled: !ready || saving, toggle };
}
