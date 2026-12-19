import { findByRole } from "@testing-library/dom";
import {
  FINANCE_VALUATION_INDICES,
  type FinanceIndicator,
  type FinanceModuleThreshold,
  type FinancePoint,
  type FinanceUpdateSnapshot,
} from "@workbench/sdk";
import { createRoot } from "react-dom/client";
import { FinanceModule } from "../src/FinanceModule";
import { useFinanceState, type financeApi } from "../src/api";
import "../src/finance.css";
import { readPreferences } from "../src/preferences";

// 浏览器验收只使用合成数据。此入口没有连接宿主、行情服务或凭据管理器。
const params = new URLSearchParams(location.search);
const scenario = params.get("case");
const indices = FINANCE_VALUATION_INDICES;
const metrics = ["pe_ttm", "pb"] as const;
const windows = ["raw", "pct_5y", "pct_10y", "pct_all"] as const;
const valuationSeries = indices.flatMap((index) =>
  metrics.flatMap((metric) =>
    windows.map((window) => ({
      key: `valuation.${index.value}.${metric}.${window}`,
      index: index.value,
      metric,
      window,
      label: index.label,
    })),
  ),
);
const metadata: FinanceIndicator[] = [
  {
    id: "top5_turnover_share",
    name: "前5%成交额占比",
    group: "交易拥挤",
    order: 10,
    unit: "percent",
    decimals: 1,
    views: { monthly_avg: true, overlay_hs300: true },
    series: [{ key: "top5_turnover_share", label: "日值", primary: true }],
    default_thresholds: [
      { series_key: "top5_turnover_share", direction: "above", level: 45, label: "交易拥挤" },
    ],
    description_md:
      "**口径**：沪深 A 股中，成交额最高的 5% 个股占当日总成交额的比例。\n" +
      "**解读**：比例走高说明成交更集中。月均视图便于观察较长期的变化。",
  },
  {
    id: "new_high_60d_share",
    name: "创60日新高占比",
    group: "市场宽度",
    order: 20,
    unit: "percent",
    decimals: 1,
    views: { overlay_hs300: true },
    series: [{ key: "new_high_60d_share", label: "日值", primary: true }],
    default_thresholds: [
      { series_key: "new_high_60d_share", direction: "above", level: 20, label: "普涨过热" },
      { series_key: "new_high_60d_share", direction: "below", level: 3, label: "市场很弱" },
    ],
    description_md:
      "**口径**：符合上市和交易天数条件的股票中，后复权收盘价创 60 日新高的比例。\n" +
      "**解读**：比例越高，说明创新高的股票越多。",
  },
  {
    id: "index_valuation",
    name: "指数估值",
    group: "估值",
    order: 30,
    unit: "percent",
    decimals: 1,
    views: { overlay_hs300: true },
    series: valuationSeries,
    dimensions: {
      indices: [...indices],
      metrics: [...metrics],
      windows: ["5y", "10y", "all"],
      views: ["percentile", "raw"],
    },
    default_thresholds: ["000300.SH", "000001.SH", "399006.SZ"].flatMap((code) => [
      {
        series_key: `valuation.${code}.pe_ttm.pct_10y`,
        direction: "above",
        level: 80,
        label: "估值偏贵",
      },
      {
        series_key: `valuation.${code}.pe_ttm.pct_10y`,
        direction: "below",
        level: 20,
        label: "估值便宜",
      },
    ]),
    description_md:
      "**口径**：截至当日，所选窗口中不高于当日估值的有效天数占比。只使用当天及之前的数据。\n" +
      "**历史不足**：已有历史足够计算但未覆盖所选年数时，用已有数据计算，起始时间显示在数值下方。" +
      "历史太短时暂不显示分位。\n" +
      "**解读**：PE-TTM 十年分位低于 20% 提示便宜，高于 80% 提示偏贵。",
  },
];

const latestDate = 20261106;
const dates = Array.from({ length: 1140 }, (_, index) => {
  const date = new Date(Date.UTC(2005, 0, 4 + index * 7));
  return date.getUTCFullYear() * 10000 + (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
}).filter((date) => date < 20261105);
dates.push(20131219, 20200723, 20230724, 20261105, latestDate);
dates.sort((a, b) => a - b);
const origins: Partial<Record<(typeof indices)[number]["value"], number>> = {
  "000905.SH": 20070115,
  "000852.SH": 20141017,
  "399006.SZ": 20100601,
  "000688.SH": 20200723,
  "H30269.CSI": 20131219,
};
const legacyIndices = new Set(["000300.SH", "000001.SH", "399006.SZ"]);

function afterMonths(day: number, months: number) {
  const offset = Math.floor(day / 10000) * 12 + (Math.floor(day / 100) % 100) - 1 + months;
  const year = Math.floor(offset / 12);
  const month = (offset % 12) + 1;
  const monthDay = Math.min(day % 100, new Date(Date.UTC(year, month, 0)).getUTCDate());
  return year * 10000 + month * 100 + monthDay;
}

function points(key: string): FinancePoint[] {
  const meta = valuationSeries.find((series) => series.key === key);
  const start = meta ? (origins[meta.index] ?? 20050101) : 20150101;
  const datesForSeries = dates.filter((day) => day >= start);
  const shift = meta?.window === "pct_5y" ? 1.2 : meta?.window === "pct_all" ? 2.2 : 0;
  return datesForSeries.map((trade_date, index) => {
    if (meta && meta.window !== "raw") {
      const minimum =
        legacyIndices.has(meta.index) && meta.window !== "pct_all"
          ? meta.window === "pct_5y"
            ? 54
            : 108
          : 36;
      if (trade_date < afterMonths(datesForSeries[0] ?? start, minimum))
        return { trade_date, value: null, extra_json: null };
    }
    const wave =
      Math.sin(index / 13 + shift) +
      0.55 * Math.cos(index / 4) +
      0.4 * Math.sin(index * 2.39) +
      0.65 * Math.sin(index / 47);
    let value =
      key === "top5_turnover_share"
        ? 40 + wave * 4.1
        : key === "new_high_60d_share"
          ? 9 + wave * 3.4
          : meta?.window === "raw"
            ? meta.metric === "pb"
              ? 1.8 + wave * 0.25
              : 15 + wave * 2.2
            : 50 + wave * 20;
    if (trade_date >= 20261105) {
      const previous = trade_date === 20261105;
      if (key === "top5_turnover_share")
        value = scenario === "top5-breach" ? (previous ? 47.1 : 49.6) : previous ? 39.9 : 41.7;
      else if (key === "new_high_60d_share") value = previous ? 8.7 : 11.2;
      else if (meta?.window === "raw") value = meta.metric === "pb" ? 1.8 : 14.82;
      else if (
        (scenario === "valuation-other-index" &&
          (key === "valuation.399006.SZ.pe_ttm.pct_10y" ||
            key === "valuation.000905.SH.pb.pct_all")) ||
        ((scenario === "valuation-5y-thresholds" || scenario === "valuation-drawer") &&
          key === "valuation.000300.SH.pe_ttm.pct_10y") ||
        (scenario === "valuation-drawer" && key === "valuation.000300.SH.pe_ttm.pct_5y")
      )
        value = previous ? 82.4 : 88.6;
      else value = previous ? 63.2 : 65.4;
    }
    return { trade_date, value, extra_json: null };
  });
}

const valuation = scenario?.startsWith("valuation");
const dividendIndex = scenario === "valuation-dividend";
const techIndex =
  scenario === "valuation-short" ||
  scenario === "valuation-star-all" ||
  scenario === "valuation-description";
let preferences = readPreferences({
  indicator: valuation
    ? "index_valuation"
    : scenario === "new-high"
      ? "new_high_60d_share"
      : "top5_turnover_share",
  valuationIndex: dividendIndex ? "H30269.CSI" : techIndex ? "000688.SH" : "000300.SH",
  valuationWindow: scenario === "valuation-star-all" ? "all" : "10y",
  range: techIndex || dividendIndex ? "all" : "3y",
  overlay: true,
  ...Object.fromEntries(params),
});
let thresholds: FinanceModuleThreshold[] = metadata.flatMap((indicator) =>
  (indicator.default_thresholds ?? []).map((item, index) => ({
    ...item,
    id: `${indicator.id}:${index}`,
    indicator_id: indicator.id,
    hysteresis: item.hysteresis ?? 0,
    enabled: true,
  })),
);
if (scenario === "valuation-other-index") {
  thresholds.push({
    id: "index_valuation:custom",
    indicator_id: "index_valuation",
    series_key: "valuation.000905.SH.pb.pct_all",
    direction: "above",
    level: 80,
    label: "中证500估值偏贵",
    hysteresis: 0,
    enabled: true,
  });
}
if (scenario === "valuation-drawer") {
  thresholds = thresholds.map((threshold) =>
    threshold.series_key === "valuation.000300.SH.pe_ttm.pct_10y" && threshold.direction === "below"
      ? { ...threshold, enabled: false }
      : threshold,
  );
  thresholds.push({
    id: "index_valuation:five-year",
    indicator_id: "index_valuation",
    series_key: "valuation.000300.SH.pe_ttm.pct_5y",
    direction: "above",
    level: 80,
    label: "",
    hysteresis: 0,
    enabled: true,
  });
}
const update: FinanceUpdateSnapshot =
  scenario === "updating"
    ? {
        status: "running",
        stage: "backfill_valuation",
        revision: 1,
        progress: {
          done: 2,
          total: 3,
          current: "20261104",
          eta_seconds: 35,
          index: "000852.SH",
        },
      }
    : scenario === "partial" || params.get("status") === "partial"
      ? {
          status: "partial",
          revision: 1,
          diagnostic: {
            code: "DATA_NOT_READY",
            message: "部分交易日尚未发布。下次更新会继续补齐。",
          },
        }
      : scenario === "failed"
        ? {
            status: "failed",
            revision: 1,
            diagnostic: { code: "NETWORK", message: "更新失败，暂时无法连接行情服务。" },
          }
        : { status: "complete", revision: 1 };
const tokenMissing = scenario === "no-token";
useFinanceState.setState({
  token: tokenMissing ? { configured: false, tail: null } : { configured: true, tail: "0000" },
  confirmBackfill: false,
  error: null,
  update: tokenMissing
    ? {
        status: "failed",
        revision: 1,
        diagnostic: { code: "TOKEN_MISSING", message: "尚未设置凭据" },
      }
    : update,
});

const noop = async () => undefined;
const api: typeof financeApi = {
  listIndicators: async () => (params.has("empty") ? [] : metadata),
  getRecent: async (keys) => keys.map((key) => ({ key, points: points(key).slice(-2) })),
  getSeries: async (keys) => keys.map((key) => ({ key, points: points(key) })),
  getOverlay: async ({ index } = {}) => {
    const ordinal = indices.findIndex(({ value }) => value === index);
    const selected = indices[ordinal];
    const variant = Math.max(0, ordinal);
    const first = selected ? (origins[selected.value] ?? 20050101) : 20150101;
    return dates
      .filter((day) => day >= first)
      .map((trade_date, index) => ({
        trade_date,
        value: 3300 + variant * 175 + index * 1.25 + Math.sin(index / 31 + variant) * 640,
        extra_json: null,
      }));
  },
  loadPreferences: async () => preferences,
  savePreference: async (field, value) => {
    preferences = { ...preferences, [field]: value };
  },
  loadThresholds: async () => thresholds,
  saveThreshold: async (input, id) => {
    if (id) thresholds = thresholds.map((item) => (item.id === id ? { ...item, ...input } : item));
    else thresholds = [...thresholds, { ...input, id: crypto.randomUUID() }];
    return [...thresholds];
  },
  deleteThreshold: async (id) => {
    thresholds = thresholds.filter((item) => item.id !== id);
    return [...thresholds];
  },
  cacheStatus: async () => ({ bytes: 33_554_432, firstDate: 20050104, latestDate }),
  loadFallback: async () => true,
  saveFallback: noop,
  requestUpdate: noop,
  cancelUpdate: noop,
  saveToken: noop,
  clearToken: noop,
  verify: noop,
  openDirectory: noop,
  dismissBackfill: () => undefined,
  approveBackfill: noop,
};

document.documentElement.classList.toggle("dark", params.get("theme") === "dark");
Object.defineProperty(window, "financePreviewClick", {
  value: async (name: string) => {
    (await findByRole(document.body, "button", { name })).click();
  },
});
createRoot(document.getElementById("root")!).render(<FinanceModule api={api} />);
