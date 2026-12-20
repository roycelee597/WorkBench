import type { ArgusEmbedBounds } from "./argus-embed-api";

export function argusEmbedBounds(element: HTMLElement): ArgusEmbedBounds | null {
  const rect = element.getBoundingClientRect();
  const { devicePixelRatio: scale } = window;
  // 子窗口始终限制在 WebView 当前可见的客户区，边界取 CSS 像素。
  const x = Math.max(0, rect.left);
  const y = Math.max(0, rect.top);
  const width = Math.min(window.innerWidth, rect.right) - x;
  const height = Math.min(window.innerHeight, rect.bottom) - y;
  if (width <= 0 || height <= 0 || document.visibilityState === "hidden") return null;
  return { x, y, width, height, scale };
}

export function observeArgusEmbedLayout(onChange: () => void, element: HTMLElement) {
  const observer = new ResizeObserver(onChange);
  observer.observe(element);
  window.addEventListener("resize", onChange);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", onChange);
  viewport?.addEventListener("scroll", onChange);
  document.addEventListener("visibilitychange", onChange);

  let density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  function changedDensity() {
    density.removeEventListener("change", changedDensity);
    density = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    density.addEventListener("change", changedDensity);
    onChange();
  }
  density.addEventListener("change", changedDensity);

  return () => {
    observer.disconnect();
    window.removeEventListener("resize", onChange);
    viewport?.removeEventListener("resize", onChange);
    viewport?.removeEventListener("scroll", onChange);
    document.removeEventListener("visibilitychange", onChange);
    density.removeEventListener("change", changedDensity);
  };
}
