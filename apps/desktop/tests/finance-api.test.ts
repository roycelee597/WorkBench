// @vitest-environment jsdom
import { createWorkbenchSdk, FINANCE_VALUATION_INDICES } from "@workbench/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FinancePoint, IndicatorMeta } from "../src/core/finance/finance-reader";
import { FINANCE_WORKBENCH } from "../src/core/finance/finance-target";
import { fixture } from "./memory-database";

const bridge = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  data: vi.fn(),
  indicators: vi.fn(),
  recent: vi.fn(),
  series: vi.fn(),
  overlay: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: bridge.invoke, isTauri: () => true }));
vi.mock("@tauri-apps/api/event", () => ({ listen: bridge.listen }));
vi.mock("../src/core/repositories/initialize", () => ({
  initializeDataLayer: bridge.data,
}));
vi.mock("../src/core/finance/finance-reader", () => ({
  FinanceReader: class {
    listIndicators = bridge.indicators;
    getRecent = bridge.recent;
    getSeries = bridge.series;
    getOverlay = bridge.overlay;
    getStatus = vi.fn();
    resume = vi.fn();
    suspendForRebuild = vi.fn(async () => undefined);
  },
}));

const key = "top5_turnover_share";
const metadata: IndicatorMeta = {
  id: key,
  name: "前5%成交额占比",
  group: "交易拥挤",
  order: 1,
  unit: "percent",
  series: [{ key, label: "日值" }],
  default_thresholds: [
    {
      default_key: "top5",
      series_key: key,
      direction: "above",
      level: 45,
      hysteresis: 1,
      label: "交易拥挤",
    },
  ],
};

describe("金融宿主更新和阈值管理", () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  let module: typeof import("../src/core/finance/finance-host");
  let prices: FinancePoint[];
  let receive: (event: { payload: string }) => void;
  let stop: () => void;
  const send = (event: object) => receive({ payload: JSON.stringify(event) });

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    f = await fixture();
    await f.data.settings.setValue("finance.initial_backfill_confirmed", true);
    prices = [{ trade_date: 20261102, value: 44, extra_json: null }];
    stop = () => undefined;
    bridge.data.mockResolvedValue(f.data);
    bridge.indicators.mockResolvedValue([metadata]);
    bridge.recent.mockImplementation(async (keys: string[]) =>
      keys.map((seriesKey) => ({ key: seriesKey, points: seriesKey === key ? prices : [] })),
    );
    bridge.series.mockResolvedValue([]);
    bridge.overlay.mockResolvedValue([]);
    bridge.invoke.mockImplementation(async (command: string) => {
      if (command === "finance_token_status") return { configured: true, tail: "test" };
      if (command === "module_engine_call") return { taskId: "synthetic-task" };
      throw new Error("意外原生命令：" + command);
    });
    bridge.listen.mockImplementation(async (_event: string, callback: typeof receive) => {
      receive = callback;
      return () => undefined;
    });
    module = await import("../src/core/finance/finance-host");
  });

  afterEach(() => {
    stop();
    f.db.close();
  });

  it("备用源默认开启，保存后实际传给引擎，并跨入口重载保持", async () => {
    expect(await module.financeOperations.loadFallback()).toBe(true);
    await module.financeOperations.saveFallback(false);
    expect(await f.data.settings.getValue("finance.akshare_fallback")).toBe(false);
    await module.financeWrite(module.financeOperations.requestUpdate);
    expect(bridge.invoke).toHaveBeenCalledWith("module_engine_call", {
      id: FINANCE_WORKBENCH,
      method: "start",
      params: { input: { operation: "update", mode: "auto", akshareFallback: false } },
    });
    send({ type: "engine_exit", code: 0, cancelled: false });
    vi.resetModules();
    const restarted = await import("../src/core/finance/finance-host");
    expect(await restarted.financeOperations.loadFallback()).toBe(false);
    await restarted.financeOperations.saveFallback(true);
    await restarted.financeWrite(restarted.financeOperations.requestUpdate);
    expect(bridge.invoke).toHaveBeenLastCalledWith("module_engine_call", {
      id: FINANCE_WORKBENCH,
      method: "start",
      params: { input: { operation: "update", mode: "auto", akshareFallback: true } },
    });
  });

  it.each([
    { outcome: "ok", code: 0, cancelled: false, status: "complete" },
    { outcome: "partial", code: 0, cancelled: false, status: "partial" },
    { outcome: "failed", code: 4, cancelled: false, status: "failed" },
    { outcome: undefined, code: 130, cancelled: true, status: "idle" },
    { outcome: undefined, code: 1, cancelled: false, status: "failed" },
  ])(
    "发布越线值后一轮更新为 $status，仍没有生成提醒",
    async ({ outcome, code, cancelled, status }) => {
      const reminder = await f.data.reminders.create({ title: "已有综合提醒" });
      const [threshold] = await module.financeWrite(module.financeOperations.loadThresholds);
      stop = module.financeHost.startRuntime(false);

      await module.financeWrite(module.financeOperations.requestUpdate);
      prices.push({ trade_date: 20261103, value: 46, extra_json: null });
      send({ type: "indicator_updated", indicator: key, through: "20261103" });
      if (outcome) send({ type: "done", status: outcome, new_dates: {}, through: {} });
      send({ type: "engine_exit", code, cancelled });

      await expect(module.financeWrite(module.financeOperations.loadThresholds)).resolves.toEqual([
        threshold,
      ]);
      expect(module.financeOperations.snapshot().update.status).toBe(status);
      expect(bridge.recent).not.toHaveBeenCalled();
      expect(bridge.series).not.toHaveBeenCalled();
      expect(await f.data.reminders.list()).toEqual([reminder]);
      expect(await f.db.select("SELECT id FROM finance_alert_states")).toEqual([]);
    },
  );

  it("加载默认阈值幂等，保存与删除无需读取行情，并保留旧回差字段", async () => {
    const [threshold] = await module.financeWrite(module.financeOperations.loadThresholds);
    expect(await module.financeWrite(module.financeOperations.loadThresholds)).toEqual([threshold]);
    const { indicator_id, series_key, direction, level, enabled, hysteresis } = threshold!;
    const saved = await module.financeOperations.saveThreshold(
      { indicator_id, series_key, direction, level, enabled, hysteresis, label: "可保存" },
      threshold!.id,
    );
    expect(saved[0]).toMatchObject({ label: "可保存", hysteresis: 1 });
    await expect(module.financeOperations.deleteThreshold(threshold!.id)).resolves.toEqual([]);
    await expect(module.financeWrite(module.financeOperations.loadThresholds)).resolves.toEqual([]);
    expect(bridge.recent).not.toHaveBeenCalled();
    expect(bridge.series).not.toHaveBeenCalled();
    expect(await f.data.reminders.list()).toEqual([]);
  });

  it("七个指数均可保存偏好和阈值，旧缓存未补齐也允许已知估值序列", async () => {
    const { financeMethods } = await import("../src/runtime/finance-methods");
    const methods = financeMethods(FINANCE_WORKBENCH, {
      active: () => true,
      permissions: () => ["finance"],
    });
    const preference = methods["finance.savePreference"]!;
    for (const { value } of FINANCE_VALUATION_INDICES) {
      await preference.execute({ field: "valuationIndex", value });
      expect(await f.data.settings.getValue("finance.valuation_index")).toBe(value);
      const series_key = `valuation.${value}.pb.pct_10y`;
      await expect(
        module.financeOperations.saveThreshold({
          indicator_id: "index_valuation",
          series_key,
          direction: "above",
          level: 80,
          enabled: true,
          hysteresis: 0,
          label: "",
        }),
      ).resolves.toContainEqual(expect.objectContaining({ series_key }));
    }
    expect(FINANCE_VALUATION_INDICES.map(({ value }) => value)).toEqual([
      "000300.SH",
      "000905.SH",
      "000852.SH",
      "000001.SH",
      "399006.SZ",
      "000688.SH",
      "H30269.CSI",
    ]);
    await expect(
      preference.execute({ field: "valuationIndex", value: "999999.SH" }),
    ).rejects.toThrow();
  });

  it("叠加查询接受无参数和七只登记指数，拒绝其他代码及非法参数", async () => {
    const { financeMethods } = await import("../src/runtime/finance-methods");
    const { ModuleBridge, ModuleRateLimiter } = await import("../src/runtime/bridge");
    const permissions = () => ["finance"];
    const methods = financeMethods(FINANCE_WORKBENCH, {
      active: () => true,
      permissions,
    });
    const channel = crypto.randomUUID();
    const host = new ModuleBridge({
      source: () => window,
      channel,
      permissions,
      methods,
      limiter: new ModuleRateLimiter(),
    });
    const sdk = createWorkbenchSdk({
      channel,
      timeoutMs: 1_000,
      send: (data, port) => {
        void host.receive({ origin: "null", source: window, data, ports: [port] });
      },
    });

    try {
      await expect(sdk.finance.getOverlay()).resolves.toEqual([]);
      expect(bridge.overlay).toHaveBeenLastCalledWith(undefined);
      for (const { value: index } of FINANCE_VALUATION_INDICES) {
        await expect(sdk.finance.getOverlay({ index })).resolves.toEqual([]);
        expect(bridge.overlay).toHaveBeenLastCalledWith(index);
      }
      bridge.overlay.mockClear();

      for (const index of ["999999.SH", "H30269.SH", "H30268.CSI"]) {
        await expect(sdk.finance.getOverlay({ index })).rejects.toMatchObject({
          code: "INVALID_REQUEST",
        });
      }
      const route = methods["finance.getOverlay"]!;
      for (const params of [{ index: 300 }, { index: null }, { unexpected: true }]) {
        await expect(route.execute(params)).rejects.toMatchObject({ code: "INVALID_REQUEST" });
      }
      expect(bridge.overlay).not.toHaveBeenCalled();
    } finally {
      sdk.dispose();
      host.close();
    }
  });

  it.each([
    "valuation.999999.SH.pb.pct_10y",
    "valuation.H30268.CSI.pb.pct_10y",
    "valuation.H30269.SH.pb.pct_10y",
    "valuation.H30269.CSI.roe.pct_10y",
    "valuation.H30269.CSI.pb.pct_20y",
    "valuation.H30269.CSI.pb.raw.extra",
  ])("即使缓存元数据列出 %s，仍拒绝保存非法估值阈值", async (series_key) => {
    bridge.indicators.mockResolvedValue([
      { ...metadata, id: "index_valuation", series: [{ key: series_key, label: "无效口径" }] },
    ]);
    await expect(
      module.financeOperations.saveThreshold({
        indicator_id: "index_valuation",
        series_key,
        direction: "above",
        level: 80,
        enabled: true,
        hysteresis: 0,
        label: "",
      }),
    ).rejects.toThrow("有效序列");
    await expect(f.data.financeThresholds.list()).resolves.toEqual([]);
  });
});
