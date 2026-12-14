import { isValuationIndex } from "@workbench/sdk";

const labels = new Map([
  ["raw", "原始值"],
  ["pct_5y", "5年分位"],
  ["pct_10y", "10年分位"],
  ["pct_all", "全历史分位"],
]);

export function valuationSeries(key: string | undefined) {
  const parts = key?.match(/^valuation\.(\d{6}\.(?:SH|SZ))\.(pe_ttm|pb)\.(\w+)$/);
  if (!parts) return undefined;
  const [, index, metric, window] = parts;
  const label = window && labels.get(window);
  if (!isValuationIndex(index) || !label) return undefined;
  return { index, metric, label, percent: window !== "raw" };
}
