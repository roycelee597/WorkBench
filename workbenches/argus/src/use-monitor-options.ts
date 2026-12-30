import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { ProcessPreferenceStorage } from "./api";
import {
  defaultProcessPreferences,
  initialMonitorOptions,
  processColumns,
  processViews,
  type MonitorOptions,
  type ProcessPreferences,
} from "./views/monitor-data";

const storedPreferences = z.object({
  processView: z.enum(processViews).optional().catch(undefined),
  processColumns: z
    .array(z.enum(processColumns))
    .max(processColumns.length * 2)
    .optional()
    .catch(undefined),
  hideWindowsProcesses: z.boolean().optional().catch(undefined),
});

export function parseProcessPreferences(value: unknown): ProcessPreferences {
  const result = storedPreferences.safeParse(value);
  if (!result.success) return defaultProcessPreferences;
  const { processView, processColumns: columns, hideWindowsProcesses } = result.data;
  return {
    processView: processView ?? defaultProcessPreferences.processView,
    processColumns: columns?.some((column) => column !== "name")
      ? processColumns.filter((column) => column === "name" || columns.includes(column))
      : defaultProcessPreferences.processColumns,
    hideWindowsProcesses: hideWindowsProcesses ?? defaultProcessPreferences.hideWindowsProcesses,
  };
}

export function useMonitorOptions(storage: ProcessPreferenceStorage | undefined) {
  const [options, setOptions] = useState(initialMonitorOptions);
  const [loadedFrom, setLoadedFrom] = useState<ProcessPreferenceStorage>();
  const changed = useRef<Partial<ProcessPreferences>>({});
  const writes = useRef(Promise.resolve());

  useEffect(() => {
    if (!storage) return;
    let active = true;
    void Promise.resolve()
      .then(() => storage.read())
      .catch(() => null)
      .then((value) => {
        if (!active) return;
        const preferences = { ...parseProcessPreferences(value), ...changed.current };
        setOptions((previous) => ({ ...previous, ...preferences }));
        setLoadedFrom(storage);
      });
    return () => {
      active = false;
    };
  }, [storage]);

  const { processView, processColumns: visibleColumns, hideWindowsProcesses } = options;
  useEffect(() => {
    if (!storage || loadedFrom !== storage || !Object.keys(changed.current).length) return;
    // 串行写入，连续勾选时最后一次偏好始终最后保存。
    const preferences = { processView, processColumns: visibleColumns, hideWindowsProcesses };
    writes.current = writes.current
      .then(() => storage.write(preferences))
      .then(
        () => undefined,
        () => undefined,
      );
  }, [storage, loadedFrom, processView, visibleColumns, hideWindowsProcesses]);

  function changeOptions(next: Partial<MonitorOptions>) {
    if (next.processView !== undefined) changed.current.processView = next.processView;
    if (next.processColumns !== undefined) changed.current.processColumns = next.processColumns;
    if (next.hideWindowsProcesses !== undefined) {
      changed.current.hideWindowsProcesses = next.hideWindowsProcesses;
    }
    setOptions((previous) => ({ ...previous, ...next }));
  }

  return { options, changeOptions };
}
