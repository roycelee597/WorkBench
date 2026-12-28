import { useEffect, useState } from "react";
import type { MonitorData } from "./monitor-data";
import { liveSample, type LiveSample, type Reading } from "./readings";

export const liveWindowMs = 60_000;

export function useLiveSamples(data: MonitorData | undefined, intervalMs = 3_000) {
  const [samples, setSamples] = useState<LiveSample[]>([]);
  useEffect(() => {
    const sample = data && liveSample(data, true, intervalMs);
    if (!sample) return;
    setSamples((previous) => {
      const last = previous.at(-1);
      if (!last) return [sample];
      if (sample.timestamp < last.timestamp) {
        return last.timestamp - sample.timestamp > liveWindowMs ? [sample] : previous;
      }
      if (sample.timestamp === last.timestamp) {
        if (
          sample.intervalMs === last.intervalMs &&
          Object.entries(sample.values).every(([key, value]) => last.values[key] === value)
        ) {
          return previous;
        }
        return [
          ...previous.slice(0, -1),
          { ...sample, values: { ...last.values, ...sample.values } },
        ];
      }
      // 保留窗口前的一个候选点，让边缘从真实连线裁切。
      const oldest = previous.findIndex(
        (item) => item.timestamp >= sample.timestamp - liveWindowMs,
      );
      return [...previous.slice(oldest === -1 ? -1 : Math.max(0, oldest - 1)), sample];
    });
  }, [data, intervalMs]);
  return samples;
}

export function liveSegments(samples: readonly LiveSample[], key: string) {
  const segments: { at: number; value: number }[][] = [];
  let segment: (typeof segments)[number] = [];
  let last: LiveSample | undefined;
  for (const sample of samples) {
    const value: Reading = sample.values[key];
    if (
      value == null ||
      (last &&
        sample.timestamp - last.timestamp > Math.max(last.intervalMs, sample.intervalMs) * 1.65)
    ) {
      if (segment.length) segments.push(segment);
      segment = [];
    }
    if (value != null) segment.push({ at: sample.timestamp, value });
    last = sample;
  }
  if (segment.length) segments.push(segment);
  return segments;
}
