import { z } from "zod";

export type MonitorPage =
  "processes" | "performance" | "history" | "connections" | "services" | "startup";
export const processViews = ["applications", "tree", "list", "distribution"] as const;
export type ProcessView = (typeof processViews)[number];
export const defaultProcessColumns = [
  "name",
  "pid",
  "cpu",
  "memory",
  "diskRead",
  "diskWrite",
  "io",
  "gpu",
  "network",
  "threads",
  "handles",
] as const;
export const processColumns = [
  ...defaultProcessColumns,
  "type",
  "imageName",
  "parentPid",
  "description",
  "companyName",
  "fileVersion",
  "imagePath",
  "startedAt",
  "uptime",
  "architecture",
] as const;
export type ProcessColumn = (typeof processColumns)[number];
export type ProcessSort = ProcessColumn;
export const processTypes = ["application", "background", "windows"] as const;
export type ProcessType = (typeof processTypes)[number];
export type HistorySort = "cpu" | "cpuPeak" | "memory" | "gpu";
export type HistoryRange = "1h" | "6h" | "24h" | "7d" | "30d";
export type ServiceState =
  | "all"
  | "running"
  | "stopped"
  | "startPending"
  | "stopPending"
  | "continuePending"
  | "pausePending"
  | "paused";

export interface ProcessPreferences {
  processView: ProcessView;
  processColumns: ProcessColumn[];
  hideWindowsProcesses: boolean;
}

export const defaultProcessPreferences: ProcessPreferences = {
  processView: "applications",
  processColumns: [...defaultProcessColumns],
  hideWindowsProcesses: false,
};

export interface MonitorOptions extends ProcessPreferences {
  processSort: ProcessSort;
  processDirection: "ascending" | "descending";
  processSearch: string;
  pid: number | null;
  processStartedAt: string | null;
  historyMetric: string;
  historyRange: HistoryRange;
  historySort: HistorySort;
  historyTimestamp: number | null;
  serviceSearch: string;
  serviceState: ServiceState;
}

export const initialMonitorOptions: MonitorOptions = {
  ...defaultProcessPreferences,
  processSort: "cpu",
  processDirection: "descending",
  processSearch: "",
  pid: null,
  processStartedAt: null,
  historyMetric: "",
  historyRange: "1h",
  historySort: "cpu",
  historyTimestamp: null,
  serviceSearch: "",
  serviceState: "all",
};

const number = z.number().nullish();
const string = z.string().nullish();
const flag = z.boolean().nullish();

const usage = z.object({
  name: z.string(),
  pid: number,
  cpuPercent: number,
  memoryMiB: number,
  diskReadKiBps: number,
  diskWriteKiBps: number,
  networkKiBps: number,
  gpuPercent: number,
  gpuMemoryMiB: number,
});
const processRows = usage.extend({
  description: string,
  parentPid: number,
  path: string,
  processes: number,
  startedAt: string,
  programKey: string,
  processType: z.enum(processTypes).nullish(),
  applicationPid: number,
  webviewOwnerPid: number,
  threadCount: number,
  handleCount: number,
  ioBytesPerSecond: number,
  windows: z
    .array(z.object({ id: z.string().max(64), title: z.string().max(1024) }))
    .max(128)
    .nullish(),
});
const historyRows = z.object({
  name: z.string(),
  pid: number,
  startedAt: string,
  cpuAveragePercent: number,
  cpuPeakPercent: number,
  memoryPeakMiB: number,
  gpuAveragePercent: number,
});
const process = usage.extend({
  sampledAt: string,
  description: string,
  startedAt: string,
  parentPid: number,
  path: string,
  user: string,
  parent: z.object({ pid: number, name: z.string() }).nullish(),
  children: z.object({ count: number, names: z.array(z.string()).nullish() }).nullish(),
  basePriority: number,
  threads: number,
  handles: number,
  privateMemoryMiB: number,
  workingSetMiB: number,
  commitMiB: number,
  ioReadKiBps: number,
  ioWriteKiBps: number,
  gpuEngine: string,
  gpuDedicatedMiB: number,
  gpuSharedMiB: number,
});

const cpu = z.object({
  name: string,
  cores: number,
  logicalProcessors: number,
  usagePercent: number,
  kernelPercent: number,
  busiestLogicalProcessorPercent: number,
  logicalProcessorPercents: z.array(z.number().nullable()).nullish(),
  clockMHz: number,
  packageCelsius: number,
  packageWatts: number,
  thermalThrottling: flag,
});
const memory = z.object({
  totalMiB: number,
  usedMiB: number,
  availableMiB: number,
  usedPercent: number,
  committedMiB: number,
  commitLimitMiB: number,
  cachedMiB: number,
  hottestModuleCelsius: number,
});
const disk = z.object({
  id: string,
  index: number,
  model: string,
  volumes: z.array(z.string()).nullish(),
  ssd: flag,
  sizeGiB: number,
  activePercent: number,
  readKiBps: number,
  writeKiBps: number,
  responseMs: number,
  celsius: number,
});
const network = z.object({
  id: string,
  name: string,
  description: string,
  linkMbps: number,
  receiveKiBps: number,
  sendKiBps: number,
});
const gpu = z.object({
  id: string,
  name: string,
  usagePercent: number,
  dedicatedUsedMiB: number,
  dedicatedTotalMiB: number,
  sharedUsedMiB: number,
  celsius: number,
  hotspotCelsius: number,
  memoryCelsius: number,
  watts: number,
});
const battery = z.object({ percent: number, state: string, pluggedIn: flag });
const overview = z.object({
  sampledAt: string,
  cpu: cpu.nullish(),
  memory: memory.nullish(),
  disks: z.array(disk).nullish(),
  networkAdapters: z.array(network).nullish(),
  gpus: z.array(gpu).nullish(),
  batteries: z.array(battery).nullish(),
  perProcessNetwork: flag,
});

const metric = z.object({
  key: z.string(),
  label: string,
  unit: string,
  group: string,
  device: string,
  first: string,
  last: string,
});
const column = z.object({
  unit: string,
  mean: z.array(z.number().nullable()),
  max: z.array(z.number().nullable()).optional(),
});
const gap = z.object({ from: z.string(), to: z.string() });
const event = gap.extend({
  kind: z.string(),
  resource: string,
  peak: number,
  unit: string,
  peakAt: string,
  topProgram: z.object({ name: z.string(), sharePercent: number }).nullish(),
});
const historySeries = z.object({
  bucketSeconds: number,
  at: z.array(z.string()),
  series: z.record(z.string(), column),
  gaps: z.array(gap).optional(),
});
const service = z.object({
  name: z.string(),
  displayName: string,
  state: string,
  startType: string,
  pid: number,
  description: string,
});
const connectionPort = z.number().int().min(0).max(65_535);
const connection = z.object({
  protocol: z.enum(["tcp4", "tcp6", "udp4", "udp6"]),
  localAddress: z.string().min(1),
  localPort: connectionPort,
  remoteAddress: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
  remotePort: connectionPort.nullish().transform((value) => value ?? null),
  state: z.string().min(1),
  pid: z.number().int().min(0).max(0xffffffff),
  startedAt: string,
  programKey: string,
  processName: z
    .string()
    .nullish()
    .transform((value) => value ?? null),
});
const startup = z.object({
  id: string,
  name: z.string(),
  publisher: string,
  location: string,
  enabled: flag,
  command: string,
  programKey: string,
});

const monitorData = z.object({
  from: string.catch(undefined),
  to: string.catch(undefined),
  metric: string.catch(undefined),
  overview: overview.nullish().catch(undefined),
  process: process.nullish().catch(undefined),
  processes: z
    .object({
      matched: number,
      groups: number,
      listed: number,
      processes: z.array(processRows.and(historyRows)).optional().catch(undefined),
      programs: z.array(processRows).optional().catch(undefined),
    })
    .nullish()
    .catch(undefined),
  metrics: z
    .object({ metrics: z.array(metric) })
    .nullish()
    .catch(undefined),
  series: historySeries.nullish().catch(undefined),
  events: z
    .object({ events: z.array(event) })
    .nullish()
    .catch(undefined),
  moment: z
    .object({
      at: z.string(),
      system: z.record(z.string(), z.number().nullable()).optional(),
      processes: z.array(usage),
    })
    .nullish()
    .catch(undefined),
  connections: z
    .object({ rows: z.array(connection) })
    .optional()
    .catch(undefined),
  services: z
    .object({ total: number, running: number, matched: number, services: z.array(service) })
    .nullish()
    .catch(undefined),
  startup: z
    .object({ items: z.array(startup) })
    .nullish()
    .catch(undefined),
});

export type MonitorData = z.infer<typeof monitorData>;
export type Overview = z.infer<typeof overview>;
export type ProcessRow = z.infer<typeof processRows>;
export type ProcessDetail = z.infer<typeof process>;
export type ConnectionRow = z.infer<typeof connection>;
export type ConnectionDetail =
  | { pid: number; status: "loading" | "missing" | "error" }
  | { pid: number; status: "ready"; details: ProcessDetail };
export type HistoryMetric = z.infer<typeof metric>;
export type HistorySeries = z.infer<typeof historySeries>;

export function parseMonitorData(value: unknown): MonitorData {
  const parsed = monitorData.safeParse(value);
  return parsed.success ? parsed.data : {};
}
