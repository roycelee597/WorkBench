// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { LiveTrendChart } from "./LiveTrendChart";
import { LiveChartVisibility } from "./live-chart-visibility";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("跟随屏幕帧持续平移，在离开视口、减少动态效果和宿主隐藏时停下", () => {
  const timestamp = Date.parse("2026-12-27T12:00:00Z");
  const now = vi.spyOn(Date, "now").mockReturnValue(timestamp);
  const frame = vi.fn<(callback: FrameRequestCallback) => number>(() => 4);
  const cancel = vi.fn();
  const observation = vi.fn<(callback: (entries: { isIntersecting: boolean }[]) => void) => void>();
  vi.stubGlobal("requestAnimationFrame", frame);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        observation(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  const motion = { matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => motion);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(100);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  const chart = (shown: boolean) => (
    <LiveChartVisibility.Provider value={shown}>
      <LiveTrendChart
        label="CPU 性能曲线"
        reading="cpu"
        tone="teal"
        samples={[{ timestamp, intervalMs: 1000, values: { cpu: 25 } }]}
      />
    </LiveChartVisibility.Provider>
  );
  const panel = render(chart(true));
  const canvas = screen.getByRole("img", { name: "CPU 性能曲线" });
  const intersects = observation.mock.calls[0]?.[0];
  expect(frame).not.toHaveBeenCalled();
  act(() => intersects?.([{ isIntersecting: true }]));
  expect(frame).toHaveBeenCalledTimes(1);
  now.mockReturnValue(timestamp + 500);
  act(() => frame.mock.calls[0]?.[0](500));
  expect(canvas.style.transform).toBe("translateX(-5px)");
  act(() => intersects?.([{ isIntersecting: false }]));
  expect(cancel).toHaveBeenCalledTimes(1);

  motion.matches = true;
  const change = motion.addEventListener.mock.calls[0]?.[1] as (() => void) | undefined;
  act(() => {
    change?.();
    intersects?.([{ isIntersecting: true }]);
  });
  expect(frame).toHaveBeenCalledTimes(2);
  expect(canvas.style.transform).toBe("translateX(0px)");

  motion.matches = false;
  act(() => change?.());
  expect(frame).toHaveBeenCalledTimes(3);
  panel.rerender(chart(false));
  const latestObserver = observation.mock.calls.at(-1)?.[0];
  act(() => latestObserver?.([{ isIntersecting: true }]));
  expect(frame).toHaveBeenCalledTimes(3);
  expect(cancel).toHaveBeenCalledTimes(2);
});
