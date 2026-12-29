import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { WorkbenchError } from "@workbench/sdk";
import { z } from "zod";
import type { ArgusRealtimeApi, MonitorSessionOptions } from "./api";
import { parseMonitorData, type MonitorData } from "./views/monitor-data";

const silenceTimeoutMs = 5_000;
const restartDelayMs = 1_000;
const maximumRestarts = 1;
const rowPages = 1_024;
const pid = z.number().int().min(0).max(0xffffffff);
const sequence = z.number().int().nonnegative();
const object = z.record(z.string(), z.unknown());

const frameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("sample"),
    seq: sequence,
    sampledAt: z.number().int().min(0).max(8.64e15),
    overview: object,
    processesRequested: z.boolean(),
    pid: pid.nullable(),
    process: object.nullable(),
    processPages: z.number().int().min(0).max(rowPages),
    connectionsRequested: z.boolean().optional(),
    connectionPages: z.number().int().min(0).max(rowPages).default(0),
  }),
  z.object({
    type: z.literal("processes"),
    seq: sequence,
    index: z
      .number()
      .int()
      .min(0)
      .max(rowPages - 1),
    rows: z.array(object),
  }),
  z.object({
    type: z.literal("connections"),
    seq: sequence,
    index: z
      .number()
      .int()
      .min(0)
      .max(rowPages - 1),
    rows: z.array(object),
  }),
  z.object({ type: z.literal("ended") }),
]);

type Header = Extract<z.infer<typeof frameSchema>, { type: "sample" }>;

interface PendingRound {
  header: Header;
  processes: RowPages;
  connections: RowPages;
}

type RowPages = Map<number, Record<string, unknown>[]>;

interface Snapshot {
  pid: number | null;
  data: MonitorData;
  lastProcesses: MonitorData["processes"];
  lastConnections: MonitorData["connections"];
}

function collect(count: number, pages: RowPages) {
  return Array.from({ length: count }, (_, index) => pages.get(index) ?? []).flat();
}

function complete(round: PendingRound) {
  return (
    round.processes.size === round.header.processPages &&
    round.connections.size === round.header.connectionPages
  );
}

function decodeRound(round: PendingRound): MonitorData | null {
  const { header } = round;
  const processes = collect(header.processPages, round.processes);
  const sampledAt = new Date(header.sampledAt).toISOString();
  const data = parseMonitorData({
    overview: { ...header.overview, sampledAt },
    process: header.process,
    ...(header.processesRequested && {
      processes: { listed: processes.length, matched: processes.length, processes },
    }),
    ...(header.connectionsRequested && {
      connections: { rows: collect(header.connectionPages, round.connections) },
    }),
  });
  if (!data.overview || (header.processesRequested && !data.processes?.processes)) return null;
  if (header.connectionsRequested && !data.connections) return null;
  if (header.process && data.process?.pid !== header.pid) return null;
  return data;
}

function sameOptions(left: MonitorSessionOptions | undefined, right: MonitorSessionOptions) {
  return (
    left?.processes === right.processes &&
    left.pid === right.pid &&
    Boolean(left.connections) === Boolean(right.connections)
  );
}

function selection(processes: boolean, pid: number | null, connections: boolean) {
  return { processes, pid, ...(connections && { connections: true }) };
}

function documentVisible() {
  return document.visibilityState !== "hidden";
}

function subscribeDocumentVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

export function useRealtimeMonitor(
  api: ArgusRealtimeApi | undefined,
  processes: boolean,
  selectedPid: number | null,
  connections: boolean,
  onConnections: () => void,
) {
  const [phase, setPhase] = useState<"connecting" | "active" | "fallback">(
    api ? "connecting" : "fallback",
  );
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [connectionStreams, setConnectionStreams] = useState(true);
  const [windowVisible, setWindowVisible] = useState(true);
  const visibleDocument = useSyncExternalStore(subscribeDocumentVisibility, documentVisible);
  const options = useRef(selection(processes, selectedPid, connections));
  const connectionListener = useRef(onConnections);
  const activeSession = useRef<string | undefined>(undefined);
  const getSession = useCallback(() => activeSession.current, []);
  const configure = useRef<(() => void) | null>(null);
  const requests = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    options.current = selection(processes, selectedPid, connections);
    connectionListener.current = onConnections;
    configure.current?.();
  }, [processes, selectedPid, connections, onConnections]);

  useEffect(() => {
    if (!api) return;
    const transport = api;
    let disposed = false;
    let visible = false;
    let hostVisible = true;
    let accepting = false;
    let configuring = false;
    let epoch = 0;
    let restarts = 0;
    let unsupported = false;
    let canReadConnections = true;
    let sessionId: string | undefined;
    let applied: MonitorSessionOptions | undefined;
    let lastSequence = -1;
    let pending: PendingRound | undefined;
    let silenceTimer: number | undefined;
    let recoveryTimer: number | undefined;

    function send(selection: MonitorSessionOptions | null, valid = () => true) {
      const request = requests.current.then(() =>
        valid() ? transport.configure(selection) : null,
      );
      requests.current = request.then(
        () => undefined,
        () => undefined,
      );
      return request;
    }

    function stop() {
      const shouldStop = accepting || configuring || sessionId !== undefined;
      epoch += 1;
      accepting = false;
      configuring = false;
      sessionId = undefined;
      activeSession.current = undefined;
      applied = undefined;
      lastSequence = -1;
      pending = undefined;
      window.clearTimeout(silenceTimer);
      window.clearTimeout(recoveryTimer);
      if (shouldStop) void send(null).catch(() => undefined);
    }

    function unavailable(permanent = false) {
      if (disposed || !visible || !accepting) return;
      stop();
      setPhase("fallback");
      unsupported ||= permanent;
      if (unsupported || restarts >= maximumRestarts) return;
      restarts += 1;
      recoveryTimer = window.setTimeout(() => {
        if (!disposed && visible) start();
      }, restartDelayMs);
    }

    function expectRound() {
      window.clearTimeout(silenceTimer);
      silenceTimer = window.setTimeout(() => unavailable(), silenceTimeoutMs);
    }

    function update() {
      if (disposed || !visible || !accepting || configuring) return;
      const { processes, pid, connections } = options.current;
      const desired = selection(processes, pid, canReadConnections && connections === true);
      if (sameOptions(applied, desired)) return;
      const currentEpoch = epoch;
      configuring = true;
      void send(desired, () => currentEpoch === epoch).then(
        (result) => {
          if (currentEpoch !== epoch) return;
          configuring = false;
          if (!result?.sessionId) {
            unavailable();
            return;
          }
          if (sessionId !== result.sessionId) {
            sessionId = result.sessionId;
            activeSession.current = result.sessionId;
            lastSequence = -1;
            pending = undefined;
          }
          applied = desired;
          update();
        },
        (error: unknown) => {
          if (currentEpoch !== epoch) return;
          configuring = false;
          if (
            desired.connections &&
            error instanceof WorkbenchError &&
            error.code === "INVALID_REQUEST"
          ) {
            disableConnectionStream();
            return;
          }
          unavailable(
            error instanceof WorkbenchError &&
              (error.code === "INVALID_REQUEST" || error.code === "PERMISSION_DENIED"),
          );
        },
      );
    }

    function disableConnectionStream() {
      canReadConnections = false;
      setConnectionStreams(false);
      update();
    }

    function start() {
      accepting = true;
      expectRound();
      update();
    }

    function visibilityChanged() {
      const next = hostVisible && documentVisible();
      if (next === visible) return;
      visible = next;
      if (!visible) {
        stop();
      } else if (!unsupported) {
        restarts = 0;
        start();
      }
    }

    function publish(round: PendingRound) {
      const data = decodeRound(round);
      if (!data) return;
      expectRound();
      setPhase("active");
      const connections = options.current.connections && data.connections;
      setSnapshot((previous) => ({
        pid: round.header.pid,
        data,
        lastProcesses: data.processes ?? previous?.lastProcesses,
        lastConnections: connections || previous?.lastConnections,
      }));
      if (connections) connectionListener.current();
    }

    const unsubscribe = transport.subscribe((event) => {
      if (!accepting || !visible || event.sessionId !== sessionId) return;
      const parsed = frameSchema.safeParse(event.frame);
      if (!parsed.success) return;
      const frame = parsed.data;
      switch (frame.type) {
        case "ended":
          unavailable();
          break;
        case "sample": {
          if (
            frame.seq <= lastSequence ||
            (!frame.processesRequested && frame.processPages > 0) ||
            (!frame.connectionsRequested && frame.connectionPages > 0)
          )
            return;
          if (
            canReadConnections &&
            applied?.connections &&
            frame.connectionsRequested === undefined
          ) {
            disableConnectionStream();
          }
          lastSequence = frame.seq;
          const round: PendingRound = {
            header: frame,
            processes: new Map(),
            connections: new Map(),
          };
          if (complete(round)) {
            pending = undefined;
            publish(round);
          } else pending = round;
          break;
        }
        case "processes":
        case "connections": {
          if (!pending || frame.seq !== pending.header.seq) return;
          const pages = pending[frame.type];
          const count =
            frame.type === "processes"
              ? pending.header.processPages
              : pending.header.connectionPages;
          if (frame.index >= count || pages.has(frame.index)) return;
          pages.set(frame.index, frame.rows);
          if (complete(pending)) {
            const ready = pending;
            pending = undefined;
            publish(ready);
          }
          break;
        }
      }
    });
    const unsubscribeVisibility = transport.subscribeVisibility?.((next) => {
      hostVisible = next;
      setWindowVisible(next);
      visibilityChanged();
    });
    configure.current = update;
    document.addEventListener("visibilitychange", visibilityChanged);
    visibilityChanged();
    return () => {
      disposed = true;
      configure.current = null;
      document.removeEventListener("visibilitychange", visibilityChanged);
      unsubscribe();
      unsubscribeVisibility?.();
      stop();
    };
  }, [api]);

  return {
    useSession: api !== undefined && phase !== "fallback",
    connectionStreams,
    getSession,
    liveVisible: visibleDocument && (api === undefined || windowVisible),
    snapshot,
  };
}
