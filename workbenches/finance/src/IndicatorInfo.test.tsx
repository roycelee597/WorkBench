// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { IndicatorInfo } from "./IndicatorInfo";

const description = "**口径**：示例指标。\n\n**解读**：这里保留完整指标说明。";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("悬停可读完整说明，从按钮移入浮层后保留，离开后关闭", () => {
  vi.useFakeTimers();
  render(<IndicatorInfo text={description} />);
  const button = screen.getByRole("button", { name: "指标说明" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("region", { name: "指标说明全文" })).toBeNull();

  fireEvent.mouseEnter(button);
  const content = screen.getByRole("region", { name: "指标说明全文" });
  expect(button.getAttribute("aria-controls")).toBe(content.id);
  expect(within(content).getByText("口径").tagName).toBe("STRONG");
  expect(content.textContent).toContain("这里保留完整指标说明。");
  fireEvent.mouseLeave(button);
  fireEvent.mouseEnter(content);
  act(() => vi.advanceTimersByTime(300));
  expect(button.getAttribute("aria-expanded")).toBe("true");

  fireEvent.mouseLeave(content);
  act(() => vi.advanceTimersByTime(300));
  expect(button.getAttribute("aria-expanded")).toBe("false");
});

it("点按固定浮层，点按浮层外部关闭", () => {
  vi.useFakeTimers();
  render(
    <>
      <IndicatorInfo text={description} />
      <button type="button">页面其他操作</button>
    </>,
  );
  const button = screen.getByRole("button", { name: "指标说明" });
  fireEvent.mouseEnter(button);
  fireEvent.click(button);
  fireEvent.mouseLeave(button);
  act(() => vi.advanceTimersByTime(300));
  const content = screen.getByRole("region", { name: "指标说明全文" });
  fireEvent.click(within(content).getByText("解读"));
  expect(button.getAttribute("aria-expanded")).toBe("true");

  fireEvent.click(screen.getByRole("button", { name: "页面其他操作" }));
  expect(button.getAttribute("aria-expanded")).toBe("false");
});

it("原生按钮键盘激活可打开，浮层内按 Esc 关闭并返回焦点", () => {
  render(<IndicatorInfo text={description} />);
  const button = screen.getByRole("button", { name: "指标说明" });
  expect(button.tagName).toBe("BUTTON");
  button.focus();
  expect(document.activeElement).toBe(button);
  // 浏览器在 Enter 或 Space 激活原生按钮时派发 detail 为 0 的 click。
  fireEvent.click(button, { detail: 0 });
  const content = screen.getByRole("region", { name: "指标说明全文" });
  content.focus();
  expect(document.activeElement).toBe(content);
  fireEvent.keyDown(content, { key: "Escape" });
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(button);
});

it("在 900×600 窗口底部向上翻转并贴近右边界，位置变化后回到下方", () => {
  vi.stubGlobal("innerWidth", 900);
  vi.stubGlobal("innerHeight", 600);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(360);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(220);
  render(<IndicatorInfo text={description} />);
  const button = screen.getByRole("button", { name: "指标说明" });
  const rect = vi
    .spyOn(button, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(840, 530, 32, 32));
  fireEvent.click(button);
  const content = screen.getByRole("region", { name: "指标说明全文" });
  expect(content.style.left).toBe("532px");
  expect(content.style.top).toBe("304px");
  expect(content.style.maxHeight).toBe("516px");

  rect.mockReturnValue(new DOMRect(100, 40, 32, 32));
  fireEvent.resize(window);
  expect(content.style.left).toBe("100px");
  expect(content.style.top).toBe("78px");
  expect(content.style.maxHeight).toBe("514px");
});
