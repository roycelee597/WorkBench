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

    expect(drawer.querySelector(".finance-threshold-rule")?.textContent).toBe(
      "保留旧备注 · 10年分位 高于 80%",
    );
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

  it("默认使用当前显示序列，可新增备注并切换估值口径", async () => {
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
    const note = screen.getByRole("textbox", { name: "备注（可选）" });
    expect(note.getAttribute("placeholder")).toBe("如：交易拥挤");
    fireEvent.change(note, { target: { value: "  估值偏低  " } });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() => {
      expect(save).toHaveBeenCalledWith(
        {
          indicator_id: valuation.id,
          series_key: fiveYears,
          direction: "below",
          level: 35.5,
          hysteresis: 0,
          label: "估值偏低",
          enabled: true,
        },
        undefined,
      );
      expect(screen.getByText(/暂无阈值/)).toBeTruthy();
    });
  });

  it("编辑回填现有备注和数值，保存时保留滞回和启用状态", async () => {
    const { id, ...fields } = threshold;
    const { save } = openDrawer({ thresholds: [{ ...threshold, enabled: false }] });
    expect(screen.getByText("已停用")).toBeTruthy();
    expect(screen.queryByText("已越线")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "编辑 保留旧备注" }));
    const level = screen.getByRole<HTMLInputElement>("spinbutton", { name: "阈值数值" });
    expect(level.value).toBe("80");
    expect(screen.getByRole("combobox", { name: "窗口或口径" }).textContent).toBe("10年分位");
    const note = screen.getByRole<HTMLInputElement>("textbox", { name: "备注（可选）" });
    expect(note.value).toBe("保留旧备注");

    fireEvent.change(level, { target: { value: "84" } });
    fireEvent.change(note, { target: { value: "更新后的备注" } });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await screen.findByRole("button", { name: "编辑 保留旧备注" });
    expect(save).toHaveBeenCalledExactlyOnceWith(
      { ...fields, level: 84, label: "更新后的备注", enabled: false },
      id,
    );
  });

  it("状态徽标仅展示，空备注使用条件作为开关名称且不出现分隔符", async () => {
    const item = { ...threshold, enabled: false, label: "  " };
    const { id, ...fields } = item;
    const { save } = openDrawer({ thresholds: [item] });
    const row = screen.getByRole("listitem");
    expect(row.getAttribute("data-enabled")).toBe("false");
    expect(row.querySelector(".finance-threshold-rule")?.textContent).toBe("10年分位 高于 80%");
    const badge = within(row).getByText("已停用");
    expect(badge.closest("button")).toBeNull();
    expect(badge.getAttribute("aria-live")).toBe("polite");
    fireEvent.click(badge);
    expect(save).not.toHaveBeenCalled();
    const toggle = within(row).getByRole("switch", {
      name: "启用阈值：10年分位 高于 80%",
      checked: false,
    });
    expect(toggle.getAttribute("aria-describedby")).toBe(badge.id);
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(save).toHaveBeenCalledExactlyOnceWith({ ...fields, enabled: true }, id),
    );
  });

  it("新备注限制为 20 字，超过限制时在备注下提示", async () => {
    const { save } = openDrawer({ thresholds: [] });
    fireEvent.click(screen.getByRole("button", { name: "新增阈值" }));
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "80" } });
    const note = screen.getByRole<HTMLInputElement>("textbox", { name: "备注（可选）" });
    const twenty = "字".repeat(20);
    expect(note.maxLength).toBe(20);
    const submit = screen.getByRole("button", { name: "保存阈值" });
    fireEvent.change(note, { target: { value: `${twenty}长` } });
    fireEvent.click(submit);
    const error = screen.getByRole("alert");
    expect(error.textContent).toBe("备注最多 20 字。");
    expect(note.getAttribute("aria-describedby")).toBe(error.id);
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(note, { target: { value: twenty } });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ label: twenty }), undefined),
    );
  });

  it("编辑已有超长备注时，可以原样保留并保存其他字段", async () => {
    const label = "旧".repeat(21);
    const { save } = openDrawer({ thresholds: [{ ...threshold, label }] });
    fireEvent.click(screen.getByRole("button", { name: `编辑 ${label}` }));
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(label);
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "85" } });
    fireEvent.click(screen.getByRole("button", { name: "保存阈值" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({ level: 85, label }),
        threshold.id,
      ),
    );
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
    expect(screen.getByRole("textbox", { name: "备注（可选）" })).toBeTruthy();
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
