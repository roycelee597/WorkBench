import { useEffect, useRef, useState } from "react";
import { monitorError, type ArgusApi, type ArgusRequest } from "./api";
import { parseMonitorData, type MonitorData, type MonitorOptions, type MonitorPage } from "./views";

const intervalMs = 3_000;

function pageRequest(page: MonitorPage, options: MonitorOptions): ArgusRequest {
  switch (page) {
    case "processes":
      return {
        command: "processes",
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
      return { command: "services" };
    case "startup":
      return { command: "startup" };
  }
}

async function readWindowsData(api: ArgusApi, input: ArgusRequest, signal: AbortSignal) {
  async function request(params: ArgusRequest) {
    const response = await api.request(params, signal);
    signal.throwIfAborted();
    if (response.status !== "ready") throw new Error("Windows 数据源暂时不可用");
    return response;
  }

  const first = await request(input);
  const data = parseMonitorData(first);
  const seen = new Set<string>();
  let cursor = first.nextCursor;
  while (cursor != null) {
    if (typeof cursor !== "string" || !cursor || seen.has(cursor)) {
      throw new Error("系统监控返回了无效的分页游标");
    }
    seen.add(cursor);
    const next = await request({ command: input.command, cursor });
    const page = parseMonitorData(next);
    if (input.command === "processes" && data.processes?.processes && page.processes?.processes) {
      data.processes.processes.push(...page.processes.processes);
    } else if (input.command === "services" && data.services && page.services) {
      data.services.services.push(...page.services.services);
    } else if (input.command === "startup" && data.startup && page.startup) {
      data.startup.items.push(...page.startup.items);
    } else {
      throw new Error("系统监控返回了无效的分页数据");
    }
    cursor = next.nextCursor;
  }
  return data;
}

interface Snapshot {
  page: MonitorPage;
  key: string;
  refresh: number;
  data: MonitorData;
  moment?: number;
}

export function useMonitor(api: ArgusApi, page: MonitorPage, options: MonitorOptions) {
  const [failure, setFailure] = useState<{ page: MonitorPage; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [refreshVersion, setRefreshVersion] = useState(0);
  const savedSnapshot = useRef<Snapshot | undefined>(undefined);
  // 用户在宿主侧栏打开嵌入页时，iframe 还没有键盘焦点。
  const focused = useRef(true);
  // 已切换的页面和新任务也使用同一队列，等待旧引擎任务完成取消。
  const queue = useRef<Promise<void>>(Promise.resolve());
  const key = JSON.stringify(pageRequest(page, options));
  const moment = page === "history" ? options.historyTimestamp : null;

  useEffect(() => {
    const input = JSON.parse(key) as ArgusRequest;
    const realtime = page === "processes" || page === "performance";
    if (page !== "history") savedSnapshot.current = undefined;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    let pending = false;
    let resumed = false;
    let hasRun = false;

    function visible() {
      return document.visibilityState !== "hidden";
    }

    function plan(delay: number) {
      window.clearTimeout(timer);
      if (visible()) timer = window.setTimeout(run, delay);
    }

    async function load() {
      if (page !== "history") {
        const data = await readWindowsData(api, input, signal);
        signal.throwIfAborted();
        setSnapshot({ page, key, refresh: refreshVersion, data });
        return;
      }

      let base = savedSnapshot.current;
      if (base?.key !== key || base.refresh !== refreshVersion) {
        const data = await readWindowsData(api, input, signal);
        signal.throwIfAborted();
        base = { page, key, refresh: refreshVersion, data };
        savedSnapshot.current = base;
        setSnapshot(base);
      }
      if (moment === null) {
        setSnapshot(base);
      } else {
        const details = await readWindowsData(
          api,
          { command: "history_moment", timestamp: moment },
          signal,
        );
        signal.throwIfAborted();
        setSnapshot({ ...base, moment, data: { ...base.data, moment: details.moment ?? null } });
      }
    }

    function run() {
      if (signal.aborted || pending || !visible()) return;
      pending = true;
      resumed = false;
      setLoading(true);
      queue.current = queue.current.then(async () => {
        const started = Date.now();
        try {
          if (!signal.aborted && visible()) {
            hasRun = true;
            await load();
            if (!signal.aborted) setFailure(null);
          }
        } catch (error) {
          if (!signal.aborted) {
            setFailure({ page, message: monitorError(error) });
          }
        } finally {
          pending = false;
          if (!signal.aborted) {
            setLoading(false);
            if (focused.current && realtime) {
              plan(resumed ? 0 : Math.max(0, intervalMs - (Date.now() - started)));
            }
          }
        }
      });
    }

    function pause() {
      focused.current = false;
      window.clearTimeout(timer);
    }

    function resume() {
      if (!visible()) return;
      focused.current = true;
      if (realtime || !hasRun) {
        window.clearTimeout(timer);
        if (pending) resumed = true;
        else run();
      }
    }

    function visibilityChanged() {
      if (visible()) resume();
      else pause();
    }

    plan(0);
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
  }, [api, key, moment, page, refreshVersion]);

  const activeSnapshot = snapshot?.page === page ? snapshot : undefined;
  const data = activeSnapshot?.data;
  const currentMoment = activeSnapshot?.moment;
  let visibleData = data;
  if (data?.moment !== undefined && currentMoment !== moment) {
    visibleData = { ...data };
    delete visibleData.moment;
  }
  return {
    data: visibleData,
    failure: failure?.page === page ? failure.message : null,
    loading,
    refresh: () => setRefreshVersion((version) => version + 1),
  };
}
