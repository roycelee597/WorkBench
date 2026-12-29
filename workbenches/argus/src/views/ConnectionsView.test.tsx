// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectionsView } from "./ConnectionsView";
import type { ConnectionRow } from "./monitor-data";

afterEach(cleanup);

const rows: ConnectionRow[] = [
  {
    pid: 80,
    processName: "Client.exe",
    protocol: "tcp6",
    localAddress: "::1",
    localPort: 5050,
    remoteAddress: "::1",
    remotePort: 8080,
    state: "ESTABLISHED",
  },
  {
    pid: 80,
    processName: "Client.exe",
    protocol: "tcp4",
    localAddress: "127.0.0.1",
    localPort: 903,
    remoteAddress: null,
    remotePort: null,
    state: "LISTEN",
  },
  {
    pid: 81,
    processName: "Sample.exe",
    protocol: "udp6",
    localAddress: "::1",
    localPort: 49,
    remoteAddress: null,
    remotePort: null,
    state: "UDP",
  },
];

const inspect = vi.fn();
const noop = () => undefined;
const draw = (data = rows) => (
  <ConnectionsView
    rows={data}
    paused={false}
    loading={false}
    onPauseChange={noop}
    onRefresh={noop}
    onInspect={inspect}
    onCloseDetail={noop}
    detail={null}
  />
);

function connections() {
  return [
    ...screen
      .getByRole("table", { name: "连接列表" })
      .querySelectorAll<HTMLTableRowElement>('tbody tr[data-kind="connection"]'),
  ];
}

it("列分开显示，默认按本地端口，表头可筛选协议和连接状态", () => {
  render(draw());
  const table = screen.getByRole("table", { name: "连接列表" });
  expect(within(table).getAllByRole("columnheader")).toHaveLength(8);
  expect(connections().map((row) => row.cells[4]?.textContent)).toEqual(["49", "903", "5050"]);
  expect(within(table).getByRole("img", { name: "监听" }).getAttribute("title")).toBe("监听");
  expect(screen.getByLabelText("连接汇总").textContent).toContain("监听 1 · 已连接 1 · UDP 1");
  fireEvent.change(within(table).getByLabelText("协议筛选"), { target: { value: "tcp6" } });
  expect(connections().map((row) => row.cells[2]?.textContent)).toEqual(["TCPv6"]);
  fireEvent.change(within(table).getByLabelText("协议筛选"), { target: { value: "all" } });
  fireEvent.change(within(table).getByLabelText("状态筛选"), { target: { value: "listen" } });
  expect(connections().map((row) => row.cells[4]?.textContent)).toEqual(["903"]);
});

it("状态更新沿用同一行，双击打开进程，程序组可以折叠和恢复", () => {
  inspect.mockClear();
  const view = render(draw());
  const firstClient = connections().find((row) => row.cells[4]?.textContent === "5050");
  expect(firstClient).toBeDefined();
  view.rerender(
    draw(rows.map((row) => (row.localPort === 5050 ? { ...row, state: "TIME_WAIT" } : row))),
  );
  expect(connections().find((row) => row.cells[4]?.textContent === "5050")).toBe(firstClient);
  if (!firstClient) throw Error("缺少合成连接");
  fireEvent.click(firstClient);
  expect(inspect).not.toHaveBeenCalled();
  fireEvent.doubleClick(firstClient);
  expect(inspect).toHaveBeenCalledWith(80);
  fireEvent.click(screen.getByRole("button", { name: "按程序归组" }));
  const group = screen.getByRole("button", { name: /Client.exe/ });
  expect(group.getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(group);
  expect(connections().map((row) => row.cells[0]?.textContent)).toEqual(["Sample.exe"]);
  fireEvent.click(group);
  expect(connections()).toHaveLength(3);
});
