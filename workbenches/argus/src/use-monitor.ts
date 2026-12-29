import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkbenchError } from "@workbench/sdk";
import { monitorError, waitForEngine, type ArgusApi, type ArgusRequest } from "./api";
import { createProgramMetadataSource } from "./program-metadata-source";
import { useRealtimeMonitor } from "./use-realtime-monitor";
import {
  parseMonitorData,
  type ConnectionDetail,
  type MonitorData,
  type MonitorOptions,
  type MonitorPage,
} from "./views";

const intervalMs = 3_000;
const programQueryTimeoutMs = 1_200;
const engineRateWindowMs = 10_000;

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
    case "connections":
      return { command: "connections" };
    case "services":
      return { command: "services" };
    case "startup":
      return { command: "startup" };
  }
}

async function readWindowsData(api: ArgusApi, input: ArgusRequest, signal: AbortSignal) {
  let waitedForLimit = false;

  async function request(params: ArgusRequest) {
    const response = await api.request(params, signal).catch(async (error: unknown) => {
      if (waitedForLimit || !(error instanceof WorkbenchError) || error.code !== "RATE_LIMITED") {
        throw error;
      }
      // 等当前桥接额度窗口过去，在同一分页位置重试一次。
      waitedForLimit = true;
      await waitForEngine(engineRateWindowMs, signal);
      return api.request(params, signal);
    });
    signal.throwIfAborted();
    if (response.status !== "ready") throw new Error("Windows 数据源暂时不可用");
    return response;
  }

  const first = await request(input);
  const data = parseMonitorData(first);
  if (input.command === "connections" && !data.connections) {
    throw new Error("系统监控返回了无效的连接数据");
  }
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
    } else if (input.command === "connections" && data.connections && page.connections) {
      data.connections.rows.push(...page.connections.rows);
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
  key: string;
  refresh: number;
  data: MonitorData;
  moment?: number;
}

function mostRecent(left: MonitorData | undefined, right: MonitorData | undefined) {
  const leftAt = Date.parse(left?.overview?.sampledAt ?? "");
  const rightAt = Date.parse(right?.overview?.sampledAt ?? "");
  return Number.isFinite(rightAt) && (!Number.isFinite(leftAt) || rightAt >= leftAt) ? right : left;
}

export function useMonitor(api: ArgusApi, page: MonitorPage, options: MonitorOptions) {
  const [failure, setFailure] = useState<{ page: MonitorPage; message: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [snapshots, setSnapshots] = useState<Partial<Record<MonitorPage, Snapshot>>>({});
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [connectionsPaused, setConnectionsPaused] = useState(false);
  const [manualConnectionRefresh, setManualConnectionRefresh] = useState(false);
  const [connectionSelection, setConnectionSelection] = useState<{ pid: number } | null>(null);
  const [fallbackDetail, setFallbackDetail] = useState<{
    selection: { pid: number };
    detail: ConnectionDetail;
  }>();
  const connectionPaused = useRef(false);
  const changeConnectionSchedule = useRef<((paused: boolean) => void) | null>(null);
  const savedSnapshot = useRef<Snapshot | undefined>(undefined);
  // 用户在宿主侧栏打开嵌入页时，iframe 还没有键盘焦点。
  const focused = useRef(true);
  // 已切换的页面和新任务也使用同一队列，等待旧引擎任务完成取消。
  const queue = useRef<Promise<void>>(Promise.resolve());
  const key = JSON.stringify(pageRequest(page, options));
  const moment = page === "history" ? options.historyTimestamp : null;
  const livePage = page === "processes" || page === "performance";
  const selectedPid =
    page === "processes"
      ? options.pid
      : page === "connections"
        ? (connectionSelection?.pid ?? null)
        : null;
  const connectionRoundFinished = useCallback(() => setManualConnectionRefresh(false), []);
  const {
    useSession,
    connectionStreams,
    getSession,
    liveVisible,
    snapshot: liveSnapshot,
  } = useRealtimeMonitor(
    api.realtime,
    page === "processes",
    selectedPid,
    page === "connections" && (!connectionsPaused || manualConnectionRefresh),
    connectionRoundFinished,
  );
  const programMetadata = useMemo(
    () =>
      createProgramMetadataSource(api.realtime, getSession, (targets, signal) => {
        const result = queue.current.then(async () => {
          signal.throwIfAborted();
          const deadline = AbortSignal.any([signal, AbortSignal.timeout(programQueryTimeoutMs)]);
          const response = await api.request(
            { command: "program_metadata", targets: [...targets] },
            deadline,
          );
          deadline.throwIfAborted();
          return response.programs;
        });
        queue.current = result.then(
          () => undefined,
          () => undefined,
        );
        return result;
      }),
    [api, getSession],
  );
  const sessionOwnsPage = useSession && (livePage || (page === "connections" && connectionStreams));
  const pausedLivePage = (livePage || page === "connections") && !liveVisible;

  useEffect(() => {
    if (page !== "history") savedSnapshot.current = undefined;
    if (sessionOwnsPage || pausedLivePage) return;
    const input = JSON.parse(key) as ArgusRequest;
    const polls = () => livePage || (page === "connections" && !connectionPaused.current);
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

    function publish(snapshot: Snapshot) {
      setSnapshots((previous) => ({ ...previous, [page]: snapshot }));
    }

    async function load() {
      if (page !== "history") {
        const data = await readWindowsData(api, input, signal);
        signal.throwIfAborted();
        publish({ key, refresh: refreshVersion, data });
        return;
      }

      let base = savedSnapshot.current;
      if (base?.key !== key || base.refresh !== refreshVersion) {
        const data = await readWindowsData(api, input, signal);
        signal.throwIfAborted();
        base = { key, refresh: refreshVersion, data };
        savedSnapshot.current = base;
        publish(base);
      }
      if (moment === null) {
        publish(base);
      } else {
        const details = await readWindowsData(
          api,
          { command: "history_moment", timestamp: moment },
          signal,
        );
        signal.throwIfAborted();
        publish({ ...base, moment, data: { ...base.data, moment: details.moment ?? null } });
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
            if (page === "connections") setManualConnectionRefresh(false);
            if ((page !== "connections" || focused.current) && polls()) {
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
      if (polls() || !hasRun) {
        window.clearTimeout(timer);
        if (pending) resumed = true;
        else run();
      }
    }

    function visibilityChanged() {
      if (visible()) resume();
      else pause();
    }

    if (page === "connections") {
      changeConnectionSchedule.current = (paused) => {
        if (paused) {
          // 暂停只取消自动刷新，允许首次读取和正在读取的快照正常结束。
          if (hasRun) window.clearTimeout(timer);
        } else if (!pending) {
          plan(0);
        }
      };
    }
    plan(0);
    // 连接页的旧式单次查询保留失焦时暂停的行为。
    if (page === "connections") {
      window.addEventListener("blur", pause);
      window.addEventListener("focus", resume);
    }
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      controller.abort();
      if (page === "connections") changeConnectionSchedule.current = null;
      window.clearTimeout(timer);
      window.removeEventListener("blur", pause);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [api, key, livePage, moment, page, pausedLivePage, refreshVersion, sessionOwnsPage]);

  useEffect(() => {
    if (page !== "connections" || !connectionSelection || useSession || !liveVisible) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { pid } = connectionSelection;
    queue.current = queue.current.then(async () => {
      if (signal.aborted) return;
      try {
        const data = await readWindowsData(api, { command: "process", pid }, signal);
        if (!signal.aborted) {
          setFallbackDetail({
            selection: connectionSelection,
            detail:
              data.process?.pid === pid
                ? { pid, status: "ready", details: data.process }
                : { pid, status: "missing" },
          });
        }
      } catch {
        if (!signal.aborted) {
          setFallbackDetail({ selection: connectionSelection, detail: { pid, status: "error" } });
        }
      }
    });
    return () => controller.abort();
  }, [api, connectionSelection, liveVisible, page, useSession]);

  const activeSnapshot = snapshots[page];
  const data = activeSnapshot?.data;
  const currentMoment = activeSnapshot?.moment;
  let visibleData = data;
  const streamData = liveSnapshot?.data;
  if (
    livePage &&
    streamData &&
    (useSession || !data || mostRecent(data, streamData) === streamData)
  ) {
    visibleData =
      page === "processes"
        ? {
            overview: streamData.overview,
            processes: liveSnapshot.lastProcesses ?? data?.processes,
            process: liveSnapshot.pid === selectedPid ? streamData.process : undefined,
          }
        : { overview: streamData.overview };
  }
  if (
    page === "connections" &&
    liveSnapshot?.lastConnections &&
    (sessionOwnsPage || !visibleData)
  ) {
    visibleData = { connections: liveSnapshot.lastConnections };
  }
  if (data?.moment !== undefined && currentMoment !== moment) {
    visibleData = { ...data };
    delete visibleData.moment;
  }
  const liveData = mostRecent(
    mostRecent(snapshots.processes?.data, snapshots.performance?.data),
    streamData,
  );
  let connectionDetail: ConnectionDetail | null = null;
  if (page === "connections" && connectionSelection) {
    const { pid } = connectionSelection;
    if (!useSession && fallbackDetail?.selection === connectionSelection) {
      connectionDetail = fallbackDetail.detail;
    } else if (liveSnapshot?.pid === pid) {
      connectionDetail =
        streamData?.process?.pid === pid
          ? { pid, status: "ready", details: streamData.process }
          : { pid, status: "missing" };
    } else {
      connectionDetail = { pid, status: "loading" };
    }
  }
  return {
    data: visibleData,
    liveData,
    liveVisible,
    programMetadata,
    liveIntervalMs: liveData && liveData === streamData ? 1_000 : intervalMs,
    failure: failure?.page === page && !sessionOwnsPage ? failure.message : null,
    loading: sessionOwnsPage
      ? !visibleData || (page === "connections" && manualConnectionRefresh)
      : loading,
    refresh: () => {
      if (page === "connections" && sessionOwnsPage) setManualConnectionRefresh(true);
      else setRefreshVersion((version) => version + 1);
    },
    connectionsPaused,
    changeConnectionsPaused: (paused: boolean) => {
      if (paused === connectionPaused.current) return;
      connectionPaused.current = paused;
      setConnectionsPaused(paused);
      changeConnectionSchedule.current?.(paused);
    },
    connectionDetail,
    inspectConnectionProcess: (pid: number) => setConnectionSelection({ pid }),
    closeConnectionDetail: () => setConnectionSelection(null),
    leaveConnections: () => {
      setConnectionSelection(null);
      setManualConnectionRefresh(false);
    },
  };
}
