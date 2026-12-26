import { useState } from "react";
import type { MonitorData, MonitorOptions, ServiceState } from "./monitor-data";
import { EmptyView, SearchBox } from "./ViewParts";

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

function matches(search: string, fields: (string | null | undefined)[]) {
  const lookup = search.trim().toLocaleLowerCase();
  return !lookup || fields.some((field) => field?.toLocaleLowerCase().includes(lookup));
}

export function ServicesView({
  data,
  options,
  onOptionsChange,
}: {
  data: MonitorData;
  options: MonitorOptions;
  onOptionsChange: (options: Partial<MonitorOptions>) => void;
}) {
  const entries = data.services?.services ?? [];
  const visible = entries
    .filter(
      (entry) =>
        (options.serviceState === "all" || entry.state === options.serviceState) &&
        matches(options.serviceSearch, [entry.name, entry.displayName, entry.description]),
    )
    .sort((left, right) =>
      order.compare(left.displayName || left.name, right.displayName || right.name),
    );
  return (
    <section className="monitor-view monitor-inventory">
      <div className="monitor-panel">
        <header className="monitor-panel__header monitor-panel__header--controls">
          <div className="monitor-panel__title">
            <h2>系统服务</h2>
            {data.services?.total != null && (
              <span className="monitor-count">{data.services.total}</span>
            )}
          </div>
          <div className="monitor-controls">
            <SearchBox
              label="搜索服务"
              value={options.serviceSearch}
              onChange={(value) => onOptionsChange({ serviceSearch: value })}
            />
            <select
              aria-label="服务状态"
              value={options.serviceState}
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
        </header>
        <div className="monitor-table-scroll">
          <table className="monitor-table monitor-service-table">
            <thead>
              <tr>
                {["服务名称", "名称", "PID", "状态", "启动类型", "描述"].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((entry) => (
                <tr key={entry.name}>
                  <th scope="row">{entry.displayName || entry.name}</th>
                  <td>{entry.name}</td>
                  <td>{entry.pid ?? "—"}</td>
                  <td>
                    <State active={entry.state === "running"}>
                      {serviceLabels[entry.state ?? ""] ?? "未知"}
                    </State>
                  </td>
                  <td>{serviceModes[entry.startType ?? ""] ?? "—"}</td>
                  <td>{entry.description || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && <EmptyView>没有匹配的服务。</EmptyView>}
        </div>
      </div>
    </section>
  );
}

export function StartupView({ data }: { data: MonitorData }) {
  const [search, setSearch] = useState("");
  const entries = data.startup?.items ?? [];
  const locationText = (location: string | null | undefined) =>
    location ? (locations[location] ?? location) : "—";
  const visible = entries.filter((entry) =>
    matches(search, [entry.name, entry.publisher, locationText(entry.location)]),
  );
  return (
    <section className="monitor-view monitor-inventory">
      <div className="monitor-panel">
        <header className="monitor-panel__header monitor-panel__header--controls">
          <div className="monitor-panel__title">
            <h2>启动项</h2>
            <span className="monitor-count">{entries.length}</span>
          </div>
          <SearchBox label="搜索启动项" value={search} onChange={setSearch} />
        </header>
        <div className="monitor-table-scroll">
          <table className="monitor-table monitor-startup-table">
            <thead>
              <tr>
                {["名称", "发布者", "状态", "位置"].map((label) => (
                  <th key={label} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {visible.map((entry, index) => (
                <tr key={`${entry.name}-${entry.location}-${index}`}>
                  <th scope="row">{entry.name}</th>
                  <td>{entry.publisher || "—"}</td>
                  <td>
                    <State active={entry.enabled === true}>
                      {entry.enabled == null ? "未知" : entry.enabled ? "已启用" : "已禁用"}
                    </State>
                  </td>
                  <td>{locationText(entry.location)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!visible.length && <EmptyView>没有匹配的启动项。</EmptyView>}
        </div>
      </div>
    </section>
  );
}
