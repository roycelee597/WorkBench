// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import type { ArgusRealtimeApi, ProgramMetadataTarget } from "./api";
import { createProgramMetadataSource } from "./program-metadata-source";

const process = { kind: "process", pid: 31, startedAt: "2026-04-01T12:00:00Z" } as const;
const startup = { kind: "startup", id: "startup-0000000000000001" } as const;

it("通过已有会话收齐程序信息，排除迟到和不属于请求的条目", async () => {
  type Listener = Parameters<ArgusRealtimeApi["subscribe"]>[0];
  let listener: Listener | undefined;
  const unsubscribe = vi.fn();
  const requestPrograms = vi
    .fn<NonNullable<ArgusRealtimeApi["requestPrograms"]>>()
    .mockResolvedValue(null);
  const realtime = {
    configure: vi.fn(),
    subscribe: (receive: Listener) => {
      listener = receive;
      return unsubscribe;
    },
    requestPrograms,
  };
  const fallback = vi.fn();
  const source = createProgramMetadataSource(realtime, () => "current", fallback);
  const response = source.read([process, startup], new AbortController().signal);
  const settled = vi.fn();
  void response.then(settled);
  await Promise.resolve();

  const { requestId } = requestPrograms.mock.calls[0]![0];
  const head = {
    type: "programs",
    requestId,
    index: 0,
    last: false,
    items: [{ target: process, description: "示例程序" }],
  };
  listener?.({ sessionId: "previous", frame: head });
  listener?.({ sessionId: "current", frame: { ...head, requestId: "previous" } });
  listener?.({
    sessionId: "current",
    frame: {
      ...head,
      index: 1,
      last: true,
      items: [{ target: startup }, { target: process }, { target: { ...process, pid: 32 } }],
    },
  });
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  listener?.({ sessionId: "current", frame: head });
  await expect(response).resolves.toEqual([
    { target: process, description: "示例程序" },
    { target: startup },
  ]);
  expect(fallback).not.toHaveBeenCalled();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
});

it("无会话时限制单次查询批量，保留已读取的批次", async () => {
  const targets = Array.from({ length: 13 }, (_, index) => ({ ...process, pid: index + 1 }));
  const fallback = vi.fn(async (batch: readonly ProgramMetadataTarget[]) => {
    if (batch[0] === targets[6]) throw new Error("合成失败");
    return batch.map((target) => ({ target }));
  });
  const source = createProgramMetadataSource(undefined, () => undefined, fallback);
  await expect(source.read(targets, new AbortController().signal)).resolves.toEqual(
    [...targets.slice(0, 6), targets[12]].map((target) => ({ target })),
  );
  expect(fallback.mock.calls.map(([batch]) => batch.length)).toEqual([6, 6, 1]);
});

it("取消时卸载会话监听并跳过单次查询", async () => {
  const abort = new AbortController();
  const unsubscribe = vi.fn();
  const requestPrograms = vi.fn(async () => null);
  const fallback = vi.fn();
  const source = createProgramMetadataSource(
    { configure: vi.fn(), subscribe: () => unsubscribe, requestPrograms },
    () => "current",
    fallback,
  );
  const response = source.read([process], abort.signal);
  await Promise.resolve();
  abort.abort();
  await expect(response).rejects.toMatchObject({ name: "AbortError" });
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(fallback).not.toHaveBeenCalled();
});
