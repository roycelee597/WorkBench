import { ArrowDown, ArrowUp, Layers, List } from "lucide-react";
import type { MonitorData, MonitorOptions, ProcessRow, ProcessSort } from "./monitor-data";
import {
  dateText,
  liveSample,
  memorySize,
  numberText,
  percent,
  processKey,
  rate,
  summaries,
} from "./readings";
import type { LiveSample, Parameter, Reading } from "./readings";
import { livePoints, TrendChart } from "./TrendChart";
import { deviceIcons, EmptyView, Parameters, SearchBox } from "./ViewParts";

const columns: {
  key: ProcessSort;
  header: string;
  value: (row: ProcessRow) => string | Reading;
  format: (row: ProcessRow) => string;
}[] = [
  { key: "name", header: "名称", value: (row) => row.name, format: (row) => row.name },
  {
    key: "pid",
    header: "PID",
    value: (row) => row.pid,
    format: (row) => row.pid?.toString() ?? "—",
  },
  {
    key: "cpu",
    header: "CPU",
    value: (row) => row.cpuPercent,
    format: (row) => percent(row.cpuPercent),
  },
  {
    key: "memory",
    header: "内存",
    value: (row) => row.memoryMiB,
    format: (row) => memorySize(row.memoryMiB),
  },
  {
    key: "diskRead",
    header: "磁盘读取",
    value: (row) => row.diskReadKiBps,
    format: (row) => rate(row.diskReadKiBps),
  },
  {
    key: "diskWrite",
    header: "磁盘写入",
    value: (row) => row.diskWriteKiBps,
    format: (row) => rate(row.diskWriteKiBps),
  },
  {
    key: "network",
    header: "网络",
    value: (row) => row.networkKiBps,
    format: (row) => rate(row.networkKiBps),
  },
  {
    key: "gpu",
    header: "GPU",
    value: (row) => row.gpuPercent,
    format: (row) => percent(row.gpuPercent),
  },
];

const sortText = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });

function matchesProcess(row: ProcessRow, value: string) {
  if (/^\d+$/.test(value)) return row.pid === Number(value);
  return (
    !value ||
    row.name.toLocaleLowerCase().includes(value) ||
    row.description?.toLocaleLowerCase().includes(value)
  );
}

function sortedProcesses(rows: ProcessRow[], options: MonitorOptions) {
  const column = columns.find((item) => item.key === options.processSort);
  if (!column) return rows;
  return [...rows].sort((left, right) => {
    const a = column.value(left);
    const b = column.value(right);
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    const comparison =
      typeof a === "number" && typeof b === "number"
        ? a - b
        : sortText.compare(String(a), String(b));
    return options.processDirection === "ascending" ? comparison : -comparison;
  });
}

interface ProcessesViewProps {
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
  samples: LiveSample[];
}

function SummaryCards({ data, samples }: Pick<ProcessesViewProps, "data" | "samples">) {
  const latest = liveSample(data, false);
  return (
    <div className="monitor-summary" aria-label="实时资源摘要">
      {summaries.map(({ id, name, tone, format, maximum }) => {
        const Glyph = deviceIcons[id];
        const sampleKey = id === "cpu" || id === "memory" ? id : `summary-${id}`;
        return (
          <section key={id} className="monitor-summary__card" data-tone={tone} aria-label={name}>
            <span className="monitor-summary__label">
              <Glyph size={15} aria-hidden />
              {name}
            </span>
            <strong>{format(latest?.values[sampleKey])}</strong>
            <TrendChart
              label={`${name}最近曲线`}
              points={livePoints(samples, sampleKey)}
              tone={tone}
              maximum={maximum}
              mini
            />
          </section>
        );
      })}
    </div>
  );
}

function ProcessDetailCard({
  data,
  options,
  samples,
}: Omit<ProcessesViewProps, "onOptionsChange">) {
  const detail = data.process?.pid === options.pid ? data.process : undefined;
  const numberOrEmpty = (value: Reading, format = numberText) =>
    value == null ? undefined : format(value);
  const summary = data.processes?.processes?.find((row) => row.pid === options.pid);
  const name = detail?.name ?? summary?.name;
  const cpu = detail?.cpuPercent ?? summary?.cpuPercent;
  const memory = detail?.privateMemoryMiB ?? summary?.memoryMiB;
  const key =
    options.pid == null ? "" : processKey(options.pid, detail?.startedAt ?? summary?.startedAt);
  const parameters: Parameter[] = [
    ["PID", options.pid?.toString()],
    ["启动时间", detail?.startedAt ? dateText(detail.startedAt) : undefined],
    [
      "父进程",
      detail?.parent
        ? `${detail.parent.name}${detail.parent.pid == null ? "" : ` · ${detail.parent.pid}`}`
        : undefined,
    ],
    [
      "子进程",
      detail?.children?.count == null
        ? undefined
        : `${detail.children.count} 个${detail.children.names?.length ? ` · ${detail.children.names.join("、")}` : ""}`,
    ],
    ["优先级", numberOrEmpty(detail?.basePriority)],
    ["线程数", numberOrEmpty(detail?.threads)],
    ["句柄数", numberOrEmpty(detail?.handles)],
    ["GPU", numberOrEmpty(detail?.gpuPercent ?? summary?.gpuPercent, percent)],
    ["GPU 引擎", detail?.gpuEngine ?? undefined],
    ["专用显存", numberOrEmpty(detail?.gpuDedicatedMiB ?? summary?.gpuMemoryMiB, memorySize)],
    ["共享显存", numberOrEmpty(detail?.gpuSharedMiB, memorySize)],
  ];
  return (
    <aside className="monitor-panel monitor-process-detail" aria-label="进程详情">
      <header className="monitor-panel__header">
        <h2>进程详情</h2>
      </header>
      {options.pid === null ? (
        <EmptyView>选择一个进程查看详情。</EmptyView>
      ) : name ? (
        <div className="monitor-process-detail__content">
          <div className="monitor-process-name">
            <strong>{name}</strong>
            {detail?.description && detail.description !== name && (
              <span>{detail.description}</span>
            )}
          </div>
          <div className="monitor-process-detail__charts">
            <div>
              <span>
                CPU <b>{percent(cpu)}</b>
              </span>
              <TrendChart
                label="进程 CPU 最近曲线"
                points={livePoints(samples, `${key}/cpu`)}
                tone="teal"
                maximum={100}
                mini
              />
            </div>
            <div>
              <span>
                内存 <b>{memorySize(memory)}</b>
              </span>
              <TrendChart
                label="进程内存最近曲线"
                points={livePoints(samples, `${key}/memory`)}
                tone="blue"
                mini
              />
            </div>
          </div>
          <Parameters items={parameters} />
        </div>
      ) : (
        <EmptyView>所选进程暂无详情，可能已退出。</EmptyView>
      )}
    </aside>
  );
}

export function ProcessesView({ data, options, onOptionsChange, samples }: ProcessesViewProps) {
  const search = options.processSearch.trim().toLocaleLowerCase();
  const showGroups = options.grouped && !/^\d+$/.test(search);
  const rows = (showGroups ? data.processes?.programs : data.processes?.processes) ?? [];
  const visible = sortedProcesses(
    rows.filter((row) => matchesProcess(row, search)),
    options,
  );
  const unavailableNetwork = data.overview?.perProcessNetwork === false;
  const matching = showGroups ? data.processes?.groups : data.processes?.matched;
  return (
    <section className="monitor-view monitor-processes">
      <SummaryCards data={data} samples={samples} />
      <div className="monitor-processes__layout">
        <section className="monitor-panel monitor-process-list" aria-label="进程列表">
          <header className="monitor-panel__header monitor-panel__header--controls">
            <div className="monitor-panel__title">
              <h2>进程列表</h2>
              {matching != null && <span className="monitor-count">{numberText(matching)}</span>}
            </div>
            <div className="monitor-controls">
              <SearchBox
                label="搜索名称或 PID"
                value={options.processSearch}
                onChange={(value) => onOptionsChange({ processSearch: value })}
              />
              <div className="monitor-segments" aria-label="进程显示方式">
                <button
                  type="button"
                  aria-pressed={!options.grouped}
                  onClick={() => onOptionsChange({ grouped: false })}
                >
                  <List size={14} aria-hidden />
                  按进程
                </button>
                <button
                  type="button"
                  aria-pressed={options.grouped}
                  onClick={() => onOptionsChange({ grouped: true })}
                >
                  <Layers size={14} aria-hidden />
                  按程序分组
                </button>
              </div>
            </div>
          </header>
          <div className="monitor-table-scroll">
            <table className="monitor-table monitor-process-table">
              <thead>
                <tr>
                  {columns.map((column) => {
                    const active = column.key === options.processSort;
                    const isAscending = options.processDirection === "ascending";
                    const Icon = isAscending ? ArrowUp : ArrowDown;
                    return (
                      <th
                        key={column.key}
                        scope="col"
                        aria-sort={active ? options.processDirection : undefined}
                      >
                        <button
                          className="monitor-sort"
                          type="button"
                          onClick={() =>
                            onOptionsChange({
                              processSort: column.key,
                              processDirection: active
                                ? isAscending
                                  ? "descending"
                                  : "ascending"
                                : column.key === "name" || column.key === "pid"
                                  ? "ascending"
                                  : "descending",
                            })
                          }
                        >
                          {column.header}
                          {active && <Icon size={12} aria-hidden />}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visible.map((row) => (
                  <tr
                    key={row.pid ?? row.name}
                    data-selected={row.pid != null && options.pid === row.pid}
                  >
                    <th scope="row">
                      <button
                        type="button"
                        className="monitor-process-row"
                        aria-label={
                          row.processes == null ? undefined : `${row.name} ${row.processes} 个进程`
                        }
                        aria-pressed={row.pid == null ? undefined : options.pid === row.pid}
                        onClick={() =>
                          row.pid == null
                            ? onOptionsChange({
                                grouped: false,
                                processSearch: row.name,
                                pid: null,
                              })
                            : onOptionsChange({ pid: row.pid })
                        }
                      >
                        <span>{row.name}</span>
                        {row.processes != null && <small> {row.processes} 个进程</small>}
                      </button>
                    </th>
                    {columns.slice(1).map((column) => (
                      <td key={column.key}>
                        {column.key === "network" && unavailableNetwork ? "—" : column.format(row)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            {!visible.length && (
              <EmptyView>{search ? "没有匹配的进程。" : "暂无进程数据。"}</EmptyView>
            )}
          </div>
          {(unavailableNetwork || (matching != null && rows.length < matching)) && (
            <p className="monitor-table-note">
              {matching != null &&
                rows.length < matching &&
                `已加载 ${rows.length} / ${matching} 条，搜索可查找其他条目。`}
              {unavailableNetwork && "Argus 未采集逐进程网络流量，网络列显示「—」。"}
            </p>
          )}
        </section>
        <ProcessDetailCard data={data} options={options} samples={samples} />
      </div>
    </section>
  );
}
