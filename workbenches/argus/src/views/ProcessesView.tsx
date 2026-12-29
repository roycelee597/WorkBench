import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Layers,
  List,
  ListTree,
} from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  processProgram,
  ProgramIcon,
  useProgramInfo,
  useVisiblePrograms,
} from "../program-metadata";
import type { MonitorData, MonitorOptions, ProcessRow, ProcessSort } from "./monitor-data";
import { ProcessDetailCard } from "./ProcessDetailCard";
import {
  groupProcessRows,
  matchesProcess,
  processRowKey,
  stabilizeProcessOrder,
  visibleProcessTree,
} from "./process-list";
import type { ProcessDisplayRow, ProcessListItem } from "./process-list";
import { liveSample, memorySize, numberText, percent, rate, summaries } from "./readings";
import type { LiveSample, Reading } from "./readings";
import { LiveTrendChart } from "./LiveTrendChart";
import { deviceIcons, EmptyView, SearchBox } from "./ViewParts";
import { useVirtualRows, VirtualSpacer } from "./virtual-table";
import "./list-views.css";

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
const emptyProcesses: ProcessRow[] = [];
const processViews = [
  { id: "list", name: "按进程", icon: List },
  { id: "groups", name: "按程序分组", icon: Layers },
  { id: "tree", name: "进程树", icon: ListTree },
] as const;

function sortedProcesses(
  rows: ProcessDisplayRow[],
  sort: ProcessSort,
  direction: MonitorOptions["processDirection"],
  label: (row: ProcessDisplayRow) => string,
) {
  const column = columns.find((item) => item.key === sort);
  if (!column) return rows;
  return [...rows].sort((left, right) => {
    const a = sort === "name" ? label(left) : column.value(left);
    const b = sort === "name" ? label(right) : column.value(right);
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    const comparison =
      typeof a === "number" && typeof b === "number"
        ? a - b
        : sortText.compare(String(a), String(b));
    return direction === "ascending" ? comparison : -comparison;
  });
}

const kernelNames = new Set([
  "[system process]",
  "system",
  "system idle process",
  "system interrupts",
  "secure system",
  "registry",
  "memory compression",
]);

function fallbackIcon(row: ProcessRow) {
  const name = row.name.toLocaleLowerCase();
  if (name === "svchost.exe" || name === "svchost") return "service";
  if (!row.path && (row.pid === 0 || row.pid === 4 || kernelNames.has(name))) return "kernel";
  return "application";
}

function candidateFor(row: ProcessDisplayRow) {
  return processProgram(row.representative ?? row);
}

const itemKey = ({ row }: ProcessListItem) => processRowKey(row);

interface ProcessesViewProps {
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
  samples: readonly LiveSample[];
}

function isSelected(row: ProcessRow, options: MonitorOptions) {
  return (
    row.pid != null &&
    row.pid === options.pid &&
    (options.processStartedAt == null ||
      row.startedAt == null ||
      row.startedAt === options.processStartedAt)
  );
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
            <LiveTrendChart
              label={`${name}最近曲线`}
              samples={samples}
              reading={sampleKey}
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

export function ProcessesView({ data, options, onOptionsChange, samples }: ProcessesViewProps) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [sortRevision, setSortRevision] = useState(0);
  const [programSelection, setProgramSelection] = useState<string | null>(null);
  const hover = useRef(false);
  const pauseLabel = useRef<HTMLSpanElement>(null);
  const lastOrder = useRef<{ scope: string; keys: string[]; changed: boolean }>(null);
  const programInfo = useProgramInfo();
  const search = options.processSearch.trim().toLocaleLowerCase();
  const showGroups = options.processView === "groups" && !/^\d+$/.test(search);
  const showTree = options.processView === "tree";
  const processes = data.processes?.processes ?? emptyProcesses;
  const programs = useMemo(() => groupProcessRows(processes), [processes]);
  const currentRows = showGroups ? programs : processes;
  const nameOf = useCallback(
    (row: ProcessDisplayRow) =>
      programInfo(candidateFor(row))?.description || row.description || row.name,
    [programInfo],
  );
  const { processSort, processDirection, processView } = options;
  const orderScope = `${processView}:${showGroups}:${processSort}:${processDirection}`;
  const sorted = useMemo(
    () => sortedProcesses(currentRows, processSort, processDirection, nameOf),
    [currentRows, processSort, processDirection, nameOf],
  );
  // 按已提交的顺序保留旧行，新行按本轮排序插入，同时保留本轮读数。
  const rows = useMemo(() => {
    const previous = lastOrder.current;
    return hover.current && previous?.scope === orderScope
      ? stabilizeProcessOrder(previous.keys, sorted)
      : sorted;
  }, [orderScope, sortRevision, sorted]);
  useLayoutEffect(() => {
    lastOrder.current = {
      scope: orderScope,
      keys: rows.map(processRowKey),
      changed: rows !== sorted && rows.some((row, index) => row !== sorted[index]),
    };
  }, [orderScope, rows, sorted]);
  const visible: ProcessListItem[] = useMemo(
    () =>
      showTree
        ? visibleProcessTree(rows, search, expandedKeys, nameOf)
        : rows
            .filter((row) => matchesProcess(row, search, nameOf))
            .map((row) => ({ row, depth: 0 })),
    [showTree, rows, search, expandedKeys, nameOf],
  );
  const selectedProcess = useMemo(
    () => processes.find((row) => isSelected(row, options)),
    [processes, options],
  );
  const selectedKey = showGroups
    ? programSelection
    : selectedProcess
      ? processRowKey(selectedProcess)
      : null;
  const selectRow = useCallback(
    ({ row }: ProcessListItem) => {
      if (row.pid == null) {
        setProgramSelection(processRowKey(row));
      } else {
        onOptionsChange({ pid: row.pid, processStartedAt: row.startedAt ?? null });
      }
    },
    [onOptionsChange],
  );
  const virtual = useVirtualRows(visible, itemKey, selectedKey, selectRow);
  useVisiblePrograms(virtual.visible.map(({ row }) => candidateFor(row.row)));
  const unavailableNetwork = data.overview?.perProcessNetwork === false;

  function setHover(next: boolean) {
    if (hover.current === next) return;
    hover.current = next;
    if (pauseLabel.current) pauseLabel.current.hidden = !next;
    // 没有排序变化时，移动指针只改变提示和 CSS 高亮。
    if (!next && lastOrder.current?.changed) setSortRevision((revision) => revision + 1);
  }

  function toggle(key: string) {
    setExpandedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  return (
    <section className="monitor-view monitor-processes">
      <SummaryCards data={data} samples={samples} />
      <div className="monitor-processes__layout">
        <section className="monitor-panel monitor-process-list" aria-label="进程列表">
          <header className="monitor-panel__header monitor-panel__header--controls">
            <div className="monitor-panel__title">
              <h2>进程列表</h2>
              <span className="monitor-count" aria-label={showGroups ? "程序总数" : "进程总数"}>
                {numberText(rows.length)}
              </span>
              <span className="monitor-process-order-status" role="status" ref={pauseLabel} hidden>
                排序已暂停
              </span>
            </div>
            <div className="monitor-controls">
              <SearchBox
                label="搜索名称或 PID"
                value={options.processSearch}
                onChange={(value) => onOptionsChange({ processSearch: value })}
              />
              <div className="monitor-segments" aria-label="进程显示方式">
                {processViews.map(({ id, name, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={options.processView === id}
                    onClick={() => onOptionsChange({ processView: id })}
                  >
                    <Icon size={14} aria-hidden />
                    {name}
                  </button>
                ))}
              </div>
            </div>
          </header>
          <div
            className="monitor-table-scroll"
            {...virtual.scrollProps}
            role="region"
            aria-label="进程表格"
            onPointerEnter={() => setHover(true)}
            onPointerLeave={() => setHover(false)}
          >
            <table
              className="monitor-table monitor-virtual-table monitor-process-table"
              aria-rowcount={visible.length + 1}
            >
              <colgroup>
                <col className="monitor-process-column-name" />
                <col className="monitor-process-column-pid" />
                <col className="monitor-process-column-percent" />
                <col className="monitor-process-column-storage" span={3} />
                <col className="monitor-process-column-network" />
                <col className="monitor-process-column-percent" />
              </colgroup>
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
                <VirtualSpacer height={virtual.before} colSpan={columns.length} />
                {virtual.rows.map(({ row: item, key, index }) => {
                  const { row, depth, expandable, expanded } = item;
                  const name = nameOf(row);
                  const selected = key === selectedKey;
                  const Chevron = expanded ? ChevronDown : ChevronRight;
                  return (
                    <tr
                      key={key}
                      data-selected={selected}
                      data-virtual-row=""
                      aria-selected={selected}
                      aria-rowindex={index + 2}
                    >
                      <th scope="row">
                        <div
                          className="monitor-process-cell"
                          style={
                            showTree ? { paddingInlineStart: Math.min(depth, 7) * 12 } : undefined
                          }
                        >
                          {expandable ? (
                            <button
                              className="monitor-tree-toggle"
                              type="button"
                              aria-label={`${expanded ? "折叠" : "展开"} ${row.name}`}
                              aria-expanded={expanded}
                              disabled={Boolean(search)}
                              onClick={() => toggle(key)}
                            >
                              <Chevron size={13} aria-hidden />
                            </button>
                          ) : showTree ? (
                            <span className="monitor-tree-toggle" aria-hidden />
                          ) : null}
                          <button
                            type="button"
                            className="monitor-process-row"
                            title={name === row.name ? name : `${name} · ${row.name}`}
                            aria-label={
                              row.processes == null
                                ? name === row.name
                                  ? undefined
                                  : `${name}（${row.name}）`
                                : `${name} ${row.processes} 个进程`
                            }
                            aria-pressed={row.pid == null ? undefined : selected}
                            onClick={() =>
                              row.pid == null
                                ? onOptionsChange({
                                    processView: "list",
                                    processSearch: row.name,
                                    pid: null,
                                    processStartedAt: null,
                                  })
                                : selectRow(item)
                            }
                          >
                            <ProgramIcon
                              info={programInfo(candidateFor(row))}
                              fallback={fallbackIcon(row.representative ?? row)}
                            />
                            <span>{name}</span>
                            {name !== row.name && (
                              <small className="monitor-process-filename">{row.name}</small>
                            )}
                            {row.processes != null && <small> {row.processes} 个进程</small>}
                          </button>
                        </div>
                      </th>
                      {columns.slice(1).map((column) => {
                        const value = column.format(row);
                        return (
                          <td key={column.key} title={value}>
                            {value}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                <VirtualSpacer height={virtual.after} colSpan={columns.length} />
              </tbody>
            </table>
            {!visible.length && (
              <EmptyView>{search ? "没有匹配的进程。" : "暂无进程数据。"}</EmptyView>
            )}
          </div>
          {unavailableNetwork && (
            <p className="monitor-table-note">暂无逐进程网络读数，网络列显示「—」。</p>
          )}
        </section>
        <ProcessDetailCard
          pid={options.pid}
          detail={data.process && isSelected(data.process, options) ? data.process : undefined}
          summary={selectedProcess}
          samples={samples}
        />
      </div>
    </section>
  );
}
