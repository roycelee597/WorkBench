import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProgramMetadataSource } from "./api";
import { ProgramCache, type ProgramCandidate } from "./program-cache";

const startedAt = "2026-12-28T04:10:00.123456700Z";
const target = (pid: number, programKey?: string): ProgramCandidate => ({
  target: { kind: "process", pid, startedAt },
  programKey,
});

afterEach(() => vi.useRealTimers());

describe("程序信息缓存", () => {
  it("仅请求仍可见的程序，同一程序的多个进程跨标签共用结果", async () => {
    vi.useFakeTimers();
    const read = vi.fn<ProgramMetadataSource["read"]>(async (items) =>
      items.map((item) => ({ target: item, description: "示例浏览器", programKey: "exe-browser" })),
    );
    const source = { read };
    const cache = new ProgramCache(source);
    cache.configure(source, true);
    const oldTab = Symbol("离开标签");
    cache.report(oldTab, [target(11)]);
    cache.forget(oldTab);
    const nextTab = Symbol("当前标签");
    const before = cache.snapshot();
    cache.report(nextTab, [target(21, "exe-browser"), target(22, "exe-browser")]);
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toEqual([target(21).target]);
    expect(cache.snapshot()).not.toBe(before);
    cache.forget(nextTab);
    cache.report(Symbol("其他标签"), [target(33, "exe-browser")]);
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    expect(cache.get(target(33, "exe-browser"))?.description).toBe("示例浏览器");
    cache.configure(source, false);
  });

  it("暂时隐藏时不请求，空结果缓存，超出上限移除较早结果", async () => {
    vi.useFakeTimers();
    const read = vi.fn<ProgramMetadataSource["read"]>(async () => []);
    const source = { read };
    const cache = new ProgramCache(source);
    const page = Symbol("列表");
    cache.report(page, [target(1)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(read).not.toHaveBeenCalled();
    cache.configure(source, true);
    await vi.advanceTimersByTimeAsync(150);
    expect(cache.get(target(1))).toEqual({ target: target(1).target });
    cache.report(page, [target(1)]);
    await vi.advanceTimersByTimeAsync(150);
    expect(read).toHaveBeenCalledTimes(1);
    for (let start = 2; start < 520; start += 12) {
      cache.report(
        page,
        Array.from({ length: 12 }, (_, offset) => target(start + offset)),
      );
      await vi.advanceTimersByTimeAsync(150);
    }
    expect(read.mock.calls.every(([items]) => items.length <= 12)).toBe(true);
    expect(cache.get(target(1))).toBeUndefined();
    expect(cache.get(target(519))).toBeDefined();
    cache.configure(source, false);
  });

  it("离开列表后取消在途的程序信息请求", async () => {
    vi.useFakeTimers();
    const read = vi.fn<ProgramMetadataSource["read"]>(
      (_targets, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    const source = { read };
    const cache = new ProgramCache(source);
    cache.configure(source, true);
    const page = Symbol("列表");
    const row = target(31);
    cache.report(page, [row]);
    await vi.advanceTimersByTimeAsync(100);
    const signal = read.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(false);
    cache.forget(page);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(cache.get(row)).toBeUndefined();
  });
});
