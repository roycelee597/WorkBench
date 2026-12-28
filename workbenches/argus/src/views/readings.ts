import type { MonitorData, Overview } from "./monitor-data";

export type Reading = number | null | undefined;
export type Tone = "teal" | "blue" | "amber" | "green" | "violet" | "pink";
export type Parameter = [name: string, value: string | undefined];
export interface Device {
  id: string;
  kind: "cpu" | "memory" | "disk" | "network" | "gpu" | "battery";
  heading: string;
  name: string | undefined;
  value: Reading;
  format: (value: Reading) => string;
  maximum: number | undefined;
  tone: Tone;
  parameters: Parameter[];
}

const decimal = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const clock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const preciseClock = new Intl.DateTimeFormat("zh-CN", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

export function numberText(value: Reading, unit = "") {
  return value == null ? "—" : `${decimal.format(value)}${unit}`;
}

export function percent(value: Reading) {
  return numberText(value, "%");
}

export function memorySize(value: Reading) {
  return value != null && Math.abs(value) >= 1024
    ? numberText(value / 1024, " GiB")
    : numberText(value, " MiB");
}

export function rate(value: Reading) {
  return value != null && Math.abs(value) >= 1024
    ? numberText(value / 1024, " MiB/s")
    : numberText(value, " KiB/s");
}

export function dateText(value: string | number | undefined | null) {
  const timestamp = typeof value === "number" ? value : Date.parse(value ?? "");
  return Number.isFinite(timestamp) ? date.format(timestamp) : "—";
}

export function clockText(value: number, showDate = false, showSeconds = false) {
  if (showDate) return dateText(value).slice(0, -3);
  return (showSeconds ? preciseClock : clock).format(value);
}

function parameter(label: string, value: Reading, format = numberText): Parameter {
  return [label, value == null ? undefined : format(value)];
}

function sum(values: Reading[]): Reading {
  const available = values.filter((value): value is number => value != null);
  return available.length ? available.reduce((total, value) => total + value, 0) : undefined;
}

function max(values: Reading[]): Reading {
  const available = values.filter((value): value is number => value != null);
  return available.length ? Math.max(...available) : undefined;
}

export const benchmarkTone = {
  cpu: "teal",
  memory: "violet",
  disk: "amber",
  network: "green",
  gpu: "pink",
  battery: "blue",
} as const;

const batteryState: Record<string, string> = {
  charging: "充电中",
  discharging: "放电中",
  full: "已充满",
  idle: "待机",
};

export function devices(overview: Overview | undefined | null): Device[] {
  if (!overview) return [];
  const { cpu, memory } = overview;
  const items: Device[] = [];
  if (cpu)
    items.push({
      id: "cpu",
      kind: "cpu",
      heading: "CPU",
      name: cpu.name ?? undefined,
      value: cpu.usagePercent,
      format: percent,
      maximum: 100,
      tone: benchmarkTone.cpu,
      parameters: [
        parameter("利用率", cpu.usagePercent, percent),
        parameter("频率", cpu.clockMHz, (value) => numberText(value, " MHz")),
        parameter("封装温度", cpu.packageCelsius, (value) => numberText(value, " °C")),
        parameter("封装功耗", cpu.packageWatts, (value) => numberText(value, " W")),
        parameter("内核时间", cpu.kernelPercent, percent),
        parameter("最忙逻辑处理器", cpu.busiestLogicalProcessorPercent, percent),
        parameter("核心数", cpu.cores),
        parameter("逻辑处理器数", cpu.logicalProcessors),
        [
          "温度降频",
          cpu.thermalThrottling == null ? undefined : cpu.thermalThrottling ? "是" : "否",
        ],
      ],
    });
  if (memory)
    items.push({
      id: "memory",
      kind: "memory",
      heading: "内存",
      name: memory.totalMiB == null ? undefined : memorySize(memory.totalMiB),
      value: memory.usedPercent,
      format: percent,
      maximum: 100,
      tone: benchmarkTone.memory,
      parameters: [
        parameter("已用", memory.usedMiB, memorySize),
        parameter("可用", memory.availableMiB, memorySize),
        parameter("已提交", memory.committedMiB, memorySize),
        parameter("提交上限", memory.commitLimitMiB, memorySize),
        parameter("缓存", memory.cachedMiB, memorySize),
        parameter("总容量", memory.totalMiB, memorySize),
        parameter("最高温度", memory.hottestModuleCelsius, (value) => numberText(value, " °C")),
      ],
    });
  overview.disks?.forEach((disk, index) => {
    items.push({
      id: `disk-${disk.id ?? disk.index ?? index}`,
      kind: "disk",
      heading: `磁盘 ${disk.index ?? index}`,
      name: disk.model ?? undefined,
      value: disk.activePercent,
      format: percent,
      maximum: 100,
      tone: benchmarkTone.disk,
      parameters: [
        parameter("活动时间", disk.activePercent, percent),
        parameter("读取", disk.readKiBps, rate),
        parameter("写入", disk.writeKiBps, rate),
        parameter("响应时间", disk.responseMs, (value) => numberText(value, " ms")),
        parameter("容量", disk.sizeGiB, (value) => numberText(value, " GiB")),
        parameter("温度", disk.celsius, (value) => numberText(value, " °C")),
        ["分区", disk.volumes?.join("、") || undefined],
        ["介质", disk.ssd == null ? undefined : disk.ssd ? "固态硬盘" : "机械硬盘"],
      ],
    });
  });
  overview.networkAdapters?.forEach((adapter, index) => {
    items.push({
      id: `network-${adapter.id ?? adapter.name ?? index}`,
      kind: "network",
      heading: "网络",
      name: adapter.name ?? adapter.description ?? undefined,
      value: sum([adapter.receiveKiBps, adapter.sendKiBps]),
      format: rate,
      maximum: undefined,
      tone: benchmarkTone.network,
      parameters: [
        parameter("接收", adapter.receiveKiBps, rate),
        parameter("发送", adapter.sendKiBps, rate),
        parameter("链路速度", adapter.linkMbps, (value) => numberText(value, " Mbps")),
        ["适配器", adapter.description ?? undefined],
      ],
    });
  });
  overview.gpus?.forEach((gpu, index) => {
    items.push({
      id: `gpu-${gpu.id ?? `${index}-${gpu.name ?? ""}`}`,
      kind: "gpu",
      heading: `GPU ${index}`,
      name: gpu.name ?? undefined,
      value: gpu.usagePercent,
      format: percent,
      maximum: 100,
      tone: benchmarkTone.gpu,
      parameters: [
        parameter("利用率", gpu.usagePercent, percent),
        parameter("已用专用显存", gpu.dedicatedUsedMiB, memorySize),
        parameter("专用显存总量", gpu.dedicatedTotalMiB, memorySize),
        parameter("已用共享显存", gpu.sharedUsedMiB, memorySize),
        parameter("温度", gpu.celsius, (value) => numberText(value, " °C")),
        parameter("热点温度", gpu.hotspotCelsius, (value) => numberText(value, " °C")),
        parameter("显存温度", gpu.memoryCelsius, (value) => numberText(value, " °C")),
        parameter("功耗", gpu.watts, (value) => numberText(value, " W")),
      ],
    });
  });
  overview.batteries?.forEach((battery, index) => {
    items.push({
      id: `battery-${index}`,
      kind: "battery",
      heading: overview.batteries?.length === 1 ? "电池" : `电池 ${index + 1}`,
      name: undefined,
      value: battery.percent,
      format: percent,
      maximum: 100,
      tone: benchmarkTone.battery,
      parameters: [
        parameter("剩余电量", battery.percent, percent),
        ["状态", battery.state ? batteryState[battery.state] : undefined],
        ["电源已接入", battery.pluggedIn == null ? undefined : battery.pluggedIn ? "是" : "否"],
      ],
    });
  });
  return items;
}

export const summaries: {
  id: "cpu" | "memory" | "disk" | "network" | "gpu";
  name: string;
  tone: Tone;
  format: (reading: Reading) => string;
  maximum?: number;
}[] = [
  { id: "cpu", name: "CPU", tone: benchmarkTone.cpu, format: percent, maximum: 100 },
  { id: "memory", name: "内存", tone: benchmarkTone.memory, format: percent, maximum: 100 },
  { id: "disk", name: "磁盘", tone: benchmarkTone.disk, format: rate },
  { id: "network", name: "网络", tone: benchmarkTone.network, format: rate },
  { id: "gpu", name: "GPU", tone: benchmarkTone.gpu, format: percent, maximum: 100 },
];

export interface LiveSample {
  timestamp: number;
  intervalMs: number;
  values: Record<string, Reading>;
}

export function liveSample(
  data: MonitorData,
  includeProcess: boolean,
  intervalMs = 3_000,
): LiveSample | null {
  const { overview, process } = data;
  const timestamp = Date.parse(overview?.sampledAt ?? "");
  if (!overview || !Number.isFinite(timestamp)) return null;
  const values: Record<string, Reading> = Object.fromEntries(
    devices(overview).map((item) => [item.id, item.value]),
  );
  values["summary-disk"] = sum(
    overview.disks?.flatMap((item) => [item.readKiBps, item.writeKiBps]) ?? [],
  );
  values["summary-network"] = sum(
    overview.networkAdapters?.flatMap((item) => [item.receiveKiBps, item.sendKiBps]) ?? [],
  );
  values["summary-gpu"] = max(overview.gpus?.map((item) => item.usagePercent) ?? []);
  overview.cpu?.logicalProcessorPercents?.forEach((usage, index) => {
    values[logicalProcessorKey(index)] = usage;
  });
  if (includeProcess) {
    for (const row of data.processes?.processes ?? []) {
      if (row.pid == null) continue;
      const key = processKey(row.pid, row.startedAt);
      values[`${key}/cpu`] = row.cpuPercent;
      values[`${key}/memory`] = row.memoryMiB;
    }
    if (process?.pid != null) {
      const key = processKey(process.pid, process.startedAt);
      values[`${key}/cpu`] = process.cpuPercent ?? values[`${key}/cpu`];
      values[`${key}/memory`] =
        process.privateMemoryMiB ?? process.memoryMiB ?? values[`${key}/memory`];
    }
  }
  return { timestamp, intervalMs, values };
}

export function logicalProcessorKey(index: number) {
  return `cpu-logical-${index}`;
}

export function processKey(pid: number, startedAt: string | undefined | null) {
  return `process-${pid}-${startedAt ?? ""}`;
}
