// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FinanceSettings } from "./FinanceSettings";

const state = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn(), busy: false }));
vi.mock("./api", () => ({
  financeApi: { loadFallback: state.load, saveFallback: state.save },
  displayFinanceError: (error: unknown) => (error instanceof Error ? error.message : "操作失败"),
  useFinanceState: (select: (value: { token: null; error: null }) => unknown) =>
    select({ token: null, error: null }),
  useFinanceCache: () => ({}),
  useFinanceUpdate: () => ({ status: state.busy ? "running" : "idle" }),
}));

beforeEach(() => {
  state.load.mockReset().mockResolvedValue(true);
  state.save.mockReset().mockResolvedValue(undefined);
  state.busy = false;
});
afterEach(cleanup);

it("备用源开关加载后可关闭，保存失败时保留原状态并报告错误", async () => {
  render(<FinanceSettings />);
  const checkbox = screen.getByRole("switch", { name: "Tushare 失败时使用 AKShare 备用源" });
  await waitFor(() => expect(checkbox).toHaveProperty("disabled", false));
  expect(checkbox.getAttribute("aria-checked")).toBe("true");
  expect(screen.getByText(/默认安装包不含该组件/)).toBeTruthy();
  fireEvent.click(checkbox);
  expect(state.save).toHaveBeenCalledWith(false);
  await waitFor(() => expect(checkbox.getAttribute("aria-checked")).toBe("false"));
  state.save.mockRejectedValueOnce(new Error("模拟设置写入失败"));
  fireEvent.click(checkbox);
  expect((await screen.findByRole("alert")).textContent).toBe("模拟设置写入失败");
  expect(checkbox.getAttribute("aria-checked")).toBe("false");
});

it("引擎运行时不修改本次运行的备用选项", async () => {
  state.busy = true;
  render(<FinanceSettings />);
  const checkbox = screen.getByRole("switch", { name: "Tushare 失败时使用 AKShare 备用源" });
  expect(checkbox).toHaveProperty("disabled", true);
  await waitFor(() => expect(state.load).toHaveBeenCalled());
  fireEvent.click(checkbox);
  expect(state.save).not.toHaveBeenCalled();
});
