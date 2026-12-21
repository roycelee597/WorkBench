import type { ArgusOverlayBounds } from "./argus-overlay-api";

export function argusOverlayBounds(element: HTMLElement): ArgusOverlayBounds | null {
  const rect = element.getBoundingClientRect();
  // 宿主用主窗口的客户区原点和 DPI 将 CSS 像素换成屏幕坐标。
  const x = Math.max(0, rect.left);
  const y = Math.max(0, rect.top);
  const width = Math.min(window.innerWidth, rect.right) - x;
  const height = Math.min(window.innerHeight, rect.bottom) - y;
  if (width <= 0 || height <= 0 || document.visibilityState === "hidden") return null;
  return { x, y, width, height, scale: window.devicePixelRatio };
}

export function observeArgusOverlayLayout(onChange: () => void, element: HTMLElement) {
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
