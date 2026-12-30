import { describe, expect, it } from "vitest";
import { layoutProcessDistribution, type ProcessDistributionApp } from "./process-distribution";

function app(
  key: string,
  cpu: number,
  category: ProcessDistributionApp["category"] = "application",
) {
  return { key, label: `合成应用 ${key}`, cpu, memory: cpu * 16, category, processCount: 2 };
}

describe("进程分布矩形", () => {
  it("矩形面积与占用成比例，分类区域互不重叠且铺满图表", () => {
    const tiles = layoutProcessDistribution(
      [app("A", 48), app("B", 17), app("C", 5), app("D", 30, "background")],
      "cpu",
    );
    expect(tiles.map(({ key }) => key)).toEqual(["A", "B", "C", "D"]);
    expect(tiles.reduce((sum, { width, height }) => sum + width * height, 0)).toBeCloseTo(1);
    for (const [index, tile] of tiles.entries()) {
      expect(tile.width * tile.height).toBeCloseTo(tile.value / 100);
      expect(tile.x).toBeGreaterThanOrEqual(0);
      expect(tile.y).toBeGreaterThanOrEqual(0);
      expect(tile.x + tile.width).toBeLessThanOrEqual(1.00000001);
      expect(tile.y + tile.height).toBeLessThanOrEqual(1.00000001);
      for (const other of tiles.slice(index + 1)) {
        const width =
          Math.min(tile.x + tile.width, other.x + other.width) - Math.max(tile.x, other.x);
        const height =
          Math.min(tile.y + tile.height, other.y + other.height) - Math.max(tile.y, other.y);
        expect(width < 1e-9 || height < 1e-9).toBe(true);
      }
    }
  });

  it("小块归入各自分类的其他，合计占用和进程数", () => {
    const tiles = layoutProcessDistribution(
      [app("A", 80), app("B", 1), app("C", 0.5), app("D", 0.1, "windows")],
      "memory",
    );
    expect(tiles.filter(({ kind }) => kind === "other")).toEqual([
      expect.objectContaining({
        category: "application",
        label: "其他",
        processCount: 4,
        value: 24,
      }),
      expect.objectContaining({ category: "windows", label: "其他", processCount: 2, value: 1.6 }),
    ]);
  });

  it("占用排名变化和新程序加入时保留既有程序的格位，类别变化时避免覆盖", () => {
    const before = layoutProcessDistribution(
      [app("A", 66), app("B", 22), app("C", 12, "background")],
      "cpu",
    );
    const after = layoutProcessDistribution(
      [app("A", 17), app("B", 60), app("C", 30, "background"), app("D", 12)],
      "cpu",
      before,
    );
    expect(after.find(({ key }) => key === "A")?.slot).toBe(before[0]?.slot);
    expect(after.find(({ key }) => key === "B")?.slot).toBe(before[1]?.slot);
    expect(after.find(({ key }) => key === "A")?.value).toBe(17);
    const reclassified = layoutProcessDistribution(
      [app("A", 20, "background"), app("C", 40, "background")],
      "cpu",
      before,
    );
    expect(reclassified.map(({ key }) => key)).toEqual(["C", "A"]);
  });

  it("区分新块和已有块的占比阈值，减少边界波动", () => {
    const high = [app("A", 60), app("B", 38), app("C", 2.2)];
    const low = [app("A", 60), app("B", 38), app("C", 1.7)];
    const first = layoutProcessDistribution(high, "cpu");
    expect(first.some(({ key }) => key === "C")).toBe(true);
    expect(layoutProcessDistribution(low, "cpu").some(({ key }) => key === "C")).toBe(false);
    expect(layoutProcessDistribution(low, "cpu", first).some(({ key }) => key === "C")).toBe(true);
    expect(layoutProcessDistribution([app("A", 0), app("B", -3), app("C", NaN)], "cpu")).toEqual(
      [],
    );
  });
});
