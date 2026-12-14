import { isValuationIndex, type FinancePreferences } from "@workbench/sdk";

export type { FinancePreferences, FinanceRange } from "@workbench/sdk";

export const preferenceKeys = {
  range: "finance.default_range",
  overlay: "finance.overlay_hs300",
  top5View: "finance.top5_view",
  valuationWindow: "finance.valuation_window",
  valuationMetric: "finance.valuation_metric",
  valuationView: "finance.valuation_view",
  valuationIndex: "finance.valuation_index",
  indicator: "finance.last_selected_indicator",
} satisfies Record<keyof FinancePreferences, string>;

export function readPreferences(
  values: Partial<Record<keyof FinancePreferences, unknown>>,
): FinancePreferences {
  return {
    range:
      values.range === "1y" || values.range === "5y" || values.range === "all"
        ? values.range
        : "3y",
    overlay: values.overlay !== false,
    top5View: values.top5View === "monthly" ? "monthly" : "daily",
    valuationWindow:
      values.valuationWindow === "5y" || values.valuationWindow === "all"
        ? values.valuationWindow
        : "10y",
    valuationMetric: values.valuationMetric === "pb" ? "pb" : "pe_ttm",
    valuationView: values.valuationView === "raw" ? "raw" : "percentile",
    valuationIndex: isValuationIndex(values.valuationIndex) ? values.valuationIndex : "000300.SH",
    indicator: typeof values.indicator === "string" ? values.indicator : "",
  };
}
