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
