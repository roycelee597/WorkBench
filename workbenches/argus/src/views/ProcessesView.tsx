import { Button, Dialog } from "@workbench/ui";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Columns3,
  EyeOff,
  LayoutGrid,
  Layers,
  List,
  ListTree,
  Square,
} from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import {
  processProgram,
  ProgramIcon,
  useProgramInfo,
  useVisiblePrograms,
} from "../program-metadata";
import { defaultProcessColumns } from "./monitor-data";
import type { MonitorData, MonitorOptions, ProcessColumn, ProcessRow } from "./monitor-data";
import {
  formatProcessCell,
  orderProcessRows,
  processColumns,
  processRepresentative,
} from "./process-columns";
import { ProcessDetailCard } from "./ProcessDetailCard";
import { ProcessDistribution } from "./ProcessDistribution";
import {
  categoryLabels,
  filterApplications,
  groupProcessRows,
  indexProcesses,
  isKernelProcess,
  matchesProcess,
  processCategory,
  processItem,
  processRowKey,
  stabilizeProcessOrder,
  visibleApplications,
  visibleProcessTree,
  webViewOwner,
} from "./process-list";
import type { ProcessApplication, ProcessListItem } from "./process-list";
import { liveSample, numberText, summaries } from "./readings";
import type { LiveSample } from "./readings";
import { LiveTrendChart } from "./LiveTrendChart";
import { deviceIcons, EmptyView, SearchBox } from "./ViewParts";
import { useVirtualRows, VirtualSpacer } from "./virtual-table";
import "./list-views.css";
import "./process-views.css";

const emptyProcesses: readonly ProcessRow[] = [];
const processViews = [
  { id: "applications", name: "按应用", icon: Layers },
  { id: "tree", name: "进程树", icon: ListTree },
  { id: "list", name: "列表", icon: List },
  { id: "distribution", name: "分布", icon: LayoutGrid },
] as const;
const itemKey = ({ key }: ProcessListItem) => key;
const applicationKey = ({ key }: ProcessApplication) => key;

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

function fallbackIcon(row: ProcessRow) {
  if (/^svchost(?:\.exe)?$/iu.test(row.name)) return "service";
  return !row.path && isKernelProcess(row) ? "kernel" : "application";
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

function useProcessOrder<T>(
  sorted: readonly T[],
  keyOf: (row: T) => string,
  scope: string,
  hover: RefObject<boolean>,
  revision: number,
  enabled: boolean,
) {
  const lastOrder = useRef<{ scope: string; rows: readonly T[]; changed: boolean }>(null);
  const rows = useMemo(() => {
    const previous = lastOrder.current;
    return enabled && hover.current && previous?.scope === scope
      ? stabilizeProcessOrder(previous.rows.map(keyOf), sorted, keyOf)
      : sorted;
  }, [hover, keyOf, scope, revision, sorted, enabled]);

  useLayoutEffect(() => {
    lastOrder.current = enabled ? { scope, rows, changed: rows !== sorted } : null;
  }, [rows, scope, sorted, enabled]);
  return { rows, lastOrder };
}

interface ProcessColumnPickerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selected: ReadonlySet<ProcessColumn>;
  onChange: (keys: ProcessColumn[]) => void;
}

function ProcessColumnPicker({ open, onOpenChange, selected, onChange }: ProcessColumnPickerProps) {
  function toggle(key: ProcessColumn, checked: boolean) {
    onChange(
      processColumns
        .filter((column) => (column.key === key ? checked : selected.has(column.key)))
        .map((column) => column.key),
    );
  }
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title="列设置"
      description="选择进程表格中显示的列。名称列始终显示。"
      footer={
        <>
          <Button variant="outline" onClick={() => onChange([...defaultProcessColumns])}>
            恢复默认
          </Button>
          <Button onClick={() => onOpenChange(false)}>完成</Button>
        </>
      }
    >
      <div className="monitor-process-column-picker">
        {processColumns.map(({ key, label }) => (
          <label key={key}>
            <input
              type="checkbox"
              disabled={key === "name"}
              checked={selected.has(key)}
              onChange={(event) => toggle(key, event.currentTarget.checked)}
            />
            {label}
          </label>
        ))}
      </div>
    </Dialog>
  );
}

interface ProcessTableProps {
  rows: readonly ProcessListItem[];
  columns: typeof processColumns;
  activeKey: string | null;
  sort: ProcessColumn;
  direction: MonitorOptions["processDirection"];
  diskAvailable: boolean;
  onSortChange: (sort: ProcessColumn, direction: MonitorOptions["processDirection"]) => void;
  onSelect: (item: ProcessListItem) => void;
  onColumns: () => void;
  onHover: (hover: boolean) => void;
  programsFor: (item: ProcessListItem) => ReturnType<typeof processProgram>[];
  renderItem: (item: ProcessListItem, index: number) => ReactNode;
  empty: string | null;
}

function ProcessTable({
  rows,
  columns,
  activeKey,
  sort,
  direction,
  diskAvailable,
  onSortChange,
  onSelect,
  onColumns,
  onHover,
  programsFor,
  renderItem,
  empty,
}: ProcessTableProps) {
  const virtual = useVirtualRows(rows, itemKey, activeKey, onSelect);
  useVisiblePrograms(virtual.visible.flatMap(({ row }) => programsFor(row)));
  return (
    <div
      className="monitor-table-scroll"
      {...virtual.scrollProps}
      role="region"
      aria-label="进程表格"
      onPointerEnter={() => onHover(true)}
      onPointerLeave={() => onHover(false)}
    >
      <table
        className="monitor-table monitor-virtual-table monitor-process-table"
        style={{ minWidth: columns.reduce((width, column) => width + column.width, 0) }}
        aria-rowcount={rows.length + 1}
      >
        <colgroup>
          {columns.map(({ key, width }) => (
            <col key={key} style={{ width }} />
          ))}
        </colgroup>
        <thead
          onContextMenu={(event) => {
            event.preventDefault();
            onColumns();
          }}
        >
          <tr>
            {columns.map((column) => {
              const active = column.key === sort;
              const isAscending = direction === "ascending";
              const Icon = isAscending ? ArrowUp : ArrowDown;
              const hint =
                column.key === "io"
                  ? "每秒总 I/O，包含磁盘、网络和其他读写"
                  : !diskAvailable && (column.key === "diskRead" || column.key === "diskWrite")
                    ? "需要开启增强数据"
                    : undefined;
              const nextDirection = active
                ? isAscending
                  ? "descending"
                  : "ascending"
                : column.ascending
                  ? "ascending"
                  : "descending";
              return (
                <th
                  key={column.key}
                  scope="col"
                  aria-sort={active ? direction : undefined}
                  title={hint}
                >
                  <button
                    className="monitor-sort"
                    type="button"
                    onClick={() => onSortChange(column.key, nextDirection)}
                  >
                    {column.label}
                    {active && <Icon size={12} aria-hidden />}
                  </button>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          <VirtualSpacer height={virtual.before} colSpan={columns.length} />
          {virtual.rows.map(({ row, index }) => renderItem(row, index))}
          <VirtualSpacer height={virtual.after} colSpan={columns.length} />
        </tbody>
      </table>
      {empty && <EmptyView>{empty}</EmptyView>}
    </div>
  );
}

export function ProcessesView({ data, options, onOptionsChange, samples }: ProcessesViewProps) {
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set());
  const [expandedApps, setExpandedApps] = useState<Set<string>>(() => new Set());
  const [collapsedCategories, setCollapsedCategories] = useState<Set<string>>(() => new Set());
  const [sortRevision, setSortRevision] = useState(0);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [columnPickerOpen, setColumnPickerOpen] = useState(false);
  const hover = useRef(false);
  const pauseLabel = useRef<HTMLSpanElement>(null);
  const programInfo = useProgramInfo();
  const {
    processSort,
    processDirection,
    processView,
    processColumns: enabled,
    hideWindowsProcesses,
  } = options;
  const showApps = processView === "applications";
  const showDistribution = processView === "distribution";
  const showTree = processView === "tree";
  const search = options.processSearch.trim().toLowerCase();
  const processes = data.processes?.processes ?? emptyProcesses;
  const included = useMemo(
    () =>
      hideWindowsProcesses
        ? processes.filter((row) => processCategory(row) !== "windows")
        : processes,
    [processes, hideWindowsProcesses],
  );
  const byPid = useMemo(() => indexProcesses(included), [included]);
  const infoFor = useCallback((row: ProcessRow) => programInfo(processProgram(row)), [programInfo]);
  const nameOf = useCallback(
    (row: ProcessRow) => infoFor(row)?.description || row.description || row.name,
    [infoFor],
  );
  const ownerName = useCallback(
    (row: ProcessRow) => {
      const owner = webViewOwner(row, byPid);
      return owner ? nameOf(owner) : undefined;
    },
    [byPid, nameOf],
  );
  const overviewTime = Date.parse(data.overview?.sampledAt ?? "");
  const sampledAt = Number.isFinite(overviewTime)
    ? overviewTime
    : (samples.at(-1)?.timestamp ?? NaN);
  const columnContext = useMemo(
    () => ({ nameOf, infoFor, sampledAt }),
    [nameOf, infoFor, sampledAt],
  );
  const selectedColumns = useMemo(() => new Set<ProcessColumn>(["name", ...enabled]), [enabled]);
  const columns = useMemo(
    () => processColumns.filter(({ key }) => selectedColumns.has(key)),
    [selectedColumns],
  );
  const scope = `${processView}:${processSort}:${processDirection}:${hideWindowsProcesses}`;
  const orderMembers = !showDistribution && (!showApps || expandedApps.size > 0 || Boolean(search));
  const sorted = useMemo(
    () =>
      orderMembers
        ? orderProcessRows(included, processSort, processDirection, columnContext)
        : included,
    [included, processSort, processDirection, columnContext, orderMembers],
  );
  const processOrder = useProcessOrder(
    sorted,
    processRowKey,
    scope,
    hover,
    sortRevision,
    orderMembers,
  );
  const sortedApps = useMemo(() => {
    if (!showApps && !showDistribution) return [];
    const applications = groupProcessRows(processOrder.rows, byPid);
    return showDistribution
      ? applications
      : orderProcessRows(applications, processSort, processDirection, columnContext);
  }, [
    showApps,
    showDistribution,
    processOrder.rows,
    byPid,
    processSort,
    processDirection,
    columnContext,
  ]);
  const appOrder = useProcessOrder(
    sortedApps,
    applicationKey,
    scope,
    hover,
    sortRevision,
    showApps,
  );
  const applications = useMemo(
    () => filterApplications(appOrder.rows, search, nameOf, ownerName),
    [appOrder.rows, search, nameOf, ownerName],
  );
  const tableRows = useMemo(() => {
    if (showDistribution) return [];
    if (showApps) {
      return visibleApplications(
        applications,
        expandedApps,
        collapsedCategories,
        search,
        hideWindowsProcesses,
      );
    }
    if (showTree)
      return visibleProcessTree(processOrder.rows, search, expandedKeys, nameOf, ownerName);
    const matched = search
      ? processOrder.rows.filter(
          (row) =>
            matchesProcess(row, search, nameOf) || ownerName(row)?.toLowerCase().includes(search),
        )
      : processOrder.rows;
    return matched.map((row) => processItem(row));
  }, [
    showDistribution,
    showApps,
    applications,
    expandedKeys,
    expandedApps,
    collapsedCategories,
    search,
    hideWindowsProcesses,
    showTree,
    processOrder.rows,
    nameOf,
    ownerName,
  ]);
  const distributionApps = useMemo(
    () =>
      showDistribution
        ? applications.map((app) => ({
            key: app.key,
            label: nameOf(app.representative),
            category: app.category,
            processCount: app.processes,
            cpu: app.cpuPercent ?? null,
            memory: app.memoryMiB ?? null,
            program: processProgram(app.representative),
          }))
        : [],
    [applications, showDistribution, nameOf],
  );

  const selected = options.pid == null ? undefined : byPid.get(options.pid);
  const selectedProcess = selected && isSelected(selected, options) ? selected : undefined;
  const selectedApp = selectedProcess
    ? applications.find((app) => app.members.includes(selectedProcess))
    : undefined;
  const markedKey = tableRows.some(({ key }) => key === activeKey)
    ? activeKey
    : selectedProcess
      ? (selectedApp?.key ?? processRowKey(selectedProcess))
      : null;

  function selectProcess(row: ProcessRow) {
    if (row.pid != null) onOptionsChange({ pid: row.pid, processStartedAt: row.startedAt ?? null });
  }

  function selectRow(item: ProcessListItem) {
    setActiveKey(item.key);
    if (item.kind === "process" || item.kind === "application") {
      selectProcess(processRepresentative(item.row));
    }
  }

  function programsFor(item: ProcessListItem) {
    if (item.kind !== "process" && item.kind !== "application") return [];
    const root = processRepresentative(item.row);
    const owner = item.kind === "process" ? webViewOwner(root, byPid) : undefined;
    return owner ? [processProgram(root), processProgram(owner)] : [processProgram(root)];
  }

  function setHover(next: boolean) {
    if (hover.current === next) return;
    hover.current = next;
    if (pauseLabel.current) pauseLabel.current.hidden = !next;
    // 没有排序变化时，移动指针只改变提示和 CSS 高亮。
    if (!next && (processOrder.lastOrder.current?.changed || appOrder.lastOrder.current?.changed)) {
      setSortRevision((revision) => revision + 1);
    }
  }

  function toggle(key: string, setKeys = setExpandedKeys) {
    setKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function updateColumns(keys: ProcessColumn[]) {
    const nextSort = keys.includes(processSort)
      ? processSort
      : keys.includes("cpu")
        ? "cpu"
        : "name";
    onOptionsChange({
      processColumns: keys,
      ...(nextSort !== processSort && {
        processSort: nextSort,
        processDirection: nextSort === "name" ? "ascending" : "descending",
      }),
    });
  }

  function renderItem(item: ProcessListItem, index: number) {
    const selected = item.key === markedKey;
    const rowProps = {
      "data-selected": selected,
      "data-virtual-row": "",
      "data-row-kind": item.kind,
      "aria-selected": selected,
      "aria-rowindex": index + 2,
    };
    if (item.kind === "category") {
      const Chevron = item.expanded ? ChevronDown : ChevronRight;
      return (
        <tr
          key={item.key}
          {...rowProps}
          data-process-type={item.category}
          className="monitor-process-category"
        >
          <th scope="row" colSpan={columns.length}>
            <button
              className="monitor-process-category__toggle"
              type="button"
              aria-label={`${item.expanded ? "折叠" : "展开"} ${categoryLabels[item.category]}`}
              aria-describedby={`${item.key}-count`}
              aria-expanded={item.expanded}
              onClick={() => toggle(item.key, setCollapsedCategories)}
              disabled={Boolean(search)}
            >
              <Chevron size={14} aria-hidden />
              {categoryLabels[item.category]}
              <span className="monitor-count" id={`${item.key}-count`}>
                {numberText(item.count)}
              </span>
            </button>
          </th>
        </tr>
      );
    }
    if (item.kind === "window") {
      return (
        <tr key={item.key} {...rowProps} className="monitor-process-window">
          <th scope="row" colSpan={columns.length}>
            <span className="monitor-process-window__title" title={item.title}>
              <Square size={13} aria-hidden />
              <span>{item.title}</span>
            </span>
          </th>
        </tr>
      );
    }
    const { row, depth, expanded } = item;
    const representative = processRepresentative(row);
    const name = nameOf(representative);
    const owner = item.kind === "process" ? webViewOwner(representative, byPid) : undefined;
    const ownerLabel = owner ? `所属应用 ${nameOf(owner)}` : null;
    const suffix = name !== row.name ? row.name : null;
    const groupSuffix = item.kind === "application" ? `${item.row.processes} 个进程` : null;
    const secondary = [suffix, ownerLabel, groupSuffix].filter(Boolean).join(" · ");
    const expandable = item.kind === "application" || (item.kind === "process" && item.expandable);
    const Chevron = expanded ? ChevronDown : ChevronRight;
    return (
      <tr key={item.key} {...rowProps} data-process-type={processCategory(row)}>
        <th scope="row">
          <div
            className="monitor-process-cell"
            style={{ paddingInlineStart: Math.min(depth, 7) * 12 }}
          >
            {expandable ? (
              <button
                className="monitor-tree-toggle"
                type="button"
                aria-label={`${expanded ? "折叠" : "展开"} ${row.name}`}
                aria-expanded={expanded}
                disabled={Boolean(search)}
                onClick={() =>
                  toggle(item.key, item.kind === "application" ? setExpandedApps : setExpandedKeys)
                }
              >
                <Chevron size={13} aria-hidden />
              </button>
            ) : showTree ? (
              <span className="monitor-tree-toggle" aria-hidden />
            ) : null}
            <button
              type="button"
              className="monitor-process-row"
              title={secondary ? `${name} · ${secondary}` : name}
              aria-label={`${suffix ? `${name}（${suffix}）` : name}${ownerLabel ? ` · ${ownerLabel}` : ""}${groupSuffix ? ` ${groupSuffix}` : ""}`}
              aria-pressed={selected}
              onClick={() => selectRow(item)}
            >
              <ProgramIcon
                info={infoFor(owner ?? representative)}
                fallback={fallbackIcon(owner ?? representative)}
              />
              <span>{name}</span>
              {secondary && <small className="monitor-process-filename">{secondary}</small>}
            </button>
          </div>
        </th>
        {columns.slice(1).map((column) => {
          const value = formatProcessCell(column, row, columnContext);
          return (
            <td key={column.key} title={value}>
              {value}
            </td>
          );
        })}
      </tr>
    );
  }

  return (
    <section className="monitor-view monitor-processes">
      <SummaryCards data={data} samples={samples} />
      <div className="monitor-processes__layout">
        <section className="monitor-panel monitor-process-list" aria-label="进程列表">
          <header className="monitor-panel__header monitor-panel__header--controls">
            <div className="monitor-panel__title">
              <h2>进程列表</h2>
              <span
                className="monitor-count"
                aria-label={showApps || showDistribution ? "程序总数" : "进程总数"}
              >
                {numberText(showApps || showDistribution ? applications.length : included.length)}
              </span>
              {!showDistribution && (
                <span
                  className="monitor-process-order-status"
                  role="status"
                  ref={pauseLabel}
                  hidden
                >
                  排序已暂停
                </span>
              )}
            </div>
            <div className="monitor-controls monitor-process-controls">
              <SearchBox
                label="搜索名称、PID 或窗口标题"
                value={options.processSearch}
                onChange={(value) => onOptionsChange({ processSearch: value })}
              />
              <div className="monitor-segments" role="group" aria-label="进程显示方式">
                {processViews.map(({ id, name, icon: Icon }) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={processView === id}
                    onClick={() => {
                      setHover(false);
                      setActiveKey(null);
                      onOptionsChange({ processView: id });
                    }}
                  >
                    <Icon size={14} aria-hidden />
                    {name}
                  </button>
                ))}
              </div>
              <div className="monitor-process-actions">
                <Button
                  variant="outline"
                  size="sm"
                  role="switch"
                  aria-checked={hideWindowsProcesses}
                  onClick={() =>
                    onOptionsChange({
                      hideWindowsProcesses: !hideWindowsProcesses,
                      ...(!hideWindowsProcesses &&
                      selectedProcess &&
                      processCategory(selectedProcess) === "windows"
                        ? { pid: null, processStartedAt: null }
                        : {}),
                    })
                  }
                >
                  <EyeOff size={14} aria-hidden />
                  隐藏系统进程
                </Button>
                {!showDistribution && (
                  <Button
                    variant="outline"
                    size="sm"
                    aria-haspopup="dialog"
                    onClick={() => setColumnPickerOpen(true)}
                  >
                    <Columns3 size={14} aria-hidden />列
                  </Button>
                )}
              </div>
            </div>
          </header>
          {showDistribution ? (
            <ProcessDistribution
              apps={distributionApps}
              selectedKey={selectedApp?.key ?? null}
              onSelect={(key) => {
                const app = applications.find((entry) => entry.key === key);
                if (app) selectProcess(app.representative);
              }}
            />
          ) : (
            <>
              <ProcessTable
                rows={tableRows}
                columns={columns}
                activeKey={markedKey}
                sort={processSort}
                direction={processDirection}
                diskAvailable={processes.some(
                  (row) => row.diskReadKiBps != null || row.diskWriteKiBps != null,
                )}
                onSortChange={(sort, direction) =>
                  onOptionsChange({ processSort: sort, processDirection: direction })
                }
                onSelect={selectRow}
                onColumns={() => setColumnPickerOpen(true)}
                onHover={setHover}
                programsFor={programsFor}
                renderItem={renderItem}
                empty={
                  !tableRows.length || (showApps && !applications.length)
                    ? search
                      ? "没有匹配的进程。"
                      : "暂无进程数据。"
                    : null
                }
              />
              {data.overview?.perProcessNetwork === false && selectedColumns.has("network") && (
                <p className="monitor-table-note">暂无逐进程网络读数，网络列显示「—」。</p>
              )}
              <ProcessColumnPicker
                open={columnPickerOpen}
                onOpenChange={setColumnPickerOpen}
                selected={selectedColumns}
                onChange={updateColumns}
              />
            </>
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
