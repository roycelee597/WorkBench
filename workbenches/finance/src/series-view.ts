import {
  FINANCE_VALUATION_INDICES,
  outsideFinanceThreshold,
  type FinanceIndicator as IndicatorMeta,
  type FinanceModuleThreshold,
  type FinancePoint,
} from "@workbench/sdk";
import type { FinancePreferences, FinanceRange } from "./preferences";

export const metricLabels = { pe_ttm: "PE-TTM", pb: "PB" } as const;
export const windowLabels = { "5y": "5 年", "10y": "10 年", all: "全部" } as const;
export const viewLabels = { percentile: "分位", raw: "原始值" } as const;

export function financeDate(day: number | null | undefined): string {
  if (!day) return "—";
  const value = String(day);
  return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
}

export function dayTime(day: number): number {
  return Date.parse(`${financeDate(day)}T00:00:00Z`);
}

function choose<T>(values: readonly T[], preferred: T, fallback?: T): T | undefined {
  if (values.includes(preferred)) return preferred;
  if (fallback !== undefined && values.includes(fallback)) return fallback;
  return values[0];
}

export function resolveSeries(meta: IndicatorMeta, prefs: FinancePreferences) {
  const dimensions = meta.dimensions;
  if (!dimensions) {
    const series = meta.series.find((entry) => entry.primary) ?? meta.series[0];
    return {
      series,
      raw: undefined,
      index: undefined,
      metric: undefined,
      window: undefined,
      view: undefined,
      percent: meta.unit === "percent",
      decimals: meta.decimals ?? 1,
      start: 20150101,
    };
  }
  const index =
    FINANCE_VALUATION_INDICES.find(({ value }) => value === prefs.valuationIndex) ??
    FINANCE_VALUATION_INDICES[0];
  const metric = choose(dimensions.metrics, prefs.valuationMetric, dimensions.default_metric);
  const window = choose(dimensions.windows, prefs.valuationWindow, dimensions.default_window);
  const view = choose(dimensions.views, prefs.valuationView, dimensions.default_view);
  // 升级前的本地元数据只有三个指数。新指数的固定键在引擎首次回填前也可查询。
  function byWindow(kind: NonNullable<IndicatorMeta["series"][number]["window"]>) {
    if (!metric) return undefined;
    const key = `valuation.${index.value}.${metric}.${kind}`;
    return (
      meta.series.find((entry) => entry.key === key) ?? {
        key,
        label: index.label,
        index: index.value,
        metric,
        window: kind,
      }
    );
  }
  const raw = byWindow("raw");
  const series = view === "raw" ? raw : window ? byWindow(`pct_${window}`) : undefined;
  return {
    series,
    raw,
    index,
    metric,
    window,
    view,
    percent: view !== "raw",
    decimals: view === "raw" ? 2 : (meta.decimals ?? 1),
    start: 20050101,
  };
}

export function historyShortage(
  raw: FinancePoint[],
  window: FinancePreferences["valuationWindow"],
) {
  if (window === "all") return null;
  const available = raw.filter((point) => point.value != null);
  const first = available[0]?.trade_date;
  const last = available.at(-1)?.trade_date;
  if (!first || !last) return null;
  const years = window === "5y" ? 5 : 10;
  const year = Math.floor(first / 10000) + years;
  const month = Math.floor(first / 100) % 100;
  const day = Math.min(first % 100, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return last < year * 10000 + month * 100 + day
    ? `数据不足${years}年（自${financeDate(first).slice(0, 7)}起）`
    : null;
}

export function breachedThresholds(
  thresholds: FinanceModuleThreshold[],
  value: number | null | undefined,
) {
  return value == null
    ? []
    : thresholds.filter(
        (threshold) => threshold.enabled && outsideFinanceThreshold(value, threshold),
      );
}

export function rangeStart(range: FinanceRange, first: number, last: number): number {
  if (range === "all") return dayTime(first);
  const year = Math.floor(last / 10000) - Number(range[0]);
  const month = Math.floor(last / 100) % 100;
  const day = Math.min(last % 100, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return Math.max(dayTime(first), Date.UTC(year, month - 1, day));
}

export function latestPoints(points: FinancePoint[]): {
  latest?: FinancePoint;
  previous?: FinancePoint;
} {
  const latest = points.at(-1);
  const previous = points.at(-2);
  return {
    ...(latest?.value != null ? { latest } : {}),
    ...(previous?.value != null ? { previous } : {}),
  };
}

export function displayValue(
  value: number | null | undefined,
  percent: boolean,
  decimals: number,
): string {
  return value == null ? "—" : `${value.toFixed(decimals)}${percent ? "%" : ""}`;
}
