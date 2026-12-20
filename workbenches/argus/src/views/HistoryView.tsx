import { ArrowDown, ChevronRight, Clock3 } from "lucide-react";
import type {
  HistoryMetric,
  HistoryRange,
  HistorySort,
  MonitorData,
  MonitorOptions,
} from "./monitor-data";
import { dateText, memorySize, numberText, percent, rate } from "./readings";
import type { Reading } from "./readings";
import { TrendChart } from "./TrendChart";
import type { ChartGap, ChartPoint } from "./TrendChart";
import { EmptyView } from "./ViewParts";

const ranges: [HistoryRange, string][] = [
  ["1h", "1 小时"],
  ["6h", "6 小时"],
  ["24h", "24 小时"],
  ["7d", "7 天"],
  ["30d", "30 天"],
];
const sorts: [HistorySort, string][] = [
  ["cpu", "平均 CPU"],
  ["cpuPeak", "CPU 峰值"],
  ["memory", "内存峰值"],
  ["disk", "磁盘读写"],
  ["network", "网络总量"],
  ["gpu", "平均 GPU"],
];

const resourceNames: Record<string, string> = {
  cpu: "CPU 利用率",
  cpuPeak: "CPU 峰值",
  cpuKernel: "CPU 内核时间",
  cpuClock: "CPU 频率",
  cpuPower: "CPU 功耗",
  cpuTemp: "CPU 温度",
  cpuVoltage: "CPU 电压",
  cpuTemperature: "CPU 温度",
  memory: "内存",
  memoryTemp: "内存温度",
  memUsed: "已用内存",
  memTotal: "内存总量",
  memAvailable: "可用内存",
  memCommit: "已提交内存",
  memCommitLimit: "内存提交上限",
  memCached: "缓存内存",
  memCompressed: "压缩内存",
  memModified: "已修改内存",
  disk: "磁盘",
  diskRead: "磁盘读取",
  diskWrite: "磁盘写入",
  network: "网络",
  netReceive: "网络接收",
  netSend: "网络发送",
  gpu: "GPU 利用率",
  battery: "电池电量",
  batteryRate: "电池功率",
  batteryVoltage: "电池电压",
  batteryTemp: "电池温度",
  handles: "句柄数",
  processes: "进程数",
  threads: "线程数",
  uptime: "运行时间",
};
const deviceReadings: Record<string, string> = {
  read: "读取速率",
  write: "写入速率",
  active: "活动时间",
  response: "响应时间",
  temp: "温度",
  rx: "接收速率",
  tx: "发送速率",
  receive: "接收速率",
  send: "发送速率",
  util: "利用率",
  usage: "利用率",
  dedicatedUsed: "已用专用显存",
  dedicatedTotal: "专用显存",
  sharedUsed: "已用共享显存",
  sharedTotal: "共享显存",
  clock: "频率",
  power: "功耗",
  hotspot: "热点温度",
  memoryTemp: "显存温度",
  fan: "风扇转速",
};
const units: Record<string, string> = {
  celsius: "°C",
  megahertz: "MHz",
  watts: "W",
  milliwatts: "mW",
  volts: "V",
  milliseconds: "ms",
  rpm: "RPM",
  seconds: "秒",
};

function metricLabel(key: string, metric?: HistoryMetric) {
  const direct = resourceNames[key];
  if (direct) return direct;
  const [category, identity, reading] = key.split(".");
  if (category === "fan") return `风扇转速 · ${metric?.label || identity || ""}`;
  if (reading && deviceReadings[reading]) {
    const device = metric?.label || resourceNames[category ?? ""] || category || "";
    return `${device} · ${deviceReadings[reading]}`;
  }
  return metric?.label ? `${metric.label} · ${key}` : key;
}

function formatReading(value: Reading, unit: string | null | undefined) {
  if (unit === "bytes") return memorySize(value == null ? value : value / 1048576);
  if (unit === "bytesPerSecond") return rate(value == null ? value : value / 1024);
  if (unit === "KiB/s") return rate(value);
  if (unit === "percent" || unit === "%") return percent(value);
  return numberText(value, unit ? ` ${units[unit] ?? unit}` : "");
}

function missingPoints(points: ChartPoint[]): ChartGap[] {
  const gaps: ChartGap[] = [];
  let from: number | undefined;
  for (const [index, point] of points.entries()) {
    if (point.value == null) {
      from ??= index === 0 ? point.at : (point.at + (points[index - 1]?.at ?? point.at)) / 2;
    } else if (from !== undefined) {
      const previous = points[index - 1]?.at ?? point.at;
      gaps.push({ from, to: (previous + point.at) / 2 });
      from = undefined;
    }
  }
  const last = points.at(-1);
  if (from !== undefined && last) gaps.push({ from, to: last.at });
  return gaps;
}

function mergeGaps(gaps: ChartGap[]) {
  const merged: ChartGap[] = [];
  for (const gap of [...gaps].sort((a, b) => a.from - b.from)) {
    const previous = merged.at(-1);
    if (previous && gap.from <= previous.to) previous.to = Math.max(previous.to, gap.to);
    else merged.push({ ...gap });
  }
  return merged;
}

type HistoryViewProps = {
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
};

function HistoryTrend({ data, options, onOptionsChange }: HistoryViewProps) {
  const metrics = data.metrics?.metrics ?? [];
  const defaultMetric = data.metric ?? Object.keys(data.series?.series ?? {})[0] ?? metrics[0]?.key;
  const key = data.metric || options.historyMetric || defaultMetric || "";
  const metric = metrics.find((item) => item.key === key);
  const column = data.series?.series[key];
  const unit = column?.unit ?? metric?.unit;
  const points = (data.series?.at ?? [])
    .map((value, index) => ({
      at: Date.parse(value),
      value: column?.mean[index] ?? null,
    }))
    .filter((point) => Number.isFinite(point.at));
  const from = Date.parse(data.from ?? "");
  const to = Date.parse(data.to ?? "");
  const known = points.filter((point) => point.value != null);
  const knownStart = metric?.first ? Date.parse(metric.first) : known[0]?.at;
  const knownEnd = metric?.last ? Date.parse(metric.last) : known.at(-1)?.at;
  const bucket = data.series?.bucketSeconds;
  const tolerance = Math.max(2000, (bucket ?? 0) * 1000);
  const edges: ChartGap[] = [];
  if ((bucket != null || metric?.first) && knownStart != null && knownStart - from > tolerance) {
    edges.push({ from, to: knownStart });
  }
  if ((bucket != null || metric?.last) && knownEnd != null && to - knownEnd > tolerance) {
    edges.push({ from: knownEnd, to });
  }
  const reportedGaps = [
    ...(data.series?.gaps ?? []),
    ...(data.events?.events?.filter((event) => event.kind === "notRecorded") ?? []),
  ]
    .map((gap) => ({ from: Date.parse(gap.from), to: Date.parse(gap.to) }))
    .filter((gap) => Number.isFinite(gap.from) && Number.isFinite(gap.to) && gap.to > gap.from);
  const gaps = mergeGaps([...reportedGaps, ...missingPoints(points), ...edges]);
  const starts = [...points.map((point) => point.at), ...gaps.map((gap) => gap.from)];
  const ends = [...points.map((point) => point.at), ...gaps.map((gap) => gap.to)];
  const range: [number, number] | undefined =
    Number.isFinite(from) && Number.isFinite(to) && to > from
      ? [from, to]
      : starts.length && ends.length
        ? [Math.min(...starts), Math.max(...ends)]
        : undefined;
  const moment = options.historyTimestamp;
  const index = known.findIndex((point) => point.at === moment);
  const selectMoment = (at: number) => onOptionsChange({ historyTimestamp: at });
  return (
    <section className="monitor-panel monitor-history-trend" aria-label="历史曲线">
      <header className="monitor-panel__header monitor-panel__header--controls">
        <h2>历史曲线</h2>
        <div className="monitor-controls">
          <label>
            <span>指标</span>
            <select
              aria-label="历史指标"
              value={key}
              disabled={!metrics.length}
              onChange={(event) =>
                onOptionsChange({
                  historyMetric: event.currentTarget.value,
                  historyTimestamp: null,
                })
              }
            >
              {!metrics.length && (
                <option value={key}>{key ? metricLabel(key) : "暂无指标"}</option>
              )}
              {key && !metric && metrics.length > 0 && (
                <option value={key}>{metricLabel(key)}</option>
              )}
              {metrics.map((item) => (
                <option key={item.key} value={item.key}>
                  {metricLabel(item.key, item)}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>范围</span>
            <select
              aria-label="历史时间范围"
              value={options.historyRange}
              onChange={(event) =>
                onOptionsChange({
                  historyRange: event.currentTarget.value as HistoryRange,
                  historyTimestamp: null,
                })
              }
            >
              {ranges.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </header>
      <div className="monitor-history-trend__content">
        <TrendChart
          label="历史指标曲线"
          points={points}
          gaps={gaps}
          selected={moment}
          onSelect={selectMoment}
          format={(value) => formatReading(value, unit)}
          maximum={unit === "%" || unit === "percent" ? 100 : undefined}
          {...(range ? { range } : {})}
          tone="teal"
        />
        <div className="monitor-history-navigator">
          <TrendChart
            label="时间范围缩略条"
            navigator
            points={points}
            gaps={gaps}
            selected={moment}
            onSelect={selectMoment}
            {...(range ? { range } : {})}
            tone="teal"
          />
          {known.length > 1 && (
            <input
              aria-label="选择历史采样时刻"
              type="range"
              min={0}
              max={known.length - 1}
              step={1}
              value={index < 0 ? known.length - 1 : index}
              aria-valuetext={dateText(known[index < 0 ? known.length - 1 : index]?.at)}
              onChange={(event) => {
                const point = known[event.currentTarget.valueAsNumber];
                if (point) selectMoment(point.at);
              }}
            />
          )}
        </div>
        <div className="monitor-history-legend">
          <span>
            <i />
            {key ? metricLabel(key, metric) : "已记录读数"}
          </span>
          {gaps.length > 0 && (
            <span>
              <i data-gap />
              未记录时段（{gaps.length} 段）
            </span>
          )}
          {moment != null && (
            <span>
              <Clock3 size={13} aria-hidden />
              {dateText(moment)}
            </span>
          )}
        </div>
      </div>
    </section>
  );
}

function HistoryProcesses({ data, options, onOptionsChange }: HistoryViewProps) {
  const rows = data.processes?.processes ?? [];
  return (
    <section className="monitor-panel monitor-history-processes" aria-label="历史进程">
      <header className="monitor-panel__header monitor-panel__header--controls">
        <div className="monitor-panel__title">
          <h2>区间进程</h2>
          {data.processes?.listed != null && (
            <span className="monitor-count">{data.processes.listed}</span>
          )}
        </div>
        <select
          aria-label="历史进程排序"
          value={options.historySort}
          onChange={(event) =>
            onOptionsChange({ historySort: event.currentTarget.value as HistorySort })
          }
        >
          {sorts.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </header>
      <div className="monitor-table-scroll">
        <table className="monitor-table">
          <thead>
            <tr>
              <th scope="col">名称</th>
              {sorts.map(([value, label]) => (
                <th
                  key={value}
                  scope="col"
                  aria-sort={value === options.historySort ? "descending" : undefined}
                >
                  <button
                    type="button"
                    className="monitor-sort"
                    onClick={() => onOptionsChange({ historySort: value })}
                  >
                    {label}
                    {value === options.historySort && <ArrowDown size={12} aria-hidden />}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={`${row.name}-${row.pid}-${row.startedAt}-${index}`}>
                <th scope="row">{row.name}</th>
                <td>{percent(row.cpuAveragePercent)}</td>
                <td>{percent(row.cpuPeakPercent)}</td>
                <td>{memorySize(row.memoryPeakMiB)}</td>
                <td>
                  {memorySize(
                    row.diskReadMiB == null && row.diskWriteMiB == null
                      ? null
                      : (row.diskReadMiB ?? 0) + (row.diskWriteMiB ?? 0),
                  )}
                </td>
                <td>{memorySize(row.networkMiB)}</td>
                <td>{percent(row.gpuAveragePercent)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && <EmptyView>这个时间范围内暂无进程记录。</EmptyView>}
      </div>
    </section>
  );
}

function HistoryEvents({ data, options, onOptionsChange }: HistoryViewProps) {
  const events = (data.events?.events ?? []).filter((event) => event.kind === "highUsage");
  const moment = data.moment;
  const metrics = Object.entries(moment?.system ?? {}).filter(([, value]) => value != null);
  const preferredOrder = [
    "cpu",
    "memUsed",
    "gpu",
    "diskRead",
    "diskWrite",
    "netReceive",
    "netSend",
  ];
  metrics.sort(([a], [b]) => {
    const priority = (key: string) => preferredOrder.indexOf(key) + 1 || 999;
    return priority(a) - priority(b);
  });
  return (
    <section className="monitor-panel monitor-history-events" aria-label="高占用事件">
      <header className="monitor-panel__header">
        <div className="monitor-panel__title">
          <h2>高占用事件</h2>
          <span className="monitor-count">{events.length}</span>
        </div>
      </header>
      {events.length ? (
        <ul className="monitor-events">
          {events.map((event) => {
            const at = Date.parse(event.peakAt || event.from);
            return (
              <li key={`${event.resource}-${event.from}`}>
                <button
                  type="button"
                  disabled={!Number.isFinite(at)}
                  aria-pressed={at === options.historyTimestamp}
                  onClick={() => onOptionsChange({ historyTimestamp: at })}
                >
                  <span>
                    <strong>{metricLabel(event.resource ?? "高占用")}</strong>
                    <time>{dateText(event.peakAt || event.from)}</time>
                  </span>
                  <span className="monitor-events__reading">
                    <b>{formatReading(event.peak, event.unit)}</b>
                    <ChevronRight size={14} aria-hidden />
                  </span>
                  {event.topProgram && <small>{event.topProgram.name}</small>}
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyView>这个时间范围内暂无高占用事件。</EmptyView>
      )}
      {options.historyTimestamp !== null && (
        <section className="monitor-moment" aria-label="所选时刻的进程">
          <h3>所选时刻</h3>
          <time>{dateText(moment?.at ?? options.historyTimestamp)}</time>
          {moment ? (
            <>
              <dl className="monitor-moment__system">
                {metrics.slice(0, 6).map(([key, value]) => (
                  <div key={key}>
                    <dt>{metricLabel(key)}</dt>
                    <dd>
                      {formatReading(
                        value,
                        data.metrics?.metrics.find((item) => item.key === key)?.unit ??
                          (key === "cpu" || key === "gpu"
                            ? "%"
                            : key === "memUsed"
                              ? "bytes"
                              : undefined),
                      )}
                    </dd>
                  </div>
                ))}
              </dl>
              {moment.processes.length > 0 ? (
                <table className="monitor-table">
                  <thead>
                    <tr>
                      <th scope="col">最忙进程</th>
                      <th scope="col">CPU</th>
                      <th scope="col">内存</th>
                    </tr>
                  </thead>
                  <tbody>
                    {moment.processes.map((process, index) => (
                      <tr key={`${process.name}-${process.pid}-${index}`}>
                        <th scope="row">{process.name}</th>
                        <td>{percent(process.cpuPercent)}</td>
                        <td>{memorySize(process.memoryMiB)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <EmptyView>该时刻没有进程记录。</EmptyView>
              )}
            </>
          ) : (
            <EmptyView>该时刻暂无记录。</EmptyView>
          )}
        </section>
      )}
    </section>
  );
}

export function HistoryView(props: HistoryViewProps) {
  return (
    <section className="monitor-view monitor-history">
      <HistoryTrend {...props} />
      <div className="monitor-history__details">
        <HistoryProcesses {...props} />
        <HistoryEvents {...props} />
      </div>
    </section>
  );
}
