// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import {
  FINANCE_VALUATION_INDICES,
  type FinanceIndicator,
  type FinanceModuleSnapshot,
  type FinanceModuleThreshold,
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
    const lines = primary?.markLine?.data ?? [];
    return <div role="img" aria-label={label} data-lines={JSON.stringify(lines)} />;
  },
}));

const top5: FinanceIndicator = {
  id: "top5_turnover_share",
  name: "前5%成交额占比",
  group: "交易拥挤",
  order: 10,
  unit: "percent",
  series: [{ key: "top5_turnover_share", label: "日值", primary: true }],
  description_md: "**口径**：用合成数据验证摘要。\n**解读**：只有展开后才可见的全文。",
};
const valuation: FinanceIndicator = {
  id: "index_valuation",
  name: "指数估值",
  group: "估值",
  order: 30,
  unit: "percent",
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
) {
  let prefs = readPreferences(preferences);
  const thresholds = [
    threshold("top", top5.id, "交易拥挤"),
    threshold("high", "new_high_60d_share", "新高过热", 65),
    threshold("hs-pe", "valuation.000300.SH.pe_ttm.pct_10y", "沪深300 偏贵", 80),
    threshold("hs-pb", "valuation.000300.SH.pb.pct_10y", "沪深300 PB 偏贵", 75),
    threshold("other", "valuation.000905.SH.pe_ttm.pct_10y", "中证500 偏贵", 80),
    threshold("cy-pe", "valuation.399006.SZ.pe_ttm.pct_all", "创业板指偏贵", 80),
    {
      ...threshold("sz-pb", "valuation.000001.SH.pb.raw", "上证 PB 原始值", 1),
      enabled: false,
    },
    threshold("hs-raw", "valuation.000300.SH.pe_ttm.raw", "沪深300 PE 原始值", 70),
  ];
  const rows = (keys: string[], history = false) =>
    keys.map((key) => ({
      key,
      points: [
        ...(history
          ? [
              {
                trade_date: key.includes("000688.SH") ? 20200723 : 20100101,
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
        series: [{ key: "new_high_60d_share", label: "日值" }],
      },
      valuation,
    ]),
    cacheStatus: vi.fn(async () => ({ bytes: 0, firstDate: 20100101, latestDate: 20261106 })),
    getRecent: vi.fn(async (keys: string[]) => rows(keys)),
    getSeries: vi.fn(async (keys: string[]) => rows(keys, true)),
    getOverlay: vi.fn(async () => []),
    loadPreferences: vi.fn(async () => prefs),
    savePreference: vi.fn(async (field: string, value: unknown) => {
      prefs = readPreferences({ ...prefs, [field]: value });
    }),
    loadThresholds: vi.fn(async () => thresholds),
    saveThreshold: vi.fn(async () => thresholds),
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
  it("旧缓存依然以沪深300为默认，按要求列出并可切换六个指数", async () => {
    const api = fixture();
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    await within(nav).findByRole("button", { name: "指数估值" });
    expect(within(nav).getAllByRole("button")).toHaveLength(3);
    fireEvent.click(within(nav).getByRole("button", { name: "指数估值" }));
    const selector = screen.getByRole("combobox", { name: "选择指数" });
    expect(selector.textContent).toBe("沪深300");
    fireEvent.keyDown(selector, { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(
      FINANCE_VALUATION_INDICES.map(({ label }) => label),
    );
    fireEvent.click(screen.getByRole("option", { name: "科创50" }));
    await screen.findByText("数据不足10年（自2020-07起）");
    expect(api.savePreference).toHaveBeenCalledWith("valuationIndex", "000688.SH");
    expect(api.getSeries).toHaveBeenCalledWith([
      "valuation.000688.SH.pe_ttm.pct_10y",
      "valuation.000688.SH.pe_ttm.raw",
    ]);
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

  it("显示越线徽章、目录标记和一致的列表状态，编辑保留旧回差", async () => {
    const api = fixture({}, { new_high_60d_share: 70 });
    const value = await screen.findByRole("region", { name: "当前值" });
    await within(value).findByText("高于 45%");
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    expect(within(nav).getByRole("img", { name: "前5%成交额占比 越线" })).toBeTruthy();
    expect(within(nav).getByRole("img", { name: "创60日新高占比 越线" })).toBeTruthy();
    const fold = screen.getByRole("button", { name: "阈值（1）" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(fold);
    expect(screen.getByText("已越线")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "编辑 交易拥挤" }));
    expect(screen.queryByLabelText("回差")).toBeNull();
    fireEvent.change(screen.getByRole("spinbutton", { name: "阈值数值" }), {
      target: { value: "47" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() =>
      expect(api.saveThreshold).toHaveBeenCalledWith(
        expect.objectContaining({ level: 47, hysteresis: 5 }),
        "top",
      ),
    );
  });

  it("阈值按当前指数和估值指标汇总，图线仅使用当前窗口和口径", async () => {
    const api = fixture({ indicator: valuation.id }, { "valuation.000300.SH.pe_ttm.pct_10y": 85 });
    const value = await screen.findByRole("region", { name: "当前值" });
    await within(value).findByRole("heading", { name: "沪深300 · PE-TTM · 10年分位" });
    const fold = await screen.findByRole("button", { name: "阈值（2）" });
    fireEvent.click(fold);
    expect(screen.getByText(/沪深300 偏贵 · 10年分位 高于 80%/)).toBeTruthy();
    expect(screen.getByText(/沪深300 PE 原始值 · 原始值 高于 70/)).toBeTruthy();
    expect(screen.queryByText(/中证500 偏贵|沪深300 PB 偏贵/)).toBeNull();
    expect(await within(value).findByText("高于 80%")).toBeTruthy();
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
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(within(value).getByText("高于 80%")).toBeTruthy();
    expect(screen.getByText(/沪深300 偏贵 · 10年分位/)).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "原始值" }), { button: 0 });
    const raw = await screen.findByRole("img", { name: /原始值的历史折线图/ });
    expect(raw.getAttribute("data-lines")).toContain('"yAxis":70');
    expect(raw.getAttribute("data-lines")).not.toContain('"yAxis":80');
    expect(within(value).getByText("高于 80%")).toBeTruthy();
    expect(screen.getByText(/沪深300 偏贵 · 10年分位/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "编辑 沪深300 偏贵" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "阈值数值" }), {
      target: { value: "79" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() =>
      expect(api.saveThreshold).toHaveBeenCalledWith(
        expect.objectContaining({ series_key: "valuation.000300.SH.pe_ttm.pct_10y", level: 79 }),
        "hs-pe",
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "新增阈值" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "阈值数值" }), {
      target: { value: "55" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() =>
      expect(api.saveThreshold).toHaveBeenCalledWith(
        expect.objectContaining({ series_key: "valuation.000300.SH.pe_ttm.raw", level: 55 }),
        undefined,
      ),
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: "分位" }), { button: 0 });
    fireEvent.mouseDown(screen.getByRole("tab", { name: "PB" }), { button: 0 });
    fireEvent.click(await screen.findByRole("button", { name: "阈值（1）" }));
    expect(screen.getByText(/沪深300 PB 偏贵/)).toBeTruthy();
    const selector = screen.getByRole("combobox", { name: "选择指数" });
    fireEvent.keyDown(selector, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "科创50" }));
    fireEvent.click(await screen.findByRole("button", { name: "阈值（0）" }));
    expect(screen.getByText("暂无阈值")).toBeTruthy();
  });

  it("默认显示摘要，按键可展开和收起全文", async () => {
    fixture();
    const expand = await screen.findByRole("button", { name: "展开说明" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("region", { name: "说明全文" })).toBeNull();
    // 原生按钮的键盘激活以 click 派发。
    expand.focus();
    fireEvent.click(expand, { detail: 0 });
    expect(
      within(screen.getByRole("region", { name: "说明全文" })).getByText(/只有展开后才可见的全文/),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "收起说明" }), { detail: 0 });
    expect(screen.queryByRole("region", { name: "说明全文" })).toBeNull();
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
    expect(screen.getByRole("heading", { name: "金融指标", level: 1 })).toBeTruthy();
    await screen.findByText("数据截至 11-06");
  });
});

describe("顶部更新状态", () => {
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

  it("估值回填显示独立计数及当前指数", async () => {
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
    const label = await screen.findByText("回填估值 2/3");
    expect(label.getAttribute("title")).toBe("中证1000");
    const bar = screen.getByRole("progressbar", { name: "更新进度" });
    expect(bar.getAttribute("value")).toBe("2");
    expect(bar.getAttribute("max")).toBe("3");
    expect(bar.getAttribute("aria-valuetext")).toBe("回填估值 2/3，中证1000");
  });

  it("部分完成可展开详情", async () => {
    useFinanceState.setState({
      update: {
        status: "partial",
        revision: 1,
        diagnostic: { code: "NETWORK", message: "模拟一段历史待补" },
      },
    });
    fixture();
    const button = screen.getByRole("button", { name: "部分数据待补齐" });
    expect(screen.queryByText("模拟一段历史待补")).toBeNull();
    fireEvent.click(button);
    await screen.findByText("模拟一段历史待补");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByRole("alert")).toBeNull();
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
