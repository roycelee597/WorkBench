import type { ComposeOption } from "echarts/core";
import type { LineSeriesOption } from "echarts/charts";
import type {
  DataZoomComponentOption,
  GridComponentOption,
  LegendComponentOption,
  TooltipComponentOption,
} from "echarts/components";
import {
  FINANCE_VALUATION_INDICES,
  outsideFinanceThreshold,
  type FinancePoint,
} from "@workbench/sdk";
import type { MonthlyPoint } from "./monthly";
import { dayTime, displayValue, rangeStart } from "./series-view";
import type { FinanceRange } from "./preferences";
import { isAkshare, sourceLabel } from "./data-source";

export type FinanceChartOption = ComposeOption<
  | LineSeriesOption
  | GridComponentOption
  | TooltipComponentOption
  | LegendComponentOption
  | DataZoomComponentOption
>;

export function overlaySeriesName(indexName: string = FINANCE_VALUATION_INDICES[0].label): string {
  return `${indexName} 收盘`;
}

export const financeChartTokens = {
  ink: "--foreground",
  grid: "--border",
  primary: "--primary",
  muted: "--subtle-foreground",
  threshold: "--destructive",
  thresholdArea: "--destructive-subtle",
  backup: "--warning",
  surface: "--card",
  selection: "--primary-subtle",
} as const;
type ChartColors = Record<keyof typeof financeChartTokens, string>;
type Threshold = { level: number; label: string; direction: "above" | "below" };
type ChartView = {
  name: string;
  valuationIndexName?: string | undefined;
  percent: boolean;
  percentile?: boolean;
  decimals: number;
  dark: boolean;
  range: FinanceRange;
  last: number;
};

function formatTip(value: unknown, percent: boolean, decimals: number): string {
  const last = Array.isArray(value) ? value.at(-1) : value;
  return displayValue(typeof last === "number" ? last : undefined, percent, decimals);
}

export function readFinanceChartColors(
  style: Pick<CSSStyleDeclaration, "getPropertyValue"> = getComputedStyle(document.documentElement),
): ChartColors {
  return Object.fromEntries(
    Object.entries(financeChartTokens).map(([key, name]) => [
      key,
      style.getPropertyValue(name).trim(),
    ]),
  ) as ChartColors;
}

function breachPeriods(points: FinancePoint[], threshold: Threshold): [number, number][] {
  const periods: [number, number][] = [];
  let start: number | undefined;
  let previous: FinancePoint | undefined;
  for (const point of points) {
    const time = dayTime(point.trade_date);
    const breached = point.value != null && outsideFinanceThreshold(point.value, threshold);
    if (breached !== (start !== undefined)) {
      let edge = time;
      if (previous?.value != null) {
        const earlier = dayTime(previous.trade_date);
        // 折线跨过阈值时在交点处切换着色，缺值处在最后一个有效点断开。
        edge =
          point.value == null
            ? earlier
            : earlier +
              ((threshold.level - previous.value) / (point.value - previous.value)) *
                (time - earlier);
      }
      if (start !== undefined && edge > start) periods.push([start, edge]);
      start = breached ? edge : undefined;
    }
    previous = point;
  }
  if (start !== undefined && previous) {
    const end = dayTime(previous.trade_date);
    if (end > start) periods.push([start, end]);
  }
  return periods;
}

export function buildChartOption(
  series: (FinancePoint | MonthlyPoint)[],
  overlay: FinancePoint[],
  thresholds: Threshold[],
  view: ChartView,
  colors = readFinanceChartColors(),
): FinanceChartOption {
  const { ink, grid, primary, muted, threshold, thresholdArea, backup, surface, selection } =
    colors;
  const overlayName = overlaySeriesName(view.valuationIndexName);
  const firstValue = series.find((point) => point.value != null)?.trade_date ?? view.last;
  // 指数收盘线和估值共享横轴，分位尚未开算的早期区间仍可显示收盘价。
  const firstOverlay = view.valuationIndexName
    ? overlay.find((point) => point.value != null)?.trade_date
    : undefined;
  const first = Math.min(firstValue, firstOverlay ?? firstValue);
  const last = view.valuationIndexName
    ? overlay.reduce(
        (day, point) => (point.value == null ? day : Math.max(day, point.trade_date)),
        view.last,
      )
    : view.last;
  const startValue = rangeStart(view.range, first, last);
  const endValue = dayTime(last) + (first === last ? 24 * 60 * 60 * 1_000 : 0);
  const thresholdLabelWidth = 104;
  const thresholdLabelDistance = overlay.length ? 51 : 8;
  const share = view.percent && !view.percentile;
  const thresholdLevels = thresholds.map(({ level }) => level);
  const filterMode = share ? "filter" : "none";
  const plotPoint = (
    point: FinancePoint | MonthlyPoint,
  ): NonNullable<LineSeriesOption["data"]>[number] => {
    const value = [dayTime(point.trade_date), point.value];
    const month = "monthToDate" in point && point.monthToDate && point.value != null;
    const source = sourceLabel(point);
    if (!month && !source) return value;
    return {
      value,
      ...(month
        ? {
            symbol: "circle",
            symbolSize: 7,
            label: { show: true, formatter: "本月至今", position: "top" as const, color: ink },
          }
        : {}),
      ...(source
        ? { name: source, symbol: "diamond", symbolSize: 8, itemStyle: { color: backup } }
        : {}),
    };
  };
  const pointData = series.map(plotPoint);
  return {
    useUTC: true,
    darkMode: view.dark,
    animation: false,
    grid: {
      left: 56,
      right: thresholds.length
        ? thresholdLabelWidth + thresholdLabelDistance + 8
        : overlay.length
          ? 62
          : 24,
      top: 46,
      bottom: 72,
    },
    legend: {
      data: overlay.length ? [view.name, overlayName] : [view.name],
      textStyle: { color: ink },
      top: 4,
    },
    tooltip: {
      trigger: "axis",
      renderMode: "richText",
      confine: true,
      backgroundColor: surface,
      borderColor: grid,
      textStyle: { color: ink },
    },
    xAxis: {
      type: "time",
      min: dayTime(first),
      max: endValue,
      axisLine: { lineStyle: { color: muted } },
      axisLabel: { color: ink, hideOverlap: true },
    },
    yAxis: [
      {
        type: "value",
        ...(view.percentile ? { min: 0, max: 100 } : {}),
        ...(share && thresholdLevels.length > 0
          ? {
              dataMin: Math.min(...thresholdLevels),
              dataMax: Math.max(...thresholdLevels),
              boundaryGap: [0, "8%"] as [number, string],
            }
          : {}),
        scale: !view.percentile,
        axisLabel: { color: ink, formatter: view.percent ? "{value}%" : "{value}" },
        splitLine: { lineStyle: { color: grid } },
      },
      ...(overlay.length
        ? [
            {
              type: "value" as const,
              scale: true,
              position: "right" as const,
              axisLabel: { color: muted },
              splitLine: { show: false },
            },
          ]
        : []),
    ],
    dataZoom: [
      { type: "inside", xAxisIndex: 0, startValue, endValue, filterMode },
      {
        type: "slider",
        xAxisIndex: 0,
        startValue,
        endValue,
        filterMode,
        bottom: 12,
        height: 26,
        borderColor: grid,
        textStyle: { color: ink },
        fillerColor: selection,
      },
    ],
    series: [
      {
        name: view.name,
        type: "line",
        showSymbol: true,
        symbol: series.filter((point) => point.value != null).length === 1 ? "circle" : "none",
        connectNulls: false,
        data: pointData,
        lineStyle: { color: primary, width: 2 },
        itemStyle: { color: primary },
        tooltip: {
          valueFormatter: (value, index) =>
            `${formatTip(value, view.percent, view.decimals)}${sourceLabel(series[index]) ? `（${sourceLabel(series[index])}）` : ""}`,
        },
        markLine: {
          silent: true,
          symbol: "none",
          lineStyle: { type: "dashed", color: threshold },
          label: {
            position: "end",
            distance: thresholdLabelDistance,
            width: thresholdLabelWidth,
            overflow: "truncate",
            color: threshold,
            formatter: "{b}",
          },
          data: thresholds.map(({ level, label, direction }) => {
            const note = label.trim();
            const condition = `${direction === "above" ? ">" : "<"} ${displayValue(level, view.percent, view.decimals)}`;
            return { yAxis: level, name: note ? `${note} ${condition}` : condition };
          }),
        },
        markArea: {
          silent: true,
          label: { show: false },
          itemStyle: { color: thresholdArea, opacity: view.dark ? 0.34 : 0.55 },
          data: thresholds.flatMap((limit) =>
            breachPeriods(series, limit).map(
              ([start, end]): [
                { xAxis: number; yAxis?: number },
                { xAxis: number; yAxis?: number },
              ] =>
                limit.direction === "above"
                  ? [{ xAxis: start, yAxis: limit.level }, { xAxis: end }]
                  : [{ xAxis: start }, { xAxis: end, yAxis: limit.level }],
            ),
          ),
        },
      },
      ...(overlay.length
        ? [
            {
              name: overlayName,
              type: "line" as const,
              yAxisIndex: 1,
              showSymbol: overlay.some(isAkshare),
              ...(overlay.some(isAkshare) ? { symbol: "none" } : {}),
              connectNulls: false,
              data: overlay.map(plotPoint),
              lineStyle: { color: muted, width: 1 },
              itemStyle: { color: muted },
              tooltip: {
                valueFormatter: (value: unknown, index: number) =>
                  `${formatTip(value, false, 2)} 点${sourceLabel(overlay[index]) ? `（${sourceLabel(overlay[index])}）` : ""}`,
              },
            },
          ]
        : []),
    ],
  };
}
