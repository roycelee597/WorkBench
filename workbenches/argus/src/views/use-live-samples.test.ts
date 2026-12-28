// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { parseMonitorData, type MonitorData } from "./monitor-data";
import { logicalProcessorKey } from "./readings";
import { liveSegments, useLiveSamples } from "./use-live-samples";

const timestamp = Date.parse("2026-12-27T12:00:00Z");
const input = (offset: number, usage: number | null) =>
  parseMonitorData({
    overview: {
      sampledAt: new Date(timestamp + offset).toISOString(),
      cpu: { usagePercent: usage, logicalProcessorPercents: [usage, null] },
    },
  });

describe("实时曲线缓冲区", () => {
  it("保留切换标签前的采样并按真实时间裁切最近 60 秒", () => {
    const initialProps: { data: MonitorData | undefined } = { data: input(0, 20) };
    const { result, rerender } = renderHook(({ data }) => useLiveSamples(data, 1_000), {
      initialProps,
    });
    rerender({ data: input(1_000, 25) });
    const before = result.current;
    rerender({ data: undefined });
    expect(result.current).toBe(before);
    rerender({ data: input(2_000, 40) });
    expect(result.current.map((sample) => sample.timestamp - timestamp)).toEqual([0, 1000, 2000]);
    rerender({ data: input(62_001, 5) });
    expect(result.current.map((sample) => sample.timestamp - timestamp)).toEqual([2000, 62001]);
  });

  it("缺失读数和错过的采样均会断开每核心曲线", () => {
    const { result, rerender } = renderHook(({ data }) => useLiveSamples(data, 1_000), {
      initialProps: { data: input(0, 30) },
    });
    rerender({ data: input(1_000, null) });
    rerender({ data: input(2_000, 45) });
    rerender({ data: input(4_000, 10) });
    rerender({ data: input(5_000, 55) });
    expect(
      liveSegments(result.current, logicalProcessorKey(0)).map((line) =>
        line.map(({ value }) => value),
      ),
    ).toEqual([[30], [45], [10, 55]]);
    expect(liveSegments(result.current, logicalProcessorKey(1))).toEqual([]);
  });
});
