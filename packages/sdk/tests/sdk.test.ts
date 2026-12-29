import { describe, expect, it, vi } from "vitest";
import {
  createWorkbenchSdk,
  MODULE_PROTOCOL,
  WorkbenchError,
  type ModuleRequest,
  type ModuleSubscription,
} from "../src/index";

function transport() {
  const sent: {
    message: ModuleRequest | ModuleSubscription;
    port: MessagePort;
  }[] = [];
  const wb = createWorkbenchSdk({
    channel: "synthetic-frame",
    timeoutMs: 2_000,
    send: (message, port) => sent.push({ message, port }),
  });
  return { wb, sent };
}

describe("模块 SDK", () => {
  it("给并发请求各自的 ID 和端口，忽略 ID 不符的回应", async () => {
    const { wb, sent } = transport();
    const first = wb.storage.get("counter");
    const second = wb.engine.start({ input: { check: true }, paths: ["synthetic-handle"] });
    const { message: read, port: readPort } = sent[0]!;
    const { message: start, port: startPort } = sent[1]!;
    expect(read).toMatchObject({
      protocol: MODULE_PROTOCOL,
      channel: "synthetic-frame",
      method: "storage.get",
      params: { key: "counter" },
    });
    expect(start).toMatchObject({
      method: "engine.start",
      params: { input: { check: true }, paths: ["synthetic-handle"] },
    });
    if (read.kind !== "request" || start.kind !== "request") throw new Error("需要请求消息");
    expect(read.id).not.toBe(start.id);
    const reply = (id: string, value: unknown) => ({
      protocol: MODULE_PROTOCOL,
      kind: "response",
      id,
      ok: true,
      value,
    });
    readPort.postMessage(reply(start.id, "错误端口"));
    startPort.postMessage(reply(start.id, { taskId: "task-1" }));
    readPort.postMessage(reply(read.id, 4));
    await expect(second).resolves.toEqual({ taskId: "task-1" });
    await expect(first).resolves.toBe(4);
    wb.dispose();
  });

  it("保留宿主拒绝通知权限时的错误代码", async () => {
    const { wb, sent } = transport();
    const pending = wb.notifications.send({ title: "无权限测试", body: "合成内容" });
    const { message, port } = sent[0]!;
    if (message.kind !== "request") throw new Error("需要请求消息");
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "response",
      id: message.id,
      ok: false,
      error: { code: "PERMISSION_DENIED", message: "没有通知权限" },
    });
    await expect(pending).rejects.toBeInstanceOf(WorkbenchError);
    await expect(pending).rejects.toMatchObject({
      code: "PERMISSION_DENIED",
      message: "没有通知权限",
    });
    wb.dispose();
  });

  it("区分超时与主动断开", async () => {
    vi.useFakeTimers();
    try {
      const { wb, sent } = transport();
      const timeout = expect(wb.storage.get("counter")).rejects.toMatchObject({ code: "TIMEOUT" });
      await vi.advanceTimersByTimeAsync(2_000);
      await timeout;
      const aborted = expect(wb.app.getInfo()).rejects.toMatchObject({ code: "DISCONNECTED" });
      wb.dispose();
      await aborted;
      for (const { port } of sent) port.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["TOKEN_INVALID", "TOKEN_INVALID"],
    ["A".repeat(40), "A".repeat(40)],
    ["A".repeat(41), "INTERNAL_ERROR"],
    ["invalid-code", "INTERNAL_ERROR"],
  ])("校验引擎错误码 %s，同时保留消息", async (code, expected) => {
    const { wb, sent } = transport();
    const pending = wb.finance.verify();
    const { message, port } = sent[0]!;
    if (message.kind !== "request") throw new Error("需要请求消息");
    expect(message.method).toBe("finance.verify");
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "response",
      id: message.id,
      ok: false,
      error: { code, message: "Tushare token 无效" },
    });
    await expect(pending).rejects.toMatchObject({
      code: expected,
      message: "Tushare token 无效",
    });
    wb.dispose();
    port.close();
  });

  it("通过同一隔离事件端口传递金融进度和具体错误", async () => {
    const { wb, sent } = transport();
    const received = new Promise((resolve) => wb.finance.onChange(resolve));
    const { port } = sent[0]!;
    const snapshot = {
      token: { configured: true, tail: "test" },
      confirmBackfill: false,
      error: null,
      update: {
        status: "running",
        progress: { current: "20261113", done: 1, total: 2, eta_seconds: 10 },
        diagnostic: { code: "PERMISSION_DENIED", message: "Tushare 积分不足" },
        revision: 1,
      },
    };
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "event",
      event: "finance-changed",
      value: snapshot,
    });
    await expect(received).resolves.toEqual(snapshot);
    wb.dispose();
    port.close();
  });

  it("用事件端口接收宿主发放的 demo 句柄，拒绝原路径和无效句柄", async () => {
    const { wb, sent } = transport();
    const accepted = vi.fn();
    const received = new Promise((resolve) => {
      wb.dialog.onCs2DemoDrop((value) => {
        accepted(value);
        resolve(value);
      });
    });
    const { message, port } = sent[0]!;
    expect(message.kind).toBe("subscribe");
    const demo = { handle: "83e97d4f-4272-4c6a-bdbf-54de2df713bb", name: "合成录像.dem" };
    for (const value of [{ ...demo, path: "合成录像.dem" }, { ...demo, handle: "fake" }, demo]) {
      port.postMessage({
        protocol: MODULE_PROTOCOL,
        kind: "event",
        event: "cs2-demo-dropped",
        value,
      });
    }
    await expect(received).resolves.toEqual(demo);
    expect(accepted).toHaveBeenCalledExactlyOnceWith(demo);
    wb.dispose();
    port.close();
  });

  it("用同一事件端口订阅并能单独取消", async () => {
    const { wb, sent } = transport();
    const receiveTheme = vi.fn();
    const stopTheme = wb.app.onThemeChange(receiveTheme);
    let stopData = () => {};
    const changed = new Promise<{ domain: string }>((resolve) => {
      stopData = wb.events.on("data-changed", resolve);
    });
    expect(sent).toHaveLength(1);
    const { message, port } = sent[0]!;
    expect(message).toEqual({
      protocol: MODULE_PROTOCOL,
      kind: "subscribe",
      channel: "synthetic-frame",
    });
    stopTheme();
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "event",
      event: "theme-changed",
      value: "dark",
    });
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "event",
      event: "data-changed",
      value: { domain: "memos" },
    });
    await expect(changed).resolves.toEqual({ domain: "memos" });
    expect(receiveTheme).not.toHaveBeenCalled();
    stopData();
    wb.dispose();
    port.close();
  });

  it("配置实时采样并从共享事件端口接收会话帧和窗口状态", async () => {
    const { wb, sent } = transport();
    const sessionId = "83e97d4f-4272-4c6a-bdbf-54de2df713bb";
    const handler = vi.fn();
    const frame = new Promise((resolve) =>
      wb.engine.onMonitorSample((event) => {
        handler(event);
        resolve(event);
      }),
    );
    const visibility = new Promise((resolve) => wb.engine.onMonitorVisibility(resolve));
    const configured = wb.engine.setMonitorSession({ processes: true, pid: 19, connections: true });
    const { port: events } = sent[0]!;
    const { message, port } = sent[1]!;
    expect(message).toMatchObject({
      method: "engine.setMonitorSession",
      params: { options: { processes: true, pid: 19, connections: true } },
    });
    if (message.kind !== "request") throw new Error("需要请求消息");
    port.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "response",
      id: message.id,
      ok: true,
      value: { sessionId },
    });
    await expect(configured).resolves.toEqual({ sessionId });

    const input = {
      requestId: "test-1",
      targets: [{ kind: "startup", id: "startup-0000000000000001" }],
    } as const;
    const programs = wb.engine.requestMonitorPrograms(input);
    const { message: programRequest, port: programPort } = sent[2]!;
    expect(programRequest).toMatchObject({
      method: "engine.requestMonitorPrograms",
      params: input,
    });
    if (programRequest.kind !== "request") throw new Error("需要请求消息");
    programPort.postMessage({
      protocol: MODULE_PROTOCOL,
      kind: "response",
      id: programRequest.id,
      ok: true,
      value: null,
    });
    await expect(programs).resolves.toBeNull();

    const send = (name: string, value: unknown) =>
      events.postMessage({
        protocol: MODULE_PROTOCOL,
        kind: "event",
        event: name,
        value,
      });
    send("monitor-sample", { sessionId: "malformed", frame: { type: "sample" } });
    send("monitor-sample", { sessionId, frame: { type: "path" } });
    send("monitor-sample", { sessionId, frame: { type: "ended" } });
    const connections = { type: "connections", seq: 1, index: 0, rows: [] };
    const programMetadata = {
      type: "programs",
      requestId: "test-1",
      index: 0,
      last: true,
      items: [],
    };
    send("monitor-sample", { sessionId, frame: connections });
    send("monitor-sample", { sessionId, frame: programMetadata });
    send("monitor-visibility", false);
    await expect(frame).resolves.toEqual({ sessionId, frame: { type: "ended" } });
    await expect(visibility).resolves.toBe(false);
    expect(handler).toHaveBeenCalledTimes(3);
    expect(handler).toHaveBeenNthCalledWith(2, { sessionId, frame: connections });
    expect(handler).toHaveBeenNthCalledWith(3, { sessionId, frame: programMetadata });
    wb.dispose();
    events.close();
    port.close();
    programPort.close();
  });
});
