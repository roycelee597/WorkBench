import { useEffect, useRef, useState } from "react";
import { WorkbenchError } from "@workbench/sdk";
import { monitorError, type ArgusApi, type ArgusRequest, type ArgusStatus } from "./api";
import { parseMonitorData, type MonitorData, type MonitorOptions, type MonitorPage } from "./views";

const intervalMs = 3_000;

function pageRequest(page: MonitorPage, options: MonitorOptions): ArgusRequest {
  switch (page) {
    case "processes":
      return {
        command: "processes",
        grouped: options.grouped,
        sort: options.processSort,
        descending: options.processDirection === "descending",
        search: options.processSearch.trim(),
        ...(options.pid !== null && { pid: options.pid }),
      };
    case "performance":
      return { command: "overview" };
    case "history":
      return {
        command: "history",
        range: options.historyRange,
        sort: options.historySort,
        ...(options.historyMetric && { metric: options.historyMetric }),
      };
    case "services":
      return {
        command: "services",
        search: options.serviceSearch.trim(),
        state:
          options.serviceState === "running" || options.serviceState === "stopped"
            ? options.serviceState
            : "all",
      };
    case "startup":
      return { command: "startup" };
  }
}

interface Snapshot {
  page: MonitorPage;
  key: string;
  refresh: number;
  data: MonitorData;
  moment?: number;
}

export function useMonitor(api: ArgusApi, page: MonitorPage, options: MonitorOptions) {
  const [status, setStatus] = useState<ArgusStatus | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [detectVersion, setDetectVersion] = useState(0);
  const knownStatus = useRef<ArgusStatus | null>(null);
  const savedSnapshot = useRef<Snapshot | undefined>(undefined);
  const lastDetect = useRef(0);
  // 已切换的页面和新任务也使用同一队列，等待旧引擎任务完成取消。
  const queue = useRef<Promise<void>>(Promise.resolve());
  const key = JSON.stringify(pageRequest(page, options));
  const moment = page === "history" ? options.historyTimestamp : null;

  useEffect(() => {
    const input = JSON.parse(key) as ArgusRequest;
    const realtime = page === "processes" || page === "performance";
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let pending = false;
    let resumed = false;
    let hasRun = false;
    let focused = document.hasFocus();

    function visible() {
      return document.visibilityState !== "hidden";
    }

    function plan(delay: number) {
      window.clearTimeout(timer);
      if (visible()) timer = window.setTimeout(run, delay);
    }

    function rememberStatus(next: ArgusStatus) {
      knownStatus.current = next;
      setStatus(next);
      if (next !== "ready") {
        savedSnapshot.current = undefined;
        setSnapshot(undefined);
      }
    }

    async function load() {
      const check = detectVersion !== lastDetect.current || knownStatus.current !== "ready";
      if (check) {
        const response = await api.request({ command: "status" }, signal);
        signal.throwIfAborted();
        lastDetect.current = detectVersion;
        rememberStatus(response.status);
        if (response.status !== "ready") return;
      }
      let base = savedSnapshot.current;
      if (page !== "history" || base?.key !== key || base.refresh !== refreshVersion) {
        const response = await api.request(input, signal);
        signal.throwIfAborted();
        rememberStatus(response.status);
        if (response.status !== "ready") return;
        base = { page, key, refresh: refreshVersion, data: parseMonitorData(response) };
        savedSnapshot.current = base;
        setSnapshot(base);
      }
      if (moment === null && page === "history") setSnapshot(base);
      if (moment !== null) {
        const response = await api.request(
          { command: "history_moment", timestamp: moment },
          signal,
        );
        signal.throwIfAborted();
        rememberStatus(response.status);
        if (response.status === "ready") {
          const details = parseMonitorData(response);
          setSnapshot({ ...base, moment, data: { ...base.data, moment: details.moment } });
        }
      }
    }

    function run() {
      if (signal.aborted || pending || !visible()) return;
      pending = true;
      resumed = false;
      setLoading(true);
      setFailure(null);
      queue.current = queue.current.then(async () => {
        const started = Date.now();
        try {
          if (!signal.aborted && visible()) {
            hasRun = true;
            await load();
          }
        } catch (error) {
          if (!signal.aborted) {
            if (error instanceof WorkbenchError && error.code === "ENGINE_BUSY") {
              rememberStatus("busy");
            } else {
              setFailure(monitorError(error));
            }
          }
        } finally {
          pending = false;
          if (!signal.aborted) {
            setLoading(false);
            if (
              focused &&
              (knownStatus.current === "busy" || (realtime && knownStatus.current === "ready"))
            ) {
              plan(resumed ? 0 : Math.max(0, intervalMs - (Date.now() - started)));
            }
          }
        }
      });
    }

    function pause() {
      focused = false;
      window.clearTimeout(timer);
    }

    function resume() {
      if (!visible()) return;
      focused = true;
      if (realtime || !hasRun || knownStatus.current === "busy" || knownStatus.current === null) {
        window.clearTimeout(timer);
        if (pending) resumed = true;
        else run();
      }
    }

    function visibilityChanged() {
      if (visible()) resume();
      else pause();
    }

    const search = typeof input.search === "string" ? input.search : "";
    plan(knownStatus.current === "ready" && search ? 240 : 0);
    window.addEventListener("blur", pause);
    window.addEventListener("focus", resume);
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("blur", pause);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [api, detectVersion, key, moment, page, refreshVersion]);

  const activeSnapshot = snapshot?.page === page ? snapshot : undefined;
  const data = activeSnapshot?.data;
  const currentMoment = activeSnapshot?.moment;
  let visibleData = data;
  if (data?.moment && currentMoment !== moment) {
    visibleData = { ...data };
    delete visibleData.moment;
  }
  return {
    data: visibleData,
    status,
    failure,
    loading,
    refresh: () => setRefreshVersion((version) => version + 1),
    detect: () => setDetectVersion((version) => version + 1),
  };
}
