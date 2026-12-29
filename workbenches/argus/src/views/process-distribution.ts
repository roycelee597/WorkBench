export const processDistributionCategories = [
  { id: "application", label: "应用" },
  { id: "background", label: "后台进程" },
  { id: "windows", label: "Windows 进程" },
] as const;

type ProcessCategory = (typeof processDistributionCategories)[number]["id"];
export type ProcessDistributionMetric = "cpu" | "memory";

export interface ProcessDistributionApp {
  key: string;
  label: string;
  processCount: number;
  category: ProcessCategory;
  cpu?: number | null | undefined;
  memory?: number | null | undefined;
}

interface Rectangle {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Share {
  key: string;
  kind: "app" | "other";
  label: string;
  processCount: number;
  category: ProcessCategory;
  value: number;
}

export type ProcessDistributionTile = Share & Rectangle & { slot: number };

type Slot = Share | undefined;

const maxAppsPerCategory = 12;
const minimumShare = 0.02;
const existingMinimumShare = 0.012;

function metricValue(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function sum(items: readonly Slot[]) {
  return items.reduce((total, item) => total + (item?.value ?? 0), 0);
}

function visibleShares(
  category: ProcessCategory,
  items: Share[],
  total: number,
  previousOrder: ReadonlyMap<string, number>,
) {
  // 已显示块在两条占比阈值之间保留，读数在边界附近波动时不会来回进出。
  items.sort((left, right) => {
    const stableValue = (item: Share) => item.value * (previousOrder.has(item.key) ? 1.12 : 1);
    return stableValue(right) - stableValue(left) || left.key.localeCompare(right.key);
  });
  const categoryShare = sum(items) / total;
  const visible = items
    .filter((item, index) => {
      const threshold = previousOrder.has(item.key) ? existingMinimumShare : minimumShare;
      return item.value / total >= threshold || (index === 0 && categoryShare >= 0.04);
    })
    .slice(0, maxAppsPerCategory);
  const visibleKeys = new Set(visible.map((item) => item.key));
  // 保留仍在图中的程序所用的格位，新程序填空。进程的出现和退出不改变其他块的切分树。
  const slots: Slot[] = Array.from({ length: maxAppsPerCategory + 1 });
  const unplaced: Share[] = [];
  for (const item of visible) {
    const previousSlot = previousOrder.get(item.key);
    if (previousSlot === undefined) unplaced.push(item);
    else slots[previousSlot] = item;
  }
  for (const item of unplaced) {
    const empty = slots.findIndex((slot) => slot === undefined);
    slots[empty] = item;
  }
  const remaining = items.filter((item) => !visibleKeys.has(item.key));
  if (remaining.length) {
    slots[maxAppsPerCategory] = {
      key: `other:${category}`,
      kind: "other",
      label: "其他",
      processCount: remaining.reduce((count, item) => count + item.processCount, 0),
      category,
      value: sum(remaining),
    };
  }
  return slots;
}

function divide(
  items: Slot[],
  rectangle: Rectangle,
  horizontal: boolean,
  tiles: ProcessDistributionTile[],
  firstSlot = 0,
) {
  const total = sum(items);
  if (!total) return;
  if (items.length === 1) {
    tiles.push({ ...items[0]!, ...rectangle, slot: firstSlot });
    return;
  }
  // 固定切分顺序和方向，只用新读数调整面积。同一批块的相对位置得以保留。
  const middle = Math.ceil(items.length / 2);
  const first = items.slice(0, middle);
  const second = items.slice(middle);
  const fraction = sum(first) / total;
  if (horizontal) {
    const width = rectangle.width * fraction;
    divide(first, { ...rectangle, width }, false, tiles, firstSlot);
    divide(
      second,
      { ...rectangle, x: rectangle.x + width, width: rectangle.width - width },
      false,
      tiles,
      firstSlot + middle,
    );
  } else {
    const height = rectangle.height * fraction;
    divide(first, { ...rectangle, height }, true, tiles, firstSlot);
    divide(
      second,
      { ...rectangle, y: rectangle.y + height, height: rectangle.height - height },
      true,
      tiles,
      firstSlot + middle,
    );
  }
}

export function layoutProcessDistribution(
  apps: readonly ProcessDistributionApp[],
  metric: ProcessDistributionMetric,
  previous: readonly ProcessDistributionTile[] = [],
) {
  const groups: Record<ProcessCategory, Share[]> = { application: [], background: [], windows: [] };
  const previousOrders = {
    application: new Map<string, number>(),
    background: new Map<string, number>(),
    windows: new Map<string, number>(),
  };
  for (const tile of previous) {
    if (tile.kind === "app") previousOrders[tile.category].set(tile.key, tile.slot);
  }
  let total = 0;
  for (const app of apps) {
    const { key, label, processCount, category } = app;
    const value = metricValue(app[metric]);
    if (!value) continue;
    groups[category].push({ key, kind: "app", label, processCount, category, value });
    total += value;
  }
  const tiles: ProcessDistributionTile[] = [];
  if (!total) return tiles;
  let x = 0;
  for (const { id } of processDistributionCategories) {
    const items = groups[id];
    if (!items.length) continue;
    const width = sum(items) / total;
    divide(
      visibleShares(id, items, total, previousOrders[id]),
      { x, y: 0, width, height: 1 },
      false,
      tiles,
    );
    x += width;
  }
  return tiles;
}

export function nextDistributionTile(
  tiles: readonly ProcessDistributionTile[],
  current: ProcessDistributionTile,
  key: string,
) {
  if (key === "Home" || key === "PageUp") return tiles[0];
  if (key === "End" || key === "PageDown") return tiles.at(-1);
  const horizontal = key === "ArrowLeft" || key === "ArrowRight";
  if (!horizontal && key !== "ArrowUp" && key !== "ArrowDown") return undefined;
  const sign = key === "ArrowRight" || key === "ArrowDown" ? 1 : -1;
  const centerX = current.x + current.width / 2;
  const centerY = current.y + current.height / 2;
  let target: ProcessDistributionTile | undefined;
  let shortest = Infinity;
  for (const tile of tiles) {
    const deltaX = tile.x + tile.width / 2 - centerX;
    const deltaY = tile.y + tile.height / 2 - centerY;
    const forward = (horizontal ? deltaX : deltaY) * sign;
    const lateral = horizontal ? deltaY : deltaX;
    if (forward <= 0) continue;
    const distance = Math.hypot(forward, lateral * 1.5);
    if (distance < shortest) {
      shortest = distance;
      target = tile;
    }
  }
  return target;
}
