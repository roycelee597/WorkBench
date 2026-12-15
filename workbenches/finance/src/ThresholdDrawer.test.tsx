// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FinanceIndicator, FinanceModuleThreshold } from "@workbench/sdk";
import { ThresholdDrawer } from "./ThresholdDrawer";

const raw = "valuation.000300.SH.pe_ttm.raw";
const fiveYears = "valuation.000300.SH.pe_ttm.pct_5y";
const tenYears = "valuation.000300.SH.pe_ttm.pct_10y";
const top5 = "top5_turnover_share";
const valuation: FinanceIndicator = {
  id: "index_valuation",
  name: "指数估值",
  group: "估值",
  order: 30,
  unit: "percent",
  series: [],
  dimensions: {
    indices: [{ value: "000300.SH", label: "沪深300" }],
    metrics: ["pe_ttm", "pb"],
    windows: ["5y", "10y", "all"],
    views: ["percentile", "raw"],
  },
};
const turnover: FinanceIndicator = {
  id: top5,
  name: "前5%成交额占比",
  group: "交易拥挤",
  order: 10,
  unit: "percent",
  series: [{ key: top5, label: "日值" }],
};
const threshold: FinanceModuleThreshold = {
  id: "valuation-threshold",
  indicator_id: valuation.id,
  series_key: tenYears,
  direction: "above",
  level: 80,
  hysteresis: 7,
  label: "保留旧备注",
  enabled: true,
};
const focus = () => document.activeElement;

afterEach(cleanup);
beforeEach(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

function openDrawer(
  options: Partial<Omit<ComponentProps<typeof ThresholdDrawer>, "open" | "onOpenChange">> = {},
) {
  const save = vi.fn<ComponentProps<typeof ThresholdDrawer>["save"]>(async () => undefined);
  const remove = vi.fn<ComponentProps<typeof ThresholdDrawer>["remove"]>(async () => undefined);

  function Host() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.focus();
            setOpen(true);
          }}
        >
          阈值
        </button>
        <button type="button">抽屉外的控件</button>
        <ThresholdDrawer
          title="沪深300 PE"
          indicator={valuation}
          seriesKey={raw}
          thresholds={[threshold]}
          currentBySeries={
            new Map([[tenYears, { trade_date: 20261106, value: 81, extra_json: null }]])
          }
          breached={new Set([threshold.id])}
          save={save}
          remove={remove}
          {...options}
          open={open}
          onOpenChange={setOpen}
        />
      </>
    );
  }

  render(<Host />);
  const trigger = screen.getByRole("button", { name: "阈值" });
  const outside = screen.getByRole("button", { name: "抽屉外的控件" });
  fireEvent.click(trigger);
  return { trigger, outside, save, remove };
}

describe("阈值抽屉", () => {
  it("显示模态，锁定焦点并在 Esc 关闭后还原到触发按钮", async () => {
    const { trigger, outside } = openDrawer();
    const drawer = screen.getByRole("dialog", { name: "阈值 · 沪深300 PE" });
    const add = within(drawer).getByRole("button", { name: "新增阈值" });
    const close = within(drawer).getByRole("button", { name: "关闭对话框" });

    expect(within(drawer).getByText("10年分位 高于 80%")).toBeTruthy();
    expect(within(drawer).getByText("已越线")).toBeTruthy();
    expect(focus()).toBe(close);
    add.focus();
    fireEvent.keyDown(add, { key: "Tab" });
    expect(focus()).toBe(close);
    outside.focus();
    expect(drawer.contains(focus())).toBe(true);

    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(focus()).toBe(trigger);
    });
  });

  it("默认使用当前显示序列并显示字段校验，允许改用其他估值口径", async () => {
    const { save } = openDrawer({ thresholds: [] });
    expect(screen.getByText(/暂无阈值/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "新增阈值" }));
    const level = screen.getByRole("spinbutton", { name: "阈值数值" });
    const series = screen.getByRole("combobox", { name: "窗口或口径" });
    expect(series.textContent).toBe("原始值");
    expect(focus()).toBe(level);

    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    const issue = screen.getByRole("alert");
    expect(issue.textContent).toBe("请输入有效的阈值数值。");
    expect(level.getAttribute("aria-invalid")).toBe("true");
    expect(level.getAttribute("aria-describedby")).toBe(issue.id);
    expect(save).not.toHaveBeenCalled();

    fireEvent.change(level, { target: { value: "35.5" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.keyDown(series, { key: "Enter" });
    const options = await screen.findAllByRole("option");
    expect(options.map(({ textContent }) => textContent)).toEqual([
      "原始值",
      "5年分位",
      "10年分位",
      "全历史分位",
    ]);
    fireEvent.click(screen.getByRole("option", { name: "5年分位" }));
    const direction = screen.getByRole("combobox", { name: "方向" });
    fireEvent.keyDown(direction, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: "低于" }));
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        {
          indicator_id: valuation.id,
          series_key: fiveYears,
          direction: "below",
          level: 35.5,
          hysteresis: 0,
          label: "",
          enabled: true,
        },
        undefined,
      );
      expect(screen.getByText(/暂无阈值/)).toBeTruthy();
    });
  });

  it("编辑保留原数值、备注、滞回和启用状态，且可单独切换启用状态", async () => {
    const { id, ...fields } = threshold;
    const { save } = openDrawer({ thresholds: [{ ...threshold, enabled: false }] });
    expect(screen.getByText("已停用")).toBeTruthy();
    expect(screen.queryByText("已越线")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑 保留旧备注" }));
    const level = screen.getByRole<HTMLInputElement>("spinbutton", { name: "阈值数值" });
    expect(level.value).toBe("80");
    expect(screen.getByRole("combobox", { name: "窗口或口径" }).textContent).toBe("10年分位");
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.change(level, { target: { value: "84" } });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await screen.findByRole("button", { name: "编辑 保留旧备注" });
    expect(save).toHaveBeenCalledExactlyOnceWith({ ...fields, level: 84, enabled: false }, id);

    fireEvent.click(screen.getByRole("button", { name: "已停用，启用 保留旧备注" }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(fields, id));
  });

  it("非估值表单不显示口径，取消不会保存", () => {
    const { save } = openDrawer({
      title: turnover.name,
      indicator: turnover,
      seriesKey: top5,
      thresholds: [],
    });
    fireEvent.click(screen.getByRole("button", { name: "新增阈值" }));
    expect(screen.queryByRole("combobox", { name: "窗口或口径" })).toBeNull();
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "51" } });
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByText(/暂无阈值/)).toBeTruthy();
  });

  it("删除需要二次确认，取消选项先获得焦点", async () => {
    const { remove } = openDrawer();
    const selectDelete = () =>
      fireEvent.click(screen.getByRole("button", { name: "删除 保留旧备注" }));
    selectDelete();
    const cancel = screen.getByRole("button", { name: "取消" });
    expect(focus()).toBe(cancel);
    expect(screen.getByText(/将删除「保留旧备注」/)).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(cancel);
    expect(remove).not.toHaveBeenCalled();
    selectDelete();
    fireEvent.click(screen.getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith(threshold.id));
  });
});
