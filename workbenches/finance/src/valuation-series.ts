import { parseFinanceValuationSeriesKey } from "@workbench/sdk";

const labels = {
  raw: "原始值",
  pct_5y: "5年分位",
  pct_10y: "10年分位",
  pct_all: "全历史分位",
};

export function valuationSeries(key: string | undefined) {
  const series = parseFinanceValuationSeriesKey(key);
  if (!series) return undefined;
  return { ...series, label: labels[series.view], percent: series.view !== "raw" };
}
