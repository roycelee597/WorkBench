import { useContext, useEffect, useMemo, useRef } from "react";
import { LiveChartVisibility } from "./live-chart-visibility";
import { clockText, type LiveSample, type Reading, type Tone } from "./readings";
import { liveSegments, liveWindowMs } from "./use-live-samples";

type DrawFrame = (now: number) => void;
const visibleCharts = new Set<DrawFrame>();
const chartFrameMs = 1_000 / 60;
let pendingFrame: number | undefined;
let nextFrameAt = 0;

function renderFrame(at: number) {
  pendingFrame = undefined;
  // 高频屏仍和屏幕刷新对齐，并把重绘上限维持在约每秒 60 次。
  if (at + 0.75 >= nextFrameAt) {
    nextFrameAt =
      nextFrameAt && at - nextFrameAt < chartFrameMs * 2
        ? nextFrameAt + chartFrameMs
        : at + chartFrameMs;
    const now = Date.now();
    for (const update of visibleCharts) update(now);
  }
  if (visibleCharts.size) pendingFrame = requestAnimationFrame(renderFrame);
}

function updateAnimation(update: DrawFrame, active: boolean) {
  if (active) {
    visibleCharts.add(update);
    pendingFrame ??= requestAnimationFrame(renderFrame);
  } else {
    visibleCharts.delete(update);
    if (!visibleCharts.size && pendingFrame !== undefined) {
      cancelAnimationFrame(pendingFrame);
      pendingFrame = undefined;
      nextFrameAt = 0;
    }
  }
}

type Series = {
  anchor: number;
  segments: ReturnType<typeof liveSegments>;
  high: number;
  low: number;
};

function paint(
  context: CanvasRenderingContext2D,
  series: Series,
  width: number,
  height: number,
  color: string,
  mini: boolean,
) {
  const { anchor, segments, high, low } = series;
  const x = (at: number) => (1 + (at - anchor) / liveWindowMs) * (width - 2);
  const y = (value: number) => 1 + (1 - (value - low) / (high - low)) * (height - 2);
  context.clearRect(0, 0, width, height);
  context.strokeStyle = color;
  context.lineWidth = mini ? 1.15 : 1.7;
  context.lineCap = "round";
  context.lineJoin = "round";
  for (const segment of segments) {
    const first = segment[0];
    const last = segment.at(-1);
    if (!first || !last) continue;
    const startX = 1 + x(first.at);
    const startY = y(first.value);
    function trace() {
      context.beginPath();
      context.moveTo(startX, startY);
      for (const point of segment.slice(1)) context.lineTo(1 + x(point.at), y(point.value));
    }
    if (segment.length === 1) {
      context.beginPath();
      context.arc(1 + x(first.at), y(first.value), context.lineWidth * 0.65, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      continue;
    }
    if (!mini) {
      trace();
      context.lineTo(1 + x(last.at), y(0));
      context.lineTo(1 + x(first.at), y(0));
      context.closePath();
      context.fillStyle = color;
      context.globalAlpha = 0.12;
      context.fill();
      context.globalAlpha = 1;
    }
    trace();
    context.stroke();
  }
}

export function LiveTrendChart({
  label,
  samples,
  reading,
  tone,
  mini = false,
  maximum,
  format,
}: {
  label: string;
  samples: readonly LiveSample[];
  reading: string;
  tone: Tone;
  mini?: boolean;
  maximum?: number | undefined;
  format?: ((value: Reading) => string) | undefined;
}) {
  const shown = useContext(LiveChartVisibility);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fromRef = useRef<HTMLTimeElement>(null);
  const toRef = useRef<HTMLTimeElement>(null);
  const emptyRef = useRef<HTMLSpanElement>(null);
  const updateSeries = useRef<((next: Series) => void) | null>(null);
  const series = useMemo(() => {
    const segments = liveSegments(samples, reading);
    const values = segments.flatMap((segment) => segment.map((point) => point.value));
    return {
      anchor: samples.at(-1)?.timestamp ?? 0,
      segments,
      high: maximum ?? Math.max(1, ...values),
      low: Math.min(0, ...values),
    };
  }, [samples, reading, maximum]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let current: Series | undefined;
    let width = 0;
    let lastSecond = -1;
    let visible = typeof IntersectionObserver === "undefined";
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const visibleDocument = () => shown && visible && document.visibilityState !== "hidden";

    function position(now: number) {
      if (!canvas || !current) return;
      const end = media?.matches ? current.anchor || now : now;
      const offset = Math.min(1, Math.max(0, (end - current.anchor) / liveWindowMs));
      canvas.style.transform = `translateX(${-width * offset}px)`;
      const second = Math.floor(end / 1_000);
      if (second === lastSecond) return;
      lastSecond = second;
      if (fromRef.current) fromRef.current.textContent = clockText(end - liveWindowMs, false, true);
      if (toRef.current) toRef.current.textContent = clockText(end, false, true);
      const newest = current.segments.at(-1)?.at(-1);
      if (emptyRef.current) emptyRef.current.hidden = !!newest && newest.at >= end - liveWindowMs;
    }

    function redraw() {
      if (!canvas || !current || !visibleDocument()) return;
      width = canvas.clientWidth;
      const height = canvas.clientHeight;
      if (width <= 1 || height <= 1) return;
      const dpr = window.devicePixelRatio || 1;
      const pixelsWide = Math.round(width * dpr);
      const pixelsHigh = Math.round(height * dpr);
      if (canvas.width !== pixelsWide) canvas.width = pixelsWide;
      if (canvas.height !== pixelsHigh) canvas.height = pixelsHigh;
      const context = canvas.getContext("2d");
      if (context) {
        context.setTransform(pixelsWide / width, 0, 0, pixelsHigh / height, 0, 0);
        paint(context, current, width, height, getComputedStyle(canvas).color, mini);
      }
      lastSecond = -1;
      position(Date.now());
    }

    function sync() {
      const active =
        visibleDocument() &&
        typeof requestAnimationFrame === "function" &&
        !media?.matches &&
        Boolean(current?.segments.length) &&
        (canvas?.clientWidth ?? 0) > 1;
      updateAnimation(position, active);
      canvas?.classList.toggle("monitor-live-chart__canvas--moving", active);
      redraw();
    }

    updateSeries.current = (next) => {
      current = next;
      sync();
    };
    const intersection =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(([entry]) => {
            visible = entry?.isIntersecting ?? false;
            sync();
          });
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(redraw);
    const theme = new MutationObserver(redraw);
    if (canvas.parentElement) {
      intersection?.observe(canvas.parentElement);
      resize?.observe(canvas.parentElement);
    }
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener("resize", redraw);
    document.addEventListener("visibilitychange", sync);
    media?.addEventListener("change", sync);
    return () => {
      updateSeries.current = null;
      updateAnimation(position, false);
      intersection?.disconnect();
      resize?.disconnect();
      theme.disconnect();
      window.removeEventListener("resize", redraw);
      document.removeEventListener("visibilitychange", sync);
      media?.removeEventListener("change", sync);
    };
  }, [mini, shown]);

  useEffect(() => updateSeries.current?.(series), [mini, series, shown]);

  return (
    <figure
      className="monitor-chart monitor-live-chart"
      data-tone={tone}
      data-mini={mini}
      data-sampled-at={series.anchor || undefined}
    >
      <div className="monitor-chart__graph" data-live-grid={!mini}>
        <canvas ref={canvasRef} role="img" aria-label={label} />
        {!mini && (
          <span ref={emptyRef} className="monitor-chart__empty">
            暂无采样数据
          </span>
        )}
        {!mini && format && <span className="monitor-chart__scale">{format(series.high)}</span>}
        {!mini && format && series.low < 0 && (
          <span className="monitor-chart__scale monitor-chart__scale--low">
            {format(series.low)}
          </span>
        )}
      </div>
      {!mini && (
        <figcaption className="monitor-chart__axis">
          <time ref={fromRef}>
            {series.anchor ? clockText(series.anchor - liveWindowMs, false, true) : "—"}
          </time>
          <time ref={toRef}>{series.anchor ? clockText(series.anchor, false, true) : "—"}</time>
        </figcaption>
      )}
    </figure>
  );
}
