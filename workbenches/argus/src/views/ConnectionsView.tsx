import { Button } from "@workbench/ui";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Pause,
  Play,
  RefreshCw,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  processProgram,
  ProgramIcon,
  useProgramInfo,
  useVisiblePrograms,
} from "../program-metadata";
import type { ConnectionDetail, ConnectionRow } from "./monitor-data";
import { ProcessDetailCard } from "./ProcessDetailCard";
import { numberText, type LiveSample } from "./readings";
import { EmptyView, SearchBox } from "./ViewParts";
import { useVirtualRows, VirtualSpacer } from "./virtual-table";
import "./connections.css";

interface ConnectionsViewProps {
  rows: readonly ConnectionRow[] | null;
  paused: boolean;
  loading: boolean;
  onPauseChange: (next: boolean) => void;
  onRefresh: () => void;
  onInspect: (pid: number) => void;
  onCloseDetail: () => void;
  detail: ConnectionDetail | null;
  samples?: readonly LiveSample[];
}

const text = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const protocolNames = { tcp4: "TCP", tcp6: "TCPv6", udp4: "UDP", udp6: "UDPv6" } as const;
const stateLabels: Record<string, string> = {
  CLOSED: "已关闭",
  LISTEN: "监听",
  SYN_SENT: "等待连接响应",
  SYN_RECEIVED: "等待连接确认",
  ESTABLISHED: "已连接",
  FIN_WAIT_1: "正在关闭",
  FIN_WAIT_2: "正在关闭",
  CLOSE_WAIT: "等待关闭",
  CLOSING: "正在关闭",
  LAST_ACK: "等待最后确认",
  TIME_WAIT: "等待关闭",
  DELETE_TCB: "正在删除连接记录",
  UNKNOWN: "未知状态",
  UDP: "UDP",
};
const isUdp = (row: ConnectionRow) => row.protocol.startsWith("udp");
const listening = (row: ConnectionRow) => row.state === "LISTEN";
const established = (row: ConnectionRow) => row.state === "ESTABLISHED";

function stateTone(row: ConnectionRow) {
  if (listening(row)) return "blue";
  if (established(row)) return "green";
  if (isUdp(row)) return "violet";
  return row.state.endsWith("WAIT") ? "amber" : undefined;
}

type Item = {
  kind: "connection";
  key: string;
  row: ConnectionRow;
  name: string;
  target: ReturnType<typeof processProgram>;
  metadata: ReturnType<ReturnType<typeof useProgramInfo>>;
};

type Group = {
  kind: "group";
  key: string;
  name: string;
  member: Item;
  count: number;
};

const columns = [
  { key: "name", label: "进程", compare: (a, b) => text.compare(a.name, b.name) },
  { key: "pid", label: "PID", compare: (a, b) => a.row.pid - b.row.pid },
  {
    key: "protocol",
    label: "协议",
    compare: (a, b) => text.compare(a.row.protocol, b.row.protocol),
  },
  {
    key: "localAddress",
    label: "本地地址",
    compare: (a, b) => text.compare(a.row.localAddress, b.row.localAddress),
  },
  { key: "localPort", label: "本地端口", compare: (a, b) => a.row.localPort - b.row.localPort },
  {
    key: "remoteAddress",
    label: "远程地址",
    compare: (a, b) => text.compare(a.row.remoteAddress ?? "", b.row.remoteAddress ?? ""),
  },
  {
    key: "remotePort",
    label: "远程端口",
    compare: (a, b) => (a.row.remotePort ?? 0) - (b.row.remotePort ?? 0),
  },
  { key: "state", label: "状态", compare: (a, b) => text.compare(a.row.state, b.row.state) },
] as const satisfies readonly {
  key: string;
  label: string;
  compare: (a: Item, b: Item) => number;
}[];

type Sort = { key: (typeof columns)[number]["key"]; direction: "ascending" | "descending" };
const columnsTotal = columns.length;
const itemKey = (entry: Item | Group) => entry.key;

function endpoint(address: string, port: number) {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

function matchesSearch(item: Item, terms: string[]) {
  const { row, name } = item;
  if (!terms.length) return true;
  const words = [
    name,
    row.processName,
    row.localAddress,
    row.remoteAddress,
    endpoint(row.localAddress, row.localPort),
    row.remoteAddress && row.remotePort != null
      ? endpoint(row.remoteAddress, row.remotePort)
      : null,
  ].flatMap((label) => (label ? [label.toLocaleLowerCase()] : []));
  return terms.every(
    (term) =>
      words.some((word) => word.includes(term)) ||
      (Number.isFinite(Number(term)) &&
        [row.pid, row.localPort, row.remotePort].includes(Number(term))),
  );
}

function programGroup(item: Item) {
  const { row } = item;
  return `group:${row.programKey ?? row.processName?.toLocaleLowerCase() ?? row.pid}`;
}

function fallback(row: ConnectionRow) {
  return row.processName?.toLocaleLowerCase() === "svchost.exe" ? "service" : "application";
}

export function ConnectionsView({
  rows,
  paused,
  loading,
  onPauseChange,
  onRefresh,
  onInspect,
  onCloseDetail,
  detail,
  samples,
}: ConnectionsViewProps) {
  const [search, setSearch] = useState("");
  const [protocol, setProtocol] = useState("all");
  const [state, setState] = useState("all");
  const [sort, setSort] = useState<Sort>({ key: "localPort", direction: "ascending" });
  const [grouped, setGrouped] = useState(false);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [selection, setSelection] = useState<string | null>(null);
  const programInfo = useProgramInfo();

  const ordered = useMemo(() => {
    const filtered = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const duplicates = new Map<string, number>();
    const visible: Item[] = [];
    for (const row of rows ?? []) {
      if (
        (protocol !== "all" && row.protocol !== protocol) ||
        (state === "listen" && !listening(row)) ||
        (state === "established" && !established(row))
      )
        continue;
      const target = processProgram({
        pid: row.pid,
        startedAt: row.startedAt,
        programKey: row.programKey,
      });
      const metadata = programInfo(target);
      const name = metadata?.description || row.processName || "未知进程";
      const identity = JSON.stringify([
        row.pid,
        row.startedAt,
        row.protocol,
        row.localAddress,
        row.localPort,
        row.remoteAddress,
        row.remotePort,
      ]);
      const occurrence = duplicates.get(identity) ?? 0;
      duplicates.set(identity, occurrence + 1);
      const item: Item = {
        kind: "connection",
        key: `${identity}:${occurrence}`,
        row,
        name,
        target,
        metadata,
      };
      if (matchesSearch(item, filtered)) visible.push(item);
    }
    const column = columns.find(({ key }) => key === sort.key);
    if (column)
      visible.sort((a, b) => column.compare(a, b) * (sort.direction === "descending" ? -1 : 1));
    return visible;
  }, [rows, search, protocol, state, sort, programInfo]);

  const list = useMemo((): (Item | Group)[] => {
    if (!grouped) return ordered;
    const groups = new Map<string, Item[]>();
    for (const item of ordered) {
      const key = programGroup(item);
      const members = groups.get(key);
      if (members) members.push(item);
      else groups.set(key, [item]);
    }
    const entries: (Item | Group)[] = [];
    for (const [key, members] of groups) {
      const member = members[0];
      if (!member) continue;
      entries.push({ kind: "group", key, name: member.name, member, count: members.length });
      if (!collapsed.has(key)) entries.push(...members);
    }
    return entries;
  }, [collapsed, ordered, grouped]);

  const totals = useMemo(() => {
    const counts = { listen: 0, connected: 0, udp: 0 };
    for (const row of rows ?? []) {
      if (listening(row)) counts.listen += 1;
      if (established(row)) counts.connected += 1;
      if (isUdp(row)) counts.udp += 1;
    }
    return counts;
  }, [rows]);

  const virtual = useVirtualRows(list, itemKey, selection, (item) => setSelection(item.key));
  useVisiblePrograms(
    virtual.visible.map(({ row }) => (row.kind === "group" ? row.member : row).target),
  );

  function toggleGroup(key: string) {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function inspect(item: Item) {
    setSelection(item.key);
    onInspect(item.row.pid);
  }

  const PauseIcon = paused ? Play : Pause;
  return (
    <section className="monitor-view monitor-connections" aria-label="连接与端口">
      <div className="monitor-connections__layout" data-detail={detail !== null}>
        <section className="monitor-panel monitor-connections__list">
          <header className="monitor-panel__header monitor-connections__header">
            <h2>连接与端口</h2>
            <SearchBox label="搜索进程名、PID、地址或端口" value={search} onChange={setSearch} />
            <div className="monitor-connections__actions">
              <div className="monitor-segments" role="group" aria-label="连接显示方式">
                <button type="button" aria-pressed={!grouped} onClick={() => setGrouped(false)}>
                  逐条列出
                </button>
                <button type="button" aria-pressed={grouped} onClick={() => setGrouped(true)}>
                  按程序归组
                </button>
              </div>
              <Button variant="outline" size="sm" onClick={() => onPauseChange(!paused)}>
                <PauseIcon size={14} aria-hidden />
                {paused ? "继续" : "暂停"}
              </Button>
              <Button variant="outline" size="sm" onClick={onRefresh} loading={loading}>
                {!loading && <RefreshCw size={14} aria-hidden />}刷新
              </Button>
            </div>
          </header>
          <div
            className="monitor-table-scroll monitor-connections__scroll"
            role="region"
            aria-label="连接表格区域"
            {...virtual.scrollProps}
            onKeyDown={(event) => {
              virtual.scrollProps.onKeyDown(event);
              if (
                event.defaultPrevented ||
                event.key !== "Enter" ||
                event.target !== event.currentTarget
              )
                return;
              const selected = list.find((item) => item.key === selection);
              if (selected?.kind === "connection") inspect(selected);
              else if (selected) toggleGroup(selected.key);
            }}
          >
            <table
              className="monitor-table monitor-virtual-table monitor-connections__table"
              aria-label="连接列表"
              aria-rowcount={list.length + 1}
            >
              <colgroup>
                <col className="monitor-connections__name-col" />
                <col className="monitor-connections__pid-col" />
                <col className="monitor-connections__protocol-col" />
                <col />
                <col className="monitor-connections__port-col" />
                <col />
                <col className="monitor-connections__port-col" />
                <col className="monitor-connections__state-col" />
              </colgroup>
              <thead>
                <tr>
                  {columns.map(({ key, label }) => {
                    const direction = sort.key === key ? sort.direction : undefined;
                    return (
                      <th key={key} scope="col" aria-sort={direction}>
                        <div className="monitor-connections__head">
                          <button
                            type="button"
                            className="monitor-sort"
                            onClick={() =>
                              setSort({
                                key,
                                direction: direction === "ascending" ? "descending" : "ascending",
                              })
                            }
                          >
                            {label}
                            {direction === "ascending" && <ArrowUp size={11} aria-hidden />}
                            {direction === "descending" && <ArrowDown size={11} aria-hidden />}
                          </button>
                          {key === "protocol" && (
                            <select
                              aria-label="协议筛选"
                              value={protocol}
                              onChange={(event) => setProtocol(event.currentTarget.value)}
                            >
                              <option value="all">全部</option>
                              {Object.entries(protocolNames).map(([value, name]) => (
                                <option key={value} value={value}>
                                  {name}
                                </option>
                              ))}
                            </select>
                          )}
                          {key === "state" && (
                            <select
                              aria-label="状态筛选"
                              value={state}
                              onChange={(event) => setState(event.currentTarget.value)}
                            >
                              <option value="all">全部</option>
                              <option value="listen">监听</option>
                              <option value="established">已连接</option>
                            </select>
                          )}
                        </div>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                <VirtualSpacer height={virtual.before} colSpan={columnsTotal} />
                {virtual.rows.map(({ row: item, index, key }) => {
                  if (item.kind === "group") {
                    const open = !collapsed.has(key);
                    const Caret = open ? ChevronDown : ChevronRight;
                    return (
                      <tr
                        key={key}
                        aria-rowindex={index + 2}
                        data-kind="group"
                        data-selected={key === selection}
                      >
                        <th scope="row" colSpan={columnsTotal}>
                          <button
                            type="button"
                            className="monitor-connection-label"
                            aria-expanded={open}
                            onClick={() => {
                              setSelection(key);
                              toggleGroup(key);
                            }}
                          >
                            <Caret size={13} aria-hidden />
                            <ProgramIcon
                              info={item.member.metadata}
                              fallback={fallback(item.member.row)}
                            />
                            <span className="monitor-ellipsize">{item.name}</span>
                            <small>{numberText(item.count)}</small>
                          </button>
                        </th>
                      </tr>
                    );
                  }
                  const { row, name, metadata } = item;
                  const remoteAddress =
                    isUdp(row) || listening(row) ? "*" : (row.remoteAddress ?? "*");
                  const remotePort = isUdp(row) || listening(row) ? "*" : (row.remotePort ?? "*");
                  const label = stateLabels[row.state] ?? "未知状态";
                  return (
                    <tr
                      key={key}
                      aria-rowindex={index + 2}
                      data-kind="connection"
                      data-state={row.state}
                      data-selected={key === selection}
                      onClick={() => setSelection(key)}
                      onDoubleClick={() => inspect(item)}
                    >
                      <th scope="row" title={name}>
                        <span className="monitor-connection-label">
                          <ProgramIcon info={metadata} fallback={fallback(row)} />
                          <span className="monitor-ellipsize">{name}</span>
                        </span>
                      </th>
                      <td>{row.pid}</td>
                      <td>{protocolNames[row.protocol]}</td>
                      <td
                        title={row.localAddress}
                        className="monitor-ellipsize monitor-connection-address"
                      >
                        {row.localAddress}
                      </td>
                      <td>{row.localPort}</td>
                      <td
                        title={remoteAddress}
                        className="monitor-ellipsize monitor-connection-address"
                      >
                        {remoteAddress}
                      </td>
                      <td>{remotePort}</td>
                      <td>
                        <span
                          className="monitor-connection-dot"
                          data-tone={stateTone(row)}
                          title={label}
                          role="img"
                          aria-label={label}
                        />
                      </td>
                    </tr>
                  );
                })}
                <VirtualSpacer height={virtual.after} colSpan={columnsTotal} />
              </tbody>
            </table>
            {rows === null && loading ? (
              <div role="status">
                <EmptyView>正在读取连接…</EmptyView>
              </div>
            ) : rows !== null && !ordered.length ? (
              <EmptyView>
                {search || protocol !== "all" || state !== "all"
                  ? "没有匹配的连接。"
                  : "暂无连接或监听端口。"}
              </EmptyView>
            ) : null}
          </div>
          <footer className="monitor-list-footer" aria-label="连接汇总">
            <span>
              监听 {numberText(totals.listen)} · 已连接 {numberText(totals.connected)} · UDP{" "}
              {numberText(totals.udp)}
            </span>
            <span>双击连接可查看对应进程</span>
          </footer>
        </section>
        {detail && (
          <ProcessDetailCard
            pid={detail.pid}
            detail={detail.status === "ready" ? detail.details : undefined}
            status={detail.status}
            samples={samples}
            onClose={onCloseDetail}
            onRetry={() => onInspect(detail.pid)}
          />
        )}
      </div>
    </section>
  );
}
