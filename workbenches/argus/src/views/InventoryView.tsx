import { useMemo, useState } from "react";
import {
  ProgramIcon,
  startupProgram,
  useProgramInfo,
  useVisiblePrograms,
} from "../program-metadata";
import type { MonitorData, MonitorOptions, ServiceState } from "./monitor-data";
import { numberText } from "./readings";
import { EmptyView, SearchBox } from "./ViewParts";
import { useVirtualRows, VirtualSpacer } from "./virtual-table";
import "./list-views.css";

const serviceLabels: Record<string, string> = {
  running: "运行中",
  stopped: "已停止",
  startPending: "正在启动",
  stopPending: "正在停止",
  continuePending: "正在继续",
  pausePending: "正在暂停",
  paused: "已暂停",
};
const serviceModes: Record<string, string> = {
  auto: "自动",
  automatic: "自动",
  demand: "手动",
  manual: "手动",
  disabled: "已禁用",
  boot: "引导",
  system: "系统",
  delayed: "自动（延迟启动）",
  autoDelayed: "自动（延迟启动）",
};
const order = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const locations: Record<string, string> = {
  hkcuRun: "当前用户注册表",
  hklmRun: "所有用户注册表",
  hklmRun32: "所有用户注册表（32 位）",
  userFolder: "当前用户启动文件夹",
  commonFolder: "所有用户启动文件夹",
  userTask: "当前用户计划任务",
  commonTask: "所有用户计划任务",
  systemTask: "系统计划任务",
  otherTask: "其他用户计划任务",
  registry: "注册表",
  folder: "启动文件夹",
  startupFolder: "启动文件夹",
  userRun: "当前用户注册表",
  machineRun: "所有用户注册表",
  userStartup: "当前用户启动文件夹",
  commonStartup: "所有用户启动文件夹",
  packaged: "应用包",
  package: "应用包",
  task: "计划任务",
  scheduledTask: "计划任务",
};

function State({ children, active }: { children: string; active: boolean }) {
  return (
    <span className="monitor-state" data-active={active}>
      {children}
    </span>
  );
}

function matches(lookup: string, fields: (string | null | undefined)[]) {
  return !lookup || fields.some((field) => field?.toLocaleLowerCase().includes(lookup));
}

type Service = NonNullable<MonitorData["services"]>["services"][number];
type Startup = NonNullable<MonitorData["startup"]>["items"][number];
const noServices: Service[] = [];
const noStartup: Startup[] = [];
const serviceKey = (row: Service) => row.name;
const startupKey = (row: Startup) => row.id || JSON.stringify([row.location, row.name]);
const locationText = (location: string | null | undefined) =>
  location ? (locations[location] ?? location) : "—";

export function ServicesView({
  data,
  options,
  onOptionsChange,
}: {
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
}) {
  const [selection, setSelection] = useState<string | null>(null);
  const entries = data.services?.services ?? noServices;
  const { serviceState } = options;
  const search = options.serviceSearch.trim().toLocaleLowerCase();
  const visible = useMemo(
    () =>
      entries
        .filter(
          (entry) =>
            (serviceState === "all" || entry.state === serviceState) &&
            matches(search, [entry.name, entry.displayName, entry.description]),
        )
        .sort((left, right) =>
          order.compare(left.displayName || left.name, right.displayName || right.name),
        ),
    [entries, serviceState, search],
  );
  const running = data.services?.running ?? entries.filter((row) => row.state === "running").length;
  const total = data.services?.total ?? entries.length;
  const virtual = useVirtualRows(visible, serviceKey, selection, (row) =>
    setSelection(serviceKey(row)),
  );
  return (
    <section className="monitor-view monitor-inventory">
      <div className="monitor-panel">
        <header className="monitor-panel__header monitor-panel__header--controls">
          <div className="monitor-panel__title">
            <h2>系统服务</h2>
          </div>
          <div className="monitor-controls">
            <SearchBox
              label="搜索服务"
              value={options.serviceSearch}
              onChange={(value) => onOptionsChange({ serviceSearch: value })}
            />
          </div>
        </header>
        <div
          className="monitor-table-scroll"
          {...virtual.scrollProps}
          role="region"
          aria-label="服务表格"
        >
          <table
            className="monitor-table monitor-virtual-table monitor-service-table"
            aria-rowcount={visible.length + 1}
          >
            <thead>
              <tr>
                <th scope="col">服务名称</th>
                <th scope="col">名称</th>
                <th scope="col">PID</th>
                <th scope="col">
                  <div className="monitor-list-heading-filter">
                    <span>状态</span>
                    <select
                      aria-label="服务状态"
                      value={serviceState}
                      onChange={(event) =>
                        onOptionsChange({ serviceState: event.currentTarget.value as ServiceState })
                      }
                    >
                      <option value="all">全部状态</option>
                      {Object.entries(serviceLabels).map(([state, label]) => (
                        <option key={state} value={state}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </div>
                </th>
                <th scope="col">启动类型</th>
                <th scope="col">描述</th>
              </tr>
            </thead>
            <tbody>
              <VirtualSpacer height={virtual.before} colSpan={6} />
              {virtual.rows.map(({ row: entry, key, index }) => (
                <tr
                  key={key}
                  data-virtual-row=""
                  aria-rowindex={index + 2}
                  aria-selected={selection === key}
                  data-selected={selection === key}
                  onClick={() => setSelection(key)}
                >
                  <th scope="row" title={entry.displayName || entry.name}>
                    {entry.displayName || entry.name}
                  </th>
                  <td title={entry.name}>{entry.name}</td>
                  <td>{entry.pid ?? "—"}</td>
                  <td>
                    <State active={entry.state === "running"}>
                      {serviceLabels[entry.state ?? ""] ?? "未知"}
                    </State>
                  </td>
                  <td>{serviceModes[entry.startType ?? ""] ?? "—"}</td>
                  <td title={entry.description || undefined}>{entry.description || "—"}</td>
                </tr>
              ))}
              <VirtualSpacer height={virtual.after} colSpan={6} />
            </tbody>
          </table>
          {!visible.length && <EmptyView>没有匹配的服务。</EmptyView>}
        </div>
        <footer className="monitor-list-footer">
          正在运行 {numberText(running)} / 共 {numberText(total)} 个服务
        </footer>
      </div>
    </section>
  );
}

export function StartupView({ data }: { data: MonitorData }) {
  const [search, setSearch] = useState("");
  const [location, setLocation] = useState("");
  const [selection, setSelection] = useState<string | null>(null);
  const programInfo = useProgramInfo();
  const entries = data.startup?.items ?? noStartup;
  const lookup = search.trim().toLocaleLowerCase();
  const availableLocations = useMemo(
    () =>
      [
        ...new Set(
          entries
            .map((entry) => entry.location)
            .filter((value): value is string => typeof value === "string" && value !== ""),
        ),
      ].sort((left, right) => order.compare(locationText(left), locationText(right))),
    [entries],
  );
  const visible = useMemo(
    () =>
      entries
        .filter(
          (entry) =>
            (!location || entry.location === location) &&
            matches(lookup, [
              entry.name,
              programInfo(startupProgram(entry))?.publisher || entry.publisher,
              locationText(entry.location),
              entry.command,
            ]),
        )
        .sort(
          (left, right) =>
            order.compare(left.name, right.name) ||
            order.compare(startupKey(left), startupKey(right)),
        ),
    [entries, location, lookup, programInfo],
  );
  const enabled = entries.filter((entry) => entry.enabled === true).length;
  const virtual = useVirtualRows(visible, startupKey, selection, (row) =>
    setSelection(startupKey(row)),
  );
  useVisiblePrograms(virtual.visible.map(({ row }) => startupProgram(row)));
  return (
    <section className="monitor-view monitor-inventory">
      <div className="monitor-panel">
        <header className="monitor-panel__header monitor-panel__header--controls">
          <div className="monitor-panel__title">
            <h2>启动项</h2>
          </div>
          <SearchBox label="搜索启动项" value={search} onChange={setSearch} />
        </header>
        <div
          className="monitor-table-scroll"
          {...virtual.scrollProps}
          role="region"
          aria-label="启动项表格"
        >
          <table
            className="monitor-table monitor-virtual-table monitor-startup-table"
            aria-rowcount={visible.length + 1}
          >
            <thead>
              <tr>
                <th scope="col" aria-sort="ascending">
                  名称
                </th>
                <th scope="col">发布者</th>
                <th scope="col">状态</th>
                <th scope="col">
                  <div className="monitor-list-heading-filter">
                    <span>位置</span>
                    <select
                      aria-label="启动项位置"
                      value={location}
                      onChange={(event) => setLocation(event.currentTarget.value)}
                    >
                      <option value="">全部位置</option>
                      {availableLocations.map((value) => (
                        <option key={value} value={value}>
                          {locationText(value)}
                        </option>
                      ))}
                    </select>
                  </div>
                </th>
                <th scope="col">命令</th>
              </tr>
            </thead>
            <tbody>
              <VirtualSpacer height={virtual.before} colSpan={5} />
              {virtual.rows.map(({ row: entry, key, index }) => {
                const info = programInfo(startupProgram(entry));
                const publisher = info?.publisher || entry.publisher;
                return (
                  <tr
                    key={key}
                    data-virtual-row=""
                    aria-rowindex={index + 2}
                    aria-selected={selection === key}
                    data-selected={selection === key}
                    onClick={() => setSelection(key)}
                  >
                    <th scope="row">
                      <span className="monitor-startup-name" title={entry.name}>
                        <ProgramIcon info={info} fallback="application" />
                        <span>{entry.name}</span>
                      </span>
                    </th>
                    <td title={publisher || undefined}>{publisher || "—"}</td>
                    <td>
                      <State active={entry.enabled === true}>
                        {entry.enabled == null ? "未知" : entry.enabled ? "已启用" : "已禁用"}
                      </State>
                    </td>
                    <td title={locationText(entry.location)}>{locationText(entry.location)}</td>
                    <td title={entry.command || undefined}>{entry.command || "—"}</td>
                  </tr>
                );
              })}
              <VirtualSpacer height={virtual.after} colSpan={5} />
            </tbody>
          </table>
          {!visible.length && <EmptyView>没有匹配的启动项。</EmptyView>}
        </div>
        <footer className="monitor-list-footer">
          已启用 {numberText(enabled)} / 共 {numberText(entries.length)} 项
        </footer>
      </div>
    </section>
  );
}
