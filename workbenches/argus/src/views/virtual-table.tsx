import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent, UIEvent } from "react";

const rowHeight = 30;
const overscan = 5;

export function useVirtualRows<T>(
  items: readonly T[],
  keyOf: (row: T) => string,
  selectedKey: string | null,
  onSelect: (row: T) => void,
) {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 270 });
  const first = Math.min(Math.floor(view.top / rowHeight), Math.max(0, items.length - 1));
  const last = Math.min(items.length, Math.ceil((view.top + view.height) / rowHeight));
  const start = Math.max(0, first - overscan);
  const end = Math.min(items.length, Math.max(first + 1, last) + overscan);
  const rows = items.slice(start, end).map((row, offset) => ({
    row,
    index: start + offset,
    key: keyOf(row),
  }));
  const chosen = selectedKey === null ? -1 : items.findIndex((row) => keyOf(row) === selectedKey);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const heading = element.querySelector("thead");
    function measure() {
      if (!element?.clientHeight) return;
      const height = Math.max(rowHeight, element.clientHeight - (heading?.offsetHeight ?? 0));
      setView((previous) =>
        previous.height === height && previous.top === element.scrollTop
          ? previous
          : { top: element.scrollTop, height },
      );
    }
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (heading) observer.observe(heading);
    return () => observer.disconnect();
  }, []);

  function reveal(index: number, animate: boolean) {
    const element = ref.current;
    if (!element || index < 0) return;
    const y = index * rowHeight;
    const top = element.scrollTop;
    const target = y < top ? y : Math.max(top, y + rowHeight - view.height);
    if (target === top) return;
    if (
      animate &&
      typeof element.scrollTo === "function" &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches
    ) {
      element.scrollTo({ top: target, behavior: "smooth" });
    } else {
      element.scrollTop = target;
    }
  }

  // 筛选或刷新可使选中项变换位置。键盘发起的滚动保持本次平滑行为。
  const lastSelection = useRef(-1);
  const keyboardTarget = useRef<string | null>(null);
  useEffect(() => {
    const indexMoved = lastSelection.current !== chosen;
    lastSelection.current = chosen;
    if (!indexMoved) return;
    if (keyboardTarget.current === selectedKey) {
      keyboardTarget.current = null;
      return;
    }
    // 读取真实容器，手动滚动过程中不反复拉回选中行。
    const element = ref.current;
    if (!element || chosen < 0) return;
    const y = chosen * rowHeight;
    if (y < element.scrollTop) element.scrollTop = y;
    else if (y + rowHeight > element.scrollTop + view.height) {
      element.scrollTop = y + rowHeight - view.height;
    }
  }, [chosen, selectedKey, view.height]);

  function onScroll(event: UIEvent<HTMLDivElement>) {
    const top = event.currentTarget.scrollTop;
    setView((previous) => (previous.top === top ? previous : { ...previous, top }));
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      !items.length ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      (event.target instanceof HTMLElement && event.target.closest("input, select, textarea"))
    )
      return;
    const page = Math.max(1, Math.floor(view.height / rowHeight));
    let next: number;
    switch (event.key) {
      case "ArrowUp":
        next = chosen < 0 ? first : chosen - 1;
        break;
      case "ArrowDown":
        next = chosen < 0 ? first : chosen + 1;
        break;
      case "PageUp":
        next = Math.max(chosen, first) - page;
        break;
      case "PageDown":
        next = Math.max(chosen, first) + page;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = items.length - 1;
        break;
      default:
        return;
    }
    const index = Math.min(items.length - 1, Math.max(0, next));
    const item = items[index];
    if (!item) return;
    event.preventDefault();
    if (index !== chosen) {
      keyboardTarget.current = keyOf(item);
      onSelect(item);
    }
    reveal(index, true);
  }

  return {
    rows,
    visible: rows.filter(({ index }) => index >= first && index < last),
    before: start * rowHeight,
    after: (items.length - end) * rowHeight,
    scrollProps: { ref, onScroll, onKeyDown, tabIndex: 0 },
  };
}

export function VirtualSpacer({ height, colSpan }: { height: number; colSpan: number }) {
  if (!height) return null;
  return (
    <tr aria-hidden="true" className="monitor-virtual-spacer">
      <td colSpan={colSpan} style={{ height }} />
    </tr>
  );
}
