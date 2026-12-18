// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  FINANCE_VALUATION_INDICES,
  type FinanceIndicator,
  type FinanceModuleSnapshot,
  type FinanceModuleThreshold,
  type FinancePoint,
  type FinancePreferences,
} from "@workbench/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { financeApi, useFinanceState } from "./api";
import { FinanceModule } from "./FinanceModule";
import { readPreferences } from "./preferences";
import type { FinanceChartOption } from "./chart-option";

vi.mock("./components/Chart", () => ({
  Chart: ({ label, option }: { label: string; option: FinanceChartOption }) => {
    const primary = Array.isArray(option.series) ? option.series[0] : option.series;
    const overlay = Array.isArray(option.series) ? option.series[1] : undefined;
    const lines = primary?.markLine?.data ?? [];
    return (
      <div
        role="img"
        aria-label={label}
        data-lines={JSON.stringify(lines)}
        data-overlay-name={overlay?.name}
        data-overlay-points={JSON.stringify(overlay?.data ?? [])}
      />
    );
  },
}));

const top5: FinanceIndicator = {
  id: "top5_turnover_share",
  name: "前5%成交额占比",
  group: "交易拥挤",
  order: 10,
  unit: "percent",
  views: { monthly_avg: true, overlay_hs300: true },
  series: [{ key: "top5_turnover_share", label: "日值", primary: true }],
  description_md: "**口径**：用合成数据验证摘要。\n**解读**：只有展开后才可见的全文。",
};
const valuation: FinanceIndicator = {
  id: "index_valuation",
  name: "指数估值",
  group: "估值",
  order: 30,
  unit: "percent",
  views: { overlay_hs300: true },
  series: [],
  // 模拟升级后仍只有三个指数的旧缓存。
  dimensions: {
    indices: FINANCE_VALUATION_INDICES.filter(({ value }) =>
      ["000300.SH", "000001.SH", "399006.SZ"].includes(value),
    ),
    metrics: ["pe_ttm", "pb"],
    windows: ["5y", "10y", "all"],
    views: ["percentile", "raw"],
  },
};
const fiveYearPe = "valuation.000300.SH.pe_ttm.pct_5y";
const tenYearPe = "valuation.000300.SH.pe_ttm.pct_10y";
const dividendIndex = "H30269.CSI";
const dividendPe = `valuation.${dividendIndex}.pe_ttm`;
const dividendRawPe = `${dividendPe}.raw`;

function threshold(
  id: string,
  series_key: string,
  label: string,
  level = 45,
): FinanceModuleThreshold {
  return {
    id,
    series_key,
    label,
    level,
    enabled: true,
    direction: "above",
    hysteresis: 5,
    indicator_id: series_key.startsWith("valuation.") ? "index_valuation" : series_key,
  };
}

function fixture(
  preferences: Partial<FinancePreferences> = {},
  latestBySeries: Record<string, number | null> = {},
  extraThresholds: FinanceModuleThreshold[] = [],
  historyStarts: Record<string, number> = {},
) {
  let prefs = readPreferences(preferences);
  let thresholds = [
    threshold("top", top5.id, "交易拥挤"),
    threshold("high", "new_high_60d_share", "新高过热", 65),
    threshold("hs-pe", tenYearPe, "沪深300 偏贵", 80),
    threshold("hs-pb", "valuation.000300.SH.pb.pct_10y", "沪深300 PB 偏贵", 75),
    threshold("other", "valuation.000905.SH.pe_ttm.pct_10y", "中证500 偏贵", 80),
    threshold("cy-pe", "valuation.399006.SZ.pe_ttm.pct_all", "创业板指偏贵", 80),
    {
      ...threshold("sz-pb", "valuation.000001.SH.pb.raw", "上证 PB 原始值", 1),
      enabled: false,
    },
    threshold("hs-raw", "valuation.000300.SH.pe_ttm.raw", "沪深300 PE 原始值", 70),
    ...extraThresholds,
  ];
  const origins = Object.entries({
    "000688.SH": 20200723,
    [dividendIndex]: 20131219,
    ...historyStarts,
  });
  const rows = (keys: string[], history = false) =>
    keys.map((key) => ({
      key,
      points: [
        ...(history
          ? [
              {
                trade_date:
                  origins.find(([index]) => key.startsWith(`valuation.${index}.`))?.[1] ?? 20100101,
                value: 5,
                extra_json: null,
              },
            ]
          : []),
        { trade_date: 20261105, value: 43, extra_json: null },
        {
          trade_date: 20261106,
          value: Object.hasOwn(latestBySeries, key)
            ? latestBySeries[key]!
            : key === top5.id
              ? 50
              : 61,
          extra_json: null,
        },
      ],
    }));
  const api = {
    ...financeApi,
    listIndicators: vi.fn(async () => [
      top5,
      {
        ...top5,
        id: "new_high_60d_share",
        name: "创60日新高占比",
        order: 20,
        views: { overlay_hs300: true },
        series: [{ key: "new_high_60d_share", label: "日值" }],
      },
      valuation,
    ]),
    cacheStatus: vi.fn(async () => ({ bytes: 0, firstDate: 20100101, latestDate: 20261106 })),
    getRecent: vi.fn(async (keys: string[]) => rows(keys)),
    getSeries: vi.fn(async (keys: string[]) => rows(keys, true)),
    getOverlay: vi.fn<typeof financeApi.getOverlay>(async () => []),
    loadPreferences: vi.fn(async () => prefs),
    savePreference: vi.fn(async (field: string, value: unknown) => {
      prefs = readPreferences({ ...prefs, [field]: value });
    }),
    loadThresholds: vi.fn(async () => thresholds),
    saveThreshold: vi.fn<typeof financeApi.saveThreshold>(async (input, id) => {
      thresholds = id
        ? thresholds.map((item) => (item.id === id ? { ...item, ...input } : item))
        : [...thresholds, { ...input, id: "新增阈值" }];
      return thresholds;
    }),
    deleteThreshold: vi.fn(async () => thresholds),
    requestUpdate: vi.fn(async () => undefined),
    cancelUpdate: vi.fn(async () => undefined),
    loadFallback: vi.fn(async () => true),
  } satisfies typeof financeApi;
  render(<FinanceModule api={api} />);
  return api;
}

const snapshot: FinanceModuleSnapshot = {
  token: { configured: true, tail: null },
  confirmBackfill: false,
  error: null,
  update: { status: "idle", revision: 0 },
};

beforeEach(() => {
  window.location.hash = "";
  HTMLElement.prototype.scrollIntoView = vi.fn();
  useFinanceState.setState(snapshot);
});
afterEach(cleanup);

describe("金融指标向导", () => {
  it("旧缓存以沪深300为默认，红利低波排在七个指数最后，仍可切换到科创50", async () => {
    const api = fixture();
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    await within(nav).findByRole("button", { name: "指数估值" });
    expect(within(nav).getAllByRole("button")).toHaveLength(3);
    fireEvent.click(within(nav).getByRole("button", { name: "指数估值" }));
    const selector = screen.getByRole("combobox", { name: "选择指数" });
    expect(selector.textContent).toBe("沪深300");
    fireEvent.keyDown(selector, { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "沪深300",
      "中证500",
      "中证1000",
      "上证指数",
      "创业板指",
      "科创50",
      "红利低波",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "科创50" }));
    await screen.findByText("数据不足10年（自2020-07起）");
    expect(api.savePreference).toHaveBeenCalledWith("valuationIndex", "000688.SH");
    expect(api.getSeries).toHaveBeenCalledWith([
      "valuation.000688.SH.pe_ttm.pct_10y",
      "valuation.000688.SH.pe_ttm.raw",
    ]);
  });

  it.each(["5y", "10y"] as const)(
    "红利低波 %s 显示最新值，覆盖完整时无历史不足提示",
    async (window) => {
      const api = fixture({
        indicator: valuation.id,
        valuationIndex: dividendIndex,
        valuationWindow: window,
      });
      const label = window === "5y" ? "5年分位" : "10年分位";
      const chart = await screen.findByRole("img", {
        name: `红利低波 · PE-TTM · ${label}的历史折线图`,
      });
      const value = screen.getByRole("region", { name: "当前值" });
      await within(value).findByText("61.0%");
      expect(within(value).queryByText(/数据不足/)).toBeNull();
      expect(api.getSeries).toHaveBeenCalledWith([`${dividendPe}.pct_${window}`, dividendRawPe]);
      expect(within(value).getByRole("button", { name: "阈值 0 条" })).toBeTruthy();
      expect(chart.getAttribute("data-lines")).toBe("[]");
    },
  );

  it("红利低波的实际历史不足时仍显示数据起点", async () => {
    fixture({ indicator: valuation.id, valuationIndex: dividendIndex }, {}, [], {
      [dividendIndex]: 20190102,
    });
    await screen.findByText("数据不足10年（自2019-01起）");
  });

  it.each(FINANCE_VALUATION_INDICES)("$label 叠加自己的收盘线", async ({ value, label }) => {
    const api = fixture({ indicator: valuation.id, valuationIndex: value });
    api.getOverlay.mockResolvedValue([{ trade_date: 20261106, value: 3400, extra_json: null }]);
    const chart = await screen.findByRole("img", {
      name: `${label} · PE-TTM · 10年分位的历史折线图`,
    });
    expect(screen.getByRole("checkbox", { name: `叠加${label}`, checked: true })).toBeTruthy();
    await waitFor(() => expect(chart.getAttribute("data-overlay-name")).toBe(`${label} 收盘`));
    expect(api.getOverlay).toHaveBeenCalledWith({ index: value });
  });

  it.each([
    ["top5_turnover_share", "前5%成交额占比"],
    ["new_high_60d_share", "创60日新高占比"],
  ])("%s 保留沪深300 叠加和共享开关", async (indicator, label) => {
    const api = fixture({ indicator });
    api.getOverlay.mockResolvedValue([{ trade_date: 20261106, value: 3400, extra_json: null }]);
    const chart = await screen.findByRole("img", { name: `${label}的历史折线图` });
    const toggle = screen.getByRole("checkbox", { name: "叠加沪深300", checked: true });
    await waitFor(() => expect(chart.getAttribute("data-overlay-name")).toBe("沪深300 收盘"));
    expect(api.getOverlay).toHaveBeenCalledWith();
    fireEvent.click(toggle);
    expect(chart.getAttribute("data-overlay-name")).toBeNull();
    expect(api.savePreference).toHaveBeenCalledWith("overlay", false);
    fireEvent.click(toggle);
    await waitFor(() => expect(chart.getAttribute("data-overlay-name")).toBe("沪深300 收盘"));
    expect(api.savePreference).toHaveBeenCalledWith("overlay", true);
  });

  it("切换时隐藏旧收盘曲线，延迟响应也不会覆盖当前指数", async () => {
    const api = fixture({ indicator: valuation.id, valuationIndex: "000300.SH" });
    let resolveOld!: (points: FinancePoint[]) => void;
    const slow = new Promise<FinancePoint[]>((resolve) => {
      resolveOld = resolve;
    });
    api.getOverlay.mockImplementation(async (request) => {
      if (request?.index === "000688.SH") return slow;
      return [
        {
          trade_date: 20261106,
          value: request?.index === dividendIndex ? 5900 : 4400,
          extra_json: null,
        },
      ];
    });
    const initial = await screen.findByRole("img", { name: /^沪深300.*历史折线图$/ });
    await waitFor(() => expect(initial.getAttribute("data-overlay-name")).toBe("沪深300 收盘"));
    const chooseIndex = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("combobox", { name: "选择指数" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("option", { name }));
    };
    await chooseIndex("科创50");
    const pending = await screen.findByRole("img", { name: /^科创50.*历史折线图$/ });
    expect(pending.getAttribute("data-overlay-name")).toBeNull();
    expect(api.getOverlay).toHaveBeenCalledWith({ index: "000688.SH" });
    await chooseIndex("红利低波");
    const current = await screen.findByRole("img", { name: /^红利低波.*历史折线图$/ });
    await waitFor(() => expect(current.getAttribute("data-overlay-name")).toBe("红利低波 收盘"));
    await act(async () => resolveOld([{ trade_date: 20261106, value: 1299, extra_json: null }]));
    expect(current.getAttribute("data-overlay-points")).toContain("5900");
    expect(current.getAttribute("data-overlay-points")).not.toContain("1299");
  });

  it("红利低波可添加阈值并在数值、目录、指数选项与当前图表标记越线", async () => {
    const api = fixture(
      { indicator: valuation.id, valuationIndex: dividendIndex },
      { [`${dividendPe}.pct_10y`]: 87 },
    );
    fireEvent.click(await screen.findByRole("button", { name: "阈值 0 条" }));
    const drawer = await screen.findByRole("dialog", { name: "阈值 · 红利低波 PE" });
    expect(within(drawer).getByText(/^暂无阈值/)).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("button", { name: "新增阈值" }));
    expect(within(drawer).getByRole("combobox", { name: "窗口或口径" }).textContent).toBe(
      "10年分位",
    );
    fireEvent.change(within(drawer).getByRole("spinbutton", { name: "阈值数值" }), {
      target: { value: "80" },
    });
    fireEvent.click(within(drawer).getByRole("button", { name: "保存阈值" }));
    await within(drawer).findByText("已越线");
    expect(api.saveThreshold).toHaveBeenCalledWith(
      expect.objectContaining({ series_key: `${dividendPe}.pct_10y`, level: 80 }),
      undefined,
    );
    fireEvent.keyDown(drawer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await screen.findByRole("img", { name: "10年分位 高于 80%" });
    expect(screen.getByRole("img", { name: "指数估值：红利低波 越线" })).toBeTruthy();
    const chart = screen.getByRole("img", { name: "红利低波 · PE-TTM · 10年分位的历史折线图" });
    expect(chart.getAttribute("data-lines")).toContain('"yAxis":80');
    fireEvent.keyDown(screen.getByRole("combobox", { name: "选择指数" }), { key: "Enter" });
    expect(await screen.findByRole("option", { name: /红利低波.*越线/ })).toBeTruthy();
  });

  it("保留 PE/PB 切换，把窗口与原始值收进更多菜单", async () => {
    const api = fixture({ indicator: valuation.id });
    const metric = await screen.findByRole("tab", { name: "PB" });
    fireEvent.mouseDown(metric, { button: 0 });
    await waitFor(() => expect(api.savePreference).toHaveBeenCalledWith("valuationMetric", "pb"));
    expect(screen.queryByRole("tablist", { name: "分位窗口" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    const windows = screen.getByRole("tablist", { name: "分位窗口" });
    const views = screen.getByRole("tablist", { name: "显示方式" });
    expect(within(windows).getByRole("tab", { name: "10 年" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    expect(within(views).getByRole("tab", { name: "分位" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    fireEvent.mouseDown(within(windows).getByRole("tab", { name: "5 年" }), { button: 0 });
    fireEvent.mouseDown(within(views).getByRole("tab", { name: "原始值" }), { button: 0 });
    expect(api.savePreference).toHaveBeenCalledWith("valuationWindow", "5y");
    expect(api.savePreference).toHaveBeenCalledWith("valuationView", "raw");
    await waitFor(() => expect(api.getSeries).toHaveBeenCalledWith(["valuation.000300.SH.pb.raw"]));
    fireEvent.keyDown(within(views).getByRole("tab", { name: "原始值" }), { key: "Escape" });
    expect(screen.queryByRole("tablist", { name: "显示方式" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "更多" }));
  });

  it("选中沪深300时，目录徽章读出其他越线指数，下拉选项各自标记", async () => {
    const cyKey = "valuation.399006.SZ.pe_ttm.pct_all";
    const api = fixture(
      { indicator: valuation.id },
      { [cyKey]: 85, "valuation.000905.SH.pe_ttm.pct_10y": 85 },
    );
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    const valuationButton = await within(nav).findByRole("button", { name: /指数估值/ });
    await within(valuationButton).findByRole("img", { name: "指数估值：中证500、创业板指 越线" });
    expect(api.getRecent.mock.calls.some(([keys]) => keys.includes(cyKey))).toBe(true);
    expect(
      api.getRecent.mock.calls.some(([keys]) => keys.includes("valuation.000001.SH.pb.raw")),
    ).toBe(false);
    const selector = screen.getByRole("combobox", { name: "选择指数" });
    expect(selector.textContent).toBe("沪深300");
    fireEvent.keyDown(selector, { key: "Enter" });
    expect(await screen.findByRole("option", { name: /创业板指.*越线/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /中证500.*越线/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: "上证指数" })).toBeTruthy();
  });

  it("在数值卡上显示简短的越线徽章和阈值入口，关闭抽屉后还原焦点", async () => {
    fixture({}, { new_high_60d_share: 70 });
    const value = await screen.findByRole("region", { name: "当前值" });
    const badge = await within(value).findByRole("img", { name: "高于 45%" });
    expect(badge.textContent).toBe("↑高于 45%");
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    expect(within(nav).getByRole("img", { name: "前5%成交额占比 越线" })).toBeTruthy();
    expect(within(nav).getByRole("img", { name: "创60日新高占比 越线" })).toBeTruthy();
    const trigger = within(value).getByRole("button", { name: /阈值 1 条\s*，有越线/ });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-description")).toBe(false);
    expect(within(trigger).getByText("，有越线").classList.contains("sr-only")).toBe(true);
    expect(trigger.querySelector(".finance-threshold-dot")).toBeTruthy();
    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "阈值 · 前5%成交额占比" });
    expect(drawer.textContent).toContain("已越线");
    fireEvent.keyDown(drawer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("停用正在越线的阈值后保留条数，同时撤下红点和读屏提示", async () => {
    const api = fixture();
    const trigger = await screen.findByRole("button", { name: /阈值 1 条\s*，有越线/ });
    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog");
    const toggle = within(drawer).getByRole("switch", { name: "启用阈值：交易拥挤" });
    fireEvent.click(toggle);
    await within(drawer).findByText("已停用");
    expect(api.saveThreshold).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
      "top",
    );
    fireEvent.keyDown(drawer, { key: "Escape" });
    const updated = await screen.findByRole("button", { name: "阈值 1 条" });
    expect(updated.querySelector(".finance-threshold-dot")).toBeNull();
    expect(within(updated).queryByText("，有越线")).toBeNull();
    expect(screen.queryByRole("img", { name: "高于 45%" })).toBeNull();
  });

  it("阈值按当前指数和估值指标汇总，图线仅使用当前窗口和口径", async () => {
    fixture({ indicator: valuation.id }, { [tenYearPe]: 85 });
    const value = await screen.findByRole("region", { name: "当前值" });
    await within(value).findByRole("heading", { name: "沪深300 · PE-TTM · 10年分位" });
    const trigger = await within(value).findByRole("button", { name: /阈值 2 条\s*，有越线/ });
    const badge = await within(value).findByRole("img", { name: "10年分位 高于 80%" });
    expect(badge.textContent).toBe("↑高于 80%");
    expect(within(value).queryByText("高于 70")).toBeNull();
    const chart = await screen.findByRole("img", { name: /10年分位的历史折线图/ });
    expect(chart.getAttribute("data-lines")).toContain('"yAxis":80');
    expect(chart.getAttribute("data-lines")).not.toContain('"yAxis":70');
    fireEvent.click(screen.getByRole("button", { name: "更多" }));
    fireEvent.mouseDown(
      within(screen.getByRole("tablist", { name: "分位窗口" })).getByRole("tab", { name: "5 年" }),
      { button: 0 },
    );
    const short = await screen.findByRole("img", { name: /5年分位的历史折线图/ });
    expect(short.getAttribute("data-lines")).toBe("[]");
    expect(within(value).getByRole("img", { name: "10年分位 高于 80%" }).textContent).toBe(
      "10年↑高于 80%",
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "原始值" }), { button: 0 });
    const raw = await screen.findByRole("img", { name: /原始值的历史折线图/ });
    expect(raw.getAttribute("data-lines")).toContain('"yAxis":70');
    expect(raw.getAttribute("data-lines")).not.toContain('"yAxis":80');
    expect(within(value).getByRole("img", { name: "10年分位 高于 80%" }).textContent).toBe(
      "10年↑高于 80%",
    );
    fireEvent.click(trigger);
    const drawer = await screen.findByRole("dialog", { name: "阈值 · 沪深300 PE" });
    expect(drawer.textContent).toContain("10年分位");
    expect(drawer.textContent).toContain("原始值");
    expect(within(drawer).queryByRole("button", { name: "编辑 沪深300 PB 偏贵" })).toBeNull();
    expect(within(drawer).queryByRole("button", { name: "编辑 中证500 偏贵" })).toBeNull();
    fireEvent.keyDown(drawer, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.mouseDown(screen.getByRole("tab", { name: "PB" }), { button: 0 });
    const pbTrigger = await within(value).findByRole("button", { name: "阈值 1 条" });
    expect(pbTrigger.querySelector(".finance-threshold-dot")).toBeNull();
    const selector = screen.getByRole("combobox", { name: "选择指数" });
    fireEvent.keyDown(selector, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "科创50" }));
    fireEvent.click(await within(value).findByRole("button", { name: "阈值 0 条" }));
    expect(screen.getByText(/^暂无阈值/)).toBeTruthy();
  });

  it("同一估值指标有多个越线时，每个徽章都显示自己的窗口简称", async () => {
    fixture({ indicator: valuation.id }, { [tenYearPe]: 85, [fiveYearPe]: 83 }, [
      threshold("hs-pe-5y", fiveYearPe, "", 80),
    ]);
    const value = await screen.findByRole("region", { name: "当前值" });
    const fiveYear = await within(value).findByRole("img", { name: "5年分位 高于 80%" });
    const tenYear = within(value).getByRole("img", { name: "10年分位 高于 80%" });
    expect(fiveYear.textContent).toBe("5年↑高于 80%");
    expect(tenYear.textContent).toBe("10年↑高于 80%");
  });

  it("只在标题旁提供说明浮层，页面底部无说明卡或阈值折叠区", async () => {
    fixture();
    const value = await screen.findByRole("region", { name: "当前值" });
    const info = within(value).getByRole("button", { name: "指标说明" });
    expect(info.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(/用合成数据验证摘要/)).toBeNull();
    expect(screen.queryByRole("button", { name: "展开说明" })).toBeNull();
    expect(screen.queryByRole("button", { name: /阈值（/ })).toBeNull();
    fireEvent.click(info);
    const panel = await screen.findByRole("region", { name: "指标说明全文" });
    expect(panel.textContent).toContain("用合成数据验证摘要");
    expect(panel.textContent).toContain("只有展开后才可见的全文");
  });

  it("设置有路径、返回按钮、Esc 和返回后的焦点", async () => {
    fixture();
    fireEvent.click(screen.getByRole("button", { name: "金融设置" }));
    expect(screen.getByRole("navigation", { name: "当前路径" }).textContent).toContain("金融指标");
    expect(screen.getByRole("heading", { name: "设置", level: 1 })).toBeTruthy();
    const back = screen.getByRole("button", { name: "返回金融指标" });
    expect(document.activeElement).toBe(back);
    fireEvent.click(back);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "金融设置" }));
    fireEvent.click(screen.getByRole("button", { name: "金融设置" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "金融设置" }));
    await screen.findByText("数据截至 11-06");
  });
});

describe("顶部更新状态", () => {
  it("模块内工具栏显示日期和设置齿轮，不重复宿主的标题和模块图标", async () => {
    fixture();
    const date = await screen.findByText("数据截至 11-06");
    const header = date.closest("header");
    const settings = screen.getByRole("button", { name: "金融设置" });
    expect(header?.contains(settings)).toBe(true);
    expect(settings.querySelector('[data-icon="settings"]')).toBeTruthy();
    expect(header?.textContent).not.toContain("金融指标");
    expect(header?.querySelector('[data-icon="line-chart"]')).toBeNull();
  });

  it.each(["idle", "complete"] as const)("状态 %s 只显示数据日期", async (status) => {
    useFinanceState.setState({ update: { status, revision: 0 } });
    fixture();
    await screen.findByText("数据截至 11-06");
    expect(screen.queryByRole("progressbar", { name: "更新进度" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/等待更新|已是最新/)).toBeNull();
  });

  it.each(["running", "already_running"] as const)("状态 %s 有进度及停止菜单", async (status) => {
    useFinanceState.setState({
      update: {
        status,
        revision: 0,
        stage: "backfill",
        progress: { done: 2, total: 8, current: "20261106", eta_seconds: 12 },
      },
    });
    const api = fixture();
    await screen.findByText("数据截至 11-06");
    expect(screen.getByText("回填个股 2/8")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "更新进度" }).getAttribute("value")).toBe("2");
    expect(screen.queryByRole("button", { name: "停止更新" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更新选项" }));
    fireEvent.click(screen.getByRole("button", { name: "停止更新" }));
    expect(api.cancelUpdate).toHaveBeenCalledOnce();
  });

  it("指数回填显示独立计数及当前指数", async () => {
    useFinanceState.setState({
      update: {
        status: "running",
        revision: 0,
        stage: "backfill_valuation",
        progress: {
          done: 2,
          total: 3,
          current: "20261106",
          eta_seconds: 12,
          index: "000852.SH",
        },
      },
    });
    fixture();
    const label = await screen.findByText("回填指数 2/3");
    expect(label.getAttribute("title")).toBe("中证1000");
    const bar = screen.getByRole("progressbar", { name: "更新进度" });
    expect(bar.getAttribute("value")).toBe("2");
    expect(bar.getAttribute("max")).toBe("3");
    expect(bar.getAttribute("aria-valuetext")).toBe("回填指数 2/3，中证1000");
  });

  it("待补齐在数据日期旁显示，悬停、键盘和点按可以查看详情", async () => {
    useFinanceState.setState({
      update: {
        status: "partial",
        revision: 1,
        diagnostic: { code: "NETWORK", message: "模拟一段历史待补" },
      },
    });
    fixture();
    const date = await screen.findByText("数据截至 11-06");
    const button = screen.getByRole("button", { name: "部分数据待补齐" });
    expect(date.parentElement?.contains(button)).toBe(true);
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "数据待补齐详情" })).toBeNull();
    fireEvent.mouseEnter(button);
    const panel = screen.getByRole("region", { name: "数据待补齐详情" });
    expect(panel.textContent).toContain("模拟一段历史待补");
    expect(button.getAttribute("aria-controls")).toBe(panel.id);
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(date);
    expect(button.getAttribute("aria-expanded")).toBe("false");

    button.focus();
    fireEvent.click(button, { detail: 0 });
    const opened = screen.getByRole("region", { name: "数据待补齐详情" });
    opened.focus();
    fireEvent.keyDown(opened, { key: "Escape" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(button);
  });

  it("部分完成缺少诊断时显示原有的补齐说明", async () => {
    useFinanceState.setState({ update: { status: "partial", revision: 1 } });
    fixture();
    await screen.findByText("数据截至 11-06");
    fireEvent.click(screen.getByRole("button", { name: "部分数据待补齐" }));
    expect(screen.getByRole("region", { name: "数据待补齐详情" }).textContent).toContain(
      "下次更新会继续补齐缺失的交易日。",
    );
  });

  it.each(["NETWORK", "TOKEN_INVALID", "TOKEN_MISSING"] as const)(
    "仅网络失败可重试，%s 可以聚焦凭据设置",
    async (code) => {
      useFinanceState.setState({
        ...(code === "TOKEN_MISSING" ? { token: { configured: false, tail: null } } : {}),
        update: { status: "failed", revision: 0, diagnostic: { code, message: "模拟更新失败" } },
      });
      const api = fixture();
      const alert = await screen.findByRole("alert");
      expect(screen.queryByRole("button", { name: "部分数据待补齐" })).toBeNull();
      if (code === "NETWORK") {
        fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
        expect(api.requestUpdate).toHaveBeenCalledOnce();
      } else {
        expect(within(alert).queryByRole("button", { name: "重试" })).toBeNull();
        expect(api.requestUpdate).not.toHaveBeenCalled();
      }
      fireEvent.click(within(alert).getByRole("button", { name: "去设置" }));
      expect(document.activeElement).toBe(screen.getByLabelText("Tushare token"));
      await screen.findByText(/最早/);
    },
  );
});
