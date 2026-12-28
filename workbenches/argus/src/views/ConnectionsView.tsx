import { Button } from "@workbench/ui";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Cable,
  CircleCheck,
  Network,
  Pause,
  Play,
  Radio,
  RefreshCw,
  Waves,
} from "lucide-react";
import { useMemo, useState } from "react";
import type { ConnectionDetail, ConnectionRow } from "./monitor-data";
import { ProcessDetailCard } from "./ProcessDetailCard";
import { numberText, type LiveSample } from "./readings";
import { EmptyView, SearchBox } from "./ViewParts";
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

const order = new Intl.Collator("zh-CN", { numeric: true, sensitivity: "base" });
const listening = (row: ConnectionRow) => row.state === "LISTEN";
const established = (row: ConnectionRow) => row.state === "ESTABLISHED";
const closing = (row: ConnectionRow) => row.state === "TIME_WAIT" || row.state === "CLOSE_WAIT";
const isTcp = (row: ConnectionRow) => row.protocol.startsWith("tcp");
const processName = (row: ConnectionRow) => row.processName || "未知进程";

const summaryFields = [
  { key: "total", label: "总连接数", icon: Network, tone: "teal" },
  { key: "listen", label: "监听端口数", icon: Radio, tone: "blue" },
  { key: "established", label: "已建立连接数", icon: CircleCheck, tone: "green" },
  { key: "tcp", label: "TCP 数量", icon: Cable, tone: "violet" },
  { key: "udp", label: "UDP 数量", icon: Waves, tone: "amber" },
] as const;

const protocolFilters = [
  { key: "all", label: "全部", matches: () => true },
  { key: "tcp", label: "TCP", matches: isTcp },
  { key: "udp", label: "UDP", matches: (row: ConnectionRow) => !isTcp(row) },
] as const;

const stateFilters = [
  { key: "all", label: "全部", matches: () => true },
  { key: "listen", label: "监听", matches: listening },
  { key: "established", label: "已建立", matches: established },
  { key: "closing", label: "等待关闭", matches: closing },
  {
    key: "other",
    label: "其他",
    matches: (row: ConnectionRow) => !listening(row) && !established(row) && !closing(row),
  },
] as const;

function endpoint(address: string, port: number) {
  return address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`;
}

function remoteEndpoint(row: ConnectionRow) {
  return isTcp(row) && !listening(row) && row.remoteAddress != null && row.remotePort != null
    ? endpoint(row.remoteAddress, row.remotePort)
    : "*:*";
}

const columns = [
  { key: "protocol", label: "协议", compare: (a, b) => order.compare(a.protocol, b.protocol) },
  {
    key: "local",
    label: "本地地址",
    compare: (a, b) => a.localPort - b.localPort || order.compare(a.localAddress, b.localAddress),
  },
  {
    key: "remote",
    label: "远端地址",
    compare: (a, b) =>
      (a.remotePort ?? 0) - (b.remotePort ?? 0) ||
      order.compare(remoteEndpoint(a), remoteEndpoint(b)),
  },
  { key: "state", label: "状态", compare: (a, b) => order.compare(a.state, b.state) },
  {
    key: "process",
    label: "进程",
    compare: (a, b) => order.compare(processName(a), processName(b)) || a.pid - b.pid,
  },
] as const satisfies readonly {
  key: string;
  label: string;
  compare: (a: ConnectionRow, b: ConnectionRow) => number;
}[];

const stateLabels: Record<string, string> = {
  CLOSED: "已关闭",
  LISTEN: "监听",
  SYN_SENT: "等待连接响应",
  SYN_RECEIVED: "等待连接确认",
  ESTABLISHED: "已建立",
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

function stateTone(row: ConnectionRow) {
  if (listening(row)) return "blue";
  if (established(row)) return "green";
  if (closing(row)) return "amber";
  return isTcp(row) ? undefined : "violet";
}

function matchesSearch(row: ConnectionRow, terms: string[]) {
  if (!terms.length) return true;
  const name = processName(row).toLocaleLowerCase();
  const localAddress = row.localAddress.toLowerCase();
  const remoteAddress = row.remoteAddress?.toLowerCase() ?? "";
  const fields = [
    name,
    localAddress,
    remoteAddress,
    endpoint(localAddress, row.localPort),
    remoteEndpoint(row).toLowerCase(),
  ];
  return terms.every((term) => {
    if (/^[0-9]+$/.test(term)) {
      const number = Number(term);
      return (
        row.pid === number ||
        row.localPort === number ||
        row.remotePort === number ||
        [name, localAddress, remoteAddress].some((field) => field.includes(term))
      );
    }
    return fields.some((field) => field.includes(term));
  });
}

type Sort = { key: (typeof columns)[number]["key"]; direction: "ascending" | "descending" };

function Summary({ rows }: { rows: readonly ConnectionRow[] | null }) {
  const counts = useMemo(() => {
    if (!rows) return null;
    const counts = { total: rows.length, listen: 0, established: 0, tcp: 0, udp: 0 };
    for (const row of rows) {
      if (listening(row)) counts.listen += 1;
      if (established(row)) counts.established += 1;
      counts[isTcp(row) ? "tcp" : "udp"] += 1;
    }
    return counts;
  }, [rows]);

  return (
    <dl className="monitor-connections__summary" aria-label="连接概况">
      {summaryFields.map(({ key, label, icon: Icon, tone }) => (
        <div key={key} data-tone={tone}>
          <dt>
            <Icon size={14} aria-hidden />
            {label}
          </dt>
          <dd aria-label={label}>{numberText(counts?.[key])}</dd>
        </div>
      ))}
    </dl>
  );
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
  const [sort, setSort] = useState<Sort | null>(null);
  const filtered = search.trim() !== "" || protocol !== "all" || state !== "all";
  const visible = useMemo(() => {
    const terms = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const protocolMatches = protocolFilters.find((filter) => filter.key === protocol)?.matches;
    const stateMatches = stateFilters.find((filter) => filter.key === state)?.matches;
    const selected = columns.find((column) => column.key === sort?.key);
    const current = (rows ?? []).filter(
      (row) => protocolMatches?.(row) && stateMatches?.(row) && matchesSearch(row, terms),
    );
    current.sort((left, right) => {
      if (!selected) {
        const pinned = (row: ConnectionRow) => Number(listening(row) || established(row));
        return pinned(right) - pinned(left) || left.localPort - right.localPort;
      }
      return selected.compare(left, right) * (sort?.direction === "descending" ? -1 : 1);
    });
    const duplicates = new Map<string, number>();
    return current.map((row) => {
      const key = JSON.stringify([
        row.protocol,
        row.localAddress,
        row.localPort,
        row.remoteAddress,
        row.remotePort,
        row.state,
        row.pid,
      ]);
      const index = duplicates.get(key) ?? 0;
      duplicates.set(key, index + 1);
      return { key: `${key}:${index}`, row };
    });
  }, [protocol, rows, search, sort, state]);
  const PauseIcon = paused ? Play : Pause;

  return (
    <section className="monitor-view monitor-connections" aria-label="连接与端口">
      <Summary rows={rows} />
      <div className="monitor-connections__layout" data-detail={detail !== null}>
        <section className="monitor-panel monitor-connections__list">
          <header className="monitor-panel__header monitor-connections__header">
            <div className="monitor-panel__title">
              <h2>连接与端口</h2>
              {filtered && rows && (
                <span className="monitor-count" aria-label="匹配连接数">
                  {numberText(visible.length)}
                </span>
              )}
            </div>
            <div className="monitor-connections__actions">
              <Button variant="outline" size="sm" onClick={() => onPauseChange(!paused)}>
                <PauseIcon size={14} aria-hidden />
                {paused ? "继续" : "暂停"}
              </Button>
              <Button variant="outline" size="sm" onClick={onRefresh} loading={loading}>
                {!loading && <RefreshCw size={14} aria-hidden />}
                刷新
              </Button>
            </div>
            <div className="monitor-controls monitor-connections__filters">
              <SearchBox label="搜索进程名、PID、地址或端口" value={search} onChange={setSearch} />
              <label>
                <span>协议</span>
                <select
                  aria-label="协议筛选"
                  value={protocol}
                  onChange={(event) => setProtocol(event.currentTarget.value)}
                >
                  {protocolFilters.map(({ key, label }) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                <span>状态</span>
                <select
                  aria-label="状态筛选"
                  value={state}
                  onChange={(event) => setState(event.currentTarget.value)}
                >
                  {stateFilters.map(({ key, label }) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </header>
          <div
            className="monitor-table-scroll monitor-connections__scroll"
            role="region"
            aria-label="连接表格区域"
            tabIndex={0}
          >
            <table className="monitor-table monitor-connections__table" aria-label="连接列表">
              <colgroup>
                <col className="monitor-connections__protocol-column" />
                <col span={2} />
                <col className="monitor-connections__state-column" />
                <col className="monitor-connections__process-column" />
              </colgroup>
              <thead>
                <tr>
                  {columns.map(({ key, label }) => {
                    const direction = sort?.key === key ? sort.direction : null;
                    const defaultSort = sort === null && key === "local";
                    const Icon =
                      direction === "descending" ? ArrowDown : direction ? ArrowUp : ArrowUpDown;
                    return (
                      <th
                        key={key}
                        scope="col"
                        aria-sort={direction ?? (defaultSort ? "other" : undefined)}
                      >
                        <button
                          className="monitor-sort"
                          type="button"
                          title={defaultSort ? "监听和已建立优先，再按本地端口排列" : undefined}
                          onClick={() =>
                            setSort({
                              key,
                              direction: direction === "ascending" ? "descending" : "ascending",
                            })
                          }
                        >
                          {label}
                          {(direction || defaultSort) && <Icon size={12} aria-hidden />}
                        </button>
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {visible.map(({ key, row }) => {
                  const local = endpoint(row.localAddress, row.localPort);
                  const remote = remoteEndpoint(row);
                  const name = processName(row);
                  const selected = detail?.pid === row.pid;
                  return (
                    <tr key={key} data-selected={selected}>
                      <td className="monitor-connections__protocol">
                        {row.protocol.toUpperCase()}
                      </td>
                      <td className="monitor-connections__endpoint" title={local}>
                        {local}
                      </td>
                      <td className="monitor-connections__endpoint" title={remote}>
                        {remote}
                      </td>
                      <td>
                        <span
                          className="monitor-connections__state"
                          data-tone={stateTone(row)}
                          title={stateLabels[row.state]}
                        >
                          {row.state}
                        </span>
                      </td>
                      <th scope="row">
                        <button
                          type="button"
                          className="monitor-connections__process"
                          aria-label={`查看 ${name}（PID ${row.pid}）详情`}
                          aria-pressed={selected}
                          title={`${name} · PID ${row.pid}`}
                          onClick={() => onInspect(row.pid)}
                        >
                          <span>{name}</span>
                          <small>PID {row.pid}</small>
                        </button>
                      </th>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            {rows === null && loading ? (
              <div role="status">
                <EmptyView>正在读取连接…</EmptyView>
              </div>
            ) : rows !== null && !visible.length ? (
              <EmptyView>{filtered ? "没有匹配的连接。" : "暂无连接或监听端口。"}</EmptyView>
            ) : null}
          </div>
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
