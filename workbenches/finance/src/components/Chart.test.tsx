// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Chart } from "./Chart";

const { instance } = vi.hoisted(() => ({
  instance: {
    setOption: vi.fn(),
    on: vi.fn<(topic: string, callback: (event: unknown) => void) => void>(),
    off: vi.fn(),
    isDisposed: vi.fn(() => false),
    resize: vi.fn(),
    dispose: vi.fn(),
  },
}));

vi.mock("echarts/core", async (load) => ({
  ...(await load<typeof import("echarts/core")>()),
  init: () => instance,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("图例只处理当前指数的收盘线，并在切换指数后替换事件监听", () => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const onOverlay = vi.fn();
  const { rerender } = render(
    <Chart option={{}} label="估值历史" overlayName="红利低波 收盘" onOverlay={onOverlay} />,
  );
  const initial = instance.on.mock.lastCall?.[1];
  expect(initial).toBeTypeOf("function");
  initial?.({ name: "估值历史", selected: { "红利低波 收盘": false } });
  expect(onOverlay).not.toHaveBeenCalled();
  initial?.({ name: "红利低波 收盘", selected: { "红利低波 收盘": false } });
  expect(onOverlay).toHaveBeenCalledExactlyOnceWith(false);

  rerender(<Chart option={{}} label="估值历史" overlayName="科创50 收盘" onOverlay={onOverlay} />);
  expect(instance.off).toHaveBeenCalledWith("legendselectchanged", initial);
  const current = instance.on.mock.lastCall?.[1];
  expect(current).toBeTypeOf("function");
  expect(current).not.toBe(initial);
  current?.({ name: "红利低波 收盘", selected: { "红利低波 收盘": true } });
  expect(onOverlay).toHaveBeenCalledTimes(1);
  current?.({ name: "科创50 收盘", selected: { "科创50 收盘": true } });
  expect(onOverlay).toHaveBeenLastCalledWith(true);
});
