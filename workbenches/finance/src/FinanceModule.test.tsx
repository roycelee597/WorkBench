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

vi.mock("./components/Chart", () => ({
  Chart: ({ label }: { label: string }) => <div role="img" aria-label={label} />,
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

function fixture(preferences: Partial<FinancePreferences> = {}) {
  let prefs = readPreferences(preferences);
  const thresholds = [
    threshold("top", top5.id, "交易拥挤"),
    threshold("hs-pe", "valuation.000300.SH.pe_ttm.pct_10y", "沪深300 偏贵", 80),
    threshold("hs-pb", "valuation.000300.SH.pb.pct_10y", "沪深300 PB 偏贵", 75),
    threshold("other", "valuation.000905.SH.pe_ttm.pct_10y", "中证500 偏贵", 80),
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
        { trade_date: 20261106, value: key === top5.id ? 50 : 61, extra_json: null },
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

  it("显示越线徽章、目录标记和一致的列表状态，编辑保留旧回差", async () => {
    const api = fixture();
    const value = await screen.findByRole("region", { name: "当前值" });
    await within(value).findByText("高于 45%");
    const nav = screen.getByRole("navigation", { name: "指标目录" });
    expect(within(nav).getByRole("img", { name: "阈值越线" })).toBeTruthy();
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

  it("阈值折叠区只计入当前指数、指标和显示序列", async () => {
    fixture({ indicator: valuation.id });
    const fold = await screen.findByRole("button", { name: "阈值（1）" });
    fireEvent.click(fold);
    expect(screen.getByText(/沪深300 偏贵/)).toBeTruthy();
    expect(screen.queryByText(/中证500 偏贵|沪深300 PB 偏贵/)).toBeNull();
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
        progress: { done: 2, total: 8, current: "合成指数", eta_seconds: 12 },
      },
    });
    const api = fixture();
    await screen.findByText("数据截至 11-06");
    expect(screen.getByText("更新中…")).toBeTruthy();
    expect(screen.getByRole("progressbar", { name: "更新进度" }).getAttribute("value")).toBe("2");
    expect(screen.queryByRole("button", { name: "停止更新" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更新选项" }));
    fireEvent.click(screen.getByRole("button", { name: "停止更新" }));
    expect(api.cancelUpdate).toHaveBeenCalledOnce();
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
    "状态 %s 可重试或聚焦凭据设置",
    async (code) => {
      useFinanceState.setState({
        ...(code === "TOKEN_MISSING" ? { token: { configured: false, tail: null } } : {}),
        update: { status: "failed", revision: 0, diagnostic: { code, message: "模拟更新失败" } },
      });
      const api = fixture();
      const alert = await screen.findByRole("alert");
      fireEvent.click(within(alert).getByRole("button", { name: "重试" }));
      expect(api.requestUpdate).toHaveBeenCalled();
      fireEvent.click(within(alert).getByRole("button", { name: "去设置" }));
      expect(document.activeElement).toBe(screen.getByLabelText("Tushare token"));
      await screen.findByText(/最早/);
    },
  );
});
