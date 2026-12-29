import { beforeEach, expect, it, vi } from "vitest";
import type { MonitorSampleEvent } from "@workbench/sdk";
import { createMonitorSession } from "../src/runtime/monitor-session";

const { invoke, listen, TestChannel } = vi.hoisted(() => {
  class TestChannel {
    constructor(readonly deliver: (sample: MonitorSampleEvent) => void) {}
  }
  return {
    invoke: vi.fn<(name: string, args: Record<string, unknown>) => Promise<unknown>>(),
    listen:
      vi.fn<
        (name: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>
      >(),
    TestChannel,
  };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: TestChannel, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

const sample = { sessionId: "83e97d4f-4272-4c6a-bdbf-54de2df713bb", frame: { type: "sample" } };

beforeEach(() => {
  invoke
    .mockReset()
    .mockImplementation(async (_, args) =>
      args.selection ? { sessionId: sample.sessionId } : null,
    );
  listen.mockReset().mockResolvedValue(() => undefined);
});

it("模块桥只接受最小采样参数，权限撤销和离开页面后不转发帧", async () => {
  let granted = true;
  const publish = vi.fn();
  const visibility = vi.fn();
  const monitor = createMonitorSession({ allowed: () => granted, publish, visibility });
  monitor.observeVisibility();
  const route = monitor.methods["engine.setMonitorSession"];
  expect(route.permission).toBe("engine");
  await expect(
    route.execute({ options: { processes: true, pid: null, paths: [] } }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  await expect(route.execute({ options: { processes: true, pid: 7 } })).resolves.toEqual({
    sessionId: sample.sessionId,
  });
  const [command, args] = invoke.mock.calls[0]!;
  expect(command).toBe("module_monitor_set_session");
  expect(args).toMatchObject({
    id: "com.royce.workbench.argus",
    selection: { processes: true, pid: 7 },
  });
  const events = args.events as InstanceType<typeof TestChannel>;
  events.deliver(sample);
  listen.mock.calls[0]![1]({ payload: { visible: false, epoch: 1 } });
  expect(visibility).toHaveBeenCalledExactlyOnceWith(false);
  granted = false;
  events.deliver(sample);
  listen.mock.calls[0]![1]({ payload: { visible: true, epoch: 2 } });
  expect(publish).toHaveBeenCalledExactlyOnceWith(sample);
  expect(visibility).toHaveBeenCalledTimes(1);
  monitor.close();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  expect(invoke.mock.calls[1]![1]).toMatchObject({ owner: args.owner, selection: null });
});

it("程序信息路由只允许当前采样所有者和有引擎权限的页面请求经过校验的目标", async () => {
  let granted = true;
  const view = createMonitorSession({
    allowed: () => granted,
    publish: vi.fn(),
    visibility: vi.fn(),
  });
  const select = view.methods["engine.setMonitorSession"];
  const fetchPrograms = view.methods["engine.requestMonitorPrograms"];
  const executable = { kind: "process", pid: 21, startedAt: "2026-05-14T10:00:00Z" };
  const startup = { kind: "startup", id: "startup-0000000000000001" };
  const request = { requestId: "example-1", targets: [executable, startup] };
  expect(fetchPrograms.permission).toBe("engine");

  await expect(fetchPrograms.execute(request)).rejects.toMatchObject({ code: "ENGINE_BUSY" });
  for (const input of [
    { ...request, execPaths: ["example.exe"] },
    { ...request, requestId: "不透明标识" },
    { ...request, targets: Array.from({ length: 13 }, () => executable) },
    { ...request, targets: [{ kind: "process", pid: 21 }] },
    { ...request, targets: [{ ...startup, path: "example.exe" }] },
  ]) {
    await expect(fetchPrograms.execute(input)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  }
  await expect(
    select.execute({ options: { processes: false, pid: null, connections: "true" } }),
  ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  expect(invoke).not.toHaveBeenCalled();

  const options = { processes: false, pid: null, connections: true };
  await expect(select.execute({ options })).resolves.toEqual({ sessionId: sample.sessionId });
  await expect(fetchPrograms.execute(request)).resolves.toBeNull();
  const [, { owner }] = invoke.mock.calls[0]!;
  expect(invoke.mock.calls[0]![1]).toMatchObject({ selection: options });
  expect(invoke.mock.calls[1]).toEqual([
    "module_monitor_request_programs",
    { owner, id: "com.royce.workbench.argus", request },
  ]);

  granted = false;
  await expect(fetchPrograms.execute(request)).rejects.toMatchObject({ code: "DISCONNECTED" });
  view.close();
  granted = true;
  await expect(fetchPrograms.execute(request)).rejects.toMatchObject({ code: "DISCONNECTED" });
  expect(invoke.mock.calls.at(-1)).toEqual([
    "module_monitor_set_session",
    expect.objectContaining({ owner, selection: null }),
  ]);
});

it("窗口恢复后丢弃迟到的隐藏事件，即使期间切换了模块页面", () => {
  const observe = (visibility: (visible: boolean) => void) => {
    const monitor = createMonitorSession({
      allowed: () => true,
      publish: () => undefined,
      visibility,
    });
    monitor.observeVisibility();
    return monitor;
  };
  const old = vi.fn();
  const first = observe(old);
  listen.mock.calls[0]![1]({ payload: { visible: true, epoch: 8 } });
  expect(old).toHaveBeenCalledExactlyOnceWith(true);
  first.close();

  const current = vi.fn();
  const second = observe(current);
  const forward = listen.mock.calls[1]![1];
  forward({ payload: { visible: false, epoch: 7 } });
  forward({ payload: { visible: true, epoch: 8 } });
  expect(current).not.toHaveBeenCalled();
  forward({ payload: { visible: false, epoch: 9 } });
  expect(current).toHaveBeenCalledExactlyOnceWith(false);
  second.close();
});
