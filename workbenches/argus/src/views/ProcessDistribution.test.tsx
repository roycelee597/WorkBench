// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProcessDistribution, type ProcessDistributionApp } from "./ProcessDistribution";

afterEach(cleanup);

const apps: ProcessDistributionApp[] = [
  {
    key: "app-a",
    label: "合成翻译器",
    processCount: 4,
    category: "application",
    cpu: 48,
    memory: 512,
  },
  {
    key: "app-b",
    label: "合成编辑器",
    processCount: 2,
    category: "application",
    cpu: 25,
    memory: 64,
  },
  {
    key: "background-a",
    label: "合成服务",
    processCount: 1,
    category: "background",
    cpu: 22,
    memory: 256,
  },
  {
    key: "background-b",
    label: "合成辅助",
    processCount: 6,
    category: "background",
    cpu: 0.1,
    memory: 1,
  },
  {
    key: "windows-a",
    label: "合成系统进程",
    processCount: 2,
    category: "windows",
    cpu: 10,
    memory: 32,
  },
];

it("可切到内存或双指标，同时在双指标间切换左右和上下", () => {
  const view = render(<ProcessDistribution apps={apps} onSelect={vi.fn()} />);
  const metric = within(screen.getByRole("group", { name: "分布指标" }));
  expect(view.container.querySelector('[data-distribution-metric="cpu"]')).not.toBeNull();
  fireEvent.click(metric.getByRole("button", { name: "内存" }));
  expect(view.container.querySelector('[data-distribution-metric="cpu"]')).toBeNull();
  expect(view.container.querySelector('[data-distribution-metric="memory"]')).not.toBeNull();
  fireEvent.click(metric.getByRole("button", { name: "CPU 与内存" }));
  expect(view.container.querySelectorAll("[data-distribution-metric]")).toHaveLength(2);
  const arrangement = within(screen.getByRole("group", { name: "分布排列" }));
  expect(view.container.querySelector('[data-arrangement="side"]')).not.toBeNull();
  fireEvent.click(arrangement.getByRole("button", { name: "上下" }));
  expect(view.container.querySelector('[data-arrangement="stacked"]')).not.toBeNull();
  fireEvent.click(arrangement.getByRole("button", { name: "左右" }));
  expect(view.container.querySelector('[data-arrangement="side"]')).not.toBeNull();
});

it("程序块可以选中，其他块可查看合计但不打开进程", () => {
  const select = vi.fn();
  const view = render(<ProcessDistribution apps={apps} onSelect={select} selectedKey="app-a" />);
  const app = screen.getByRole("button", { name: /合成翻译器/ });
  expect(app.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(app);
  expect(select).toHaveBeenCalledExactlyOnceWith("app-a");

  const other = screen.getByRole("button", { name: /其他.*后台进程.*0\.1%.*6 个进程/ });
  fireEvent.pointerOver(other);
  expect(screen.getByRole("tooltip").textContent).toMatch(/其他.*CPU 0\.1%.*6 个进程/u);
  fireEvent.click(other);
  expect(select).toHaveBeenCalledTimes(1);
  expect(
    view.container.querySelectorAll('[data-category="windows"][data-distribution-tile]'),
  ).toHaveLength(1);
});

it("悬停时仍显示最新读数，离开后恢复调整矩形且保留 DOM 项", () => {
  const select = vi.fn();
  const view = render(<ProcessDistribution apps={apps} onSelect={select} />);
  const app = screen.getByRole<HTMLButtonElement>("button", { name: /合成翻译器/ });
  const before = app.getAttribute("style");
  fireEvent.pointerOver(app);
  expect(screen.getByRole("status").textContent).toBe("布局已暂停");
  expect(screen.getByRole("tooltip").textContent).toMatch(/合成翻译器.*CPU 48%.*4 个进程/u);

  const next = apps.map((sample) => (sample.key === "app-a" ? { ...sample, cpu: 96 } : sample));
  view.rerender(<ProcessDistribution apps={next} onSelect={select} />);
  expect(app.getAttribute("style")).toBe(before);
  expect(screen.getByRole("tooltip").textContent).toMatch(/CPU 96%/u);
  fireEvent.pointerOut(app, { relatedTarget: document.body });
  expect(screen.queryByRole("status")).toBeNull();
  expect(app.getAttribute("style")).not.toBe(before);
  expect(screen.getByRole("button", { name: /合成翻译器/ })).toBe(app);
});

it("支持方向键移动到相邻矩形，Home 和 End 跳到首尾", () => {
  render(<ProcessDistribution apps={apps} onSelect={vi.fn()} />);
  const first = screen.getByRole("button", { name: /合成翻译器/ });
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /合成编辑器/ }));
  fireEvent.keyDown(document.activeElement!, { key: "End" });
  expect(document.activeElement).toBe(screen.getByRole("button", { name: /合成系统进程/ }));
  fireEvent.keyDown(document.activeElement!, { key: "Home" });
  expect(document.activeElement).toBe(first);
});
