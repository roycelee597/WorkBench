import { useId } from "react";
import { clockText } from "./readings";
import type { LiveSample, Reading, Tone } from "./readings";

export interface ChartPoint {
  at: number;
  value: Reading;
}

export interface ChartGap {
  from: number;
  to: number;
}

interface TrendChartProps {
  label: string;
  points: ChartPoint[];
  tone: Tone;
  maximum?: number | undefined;
  mini?: boolean;
  navigator?: boolean;
  showSeconds?: boolean;
  format?: (value: Reading) => string;
  gaps?: ChartGap[];
  range?: [number, number];
  selected?: number | null;
  onSelect?: (timestamp: number) => void;
}

const width = 800;
const height = 160;
const axisSteps = [0, 0.25, 0.5, 0.75, 1];

export function livePoints(samples: LiveSample[], key: string): ChartPoint[] {
  return samples
    .map((item, index) => {
      const previous = samples[index - 1]?.timestamp;
      return previous !== undefined && item.timestamp > previous + 9000
        ? [
            { at: previous + 1, value: null },
            { at: item.timestamp, value: item.values[key] },
          ]
        : [{ at: item.timestamp, value: item.values[key] }];
    })
    .flat();
}

export function splitTrend(points: ChartPoint[], gaps: ChartGap[]) {
  const lines: { at: number; value: number }[][] = [];
  let segment: { at: number; value: number }[] = [];
  for (const point of points) {
    const previous = segment.at(-1);
    if (
      point.value == null ||
      (previous && gaps.some((gap) => gap.to > previous.at && gap.from < point.at))
    ) {
      if (segment.length) lines.push(segment);
      segment = [];
    }
    if (point.value != null) segment.push({ at: point.at, value: point.value });
  }
  if (segment.length) lines.push(segment);
  return lines;
}

export function TrendChart({
  label,
  points,
  tone,
  maximum,
  mini,
  navigator,
  showSeconds,
  format,
  gaps = [],
  range,
  selected,
  onSelect,
}: TrendChartProps) {
  const gapPattern = useId();
  const fill = useId();
  const lines = splitTrend(points, gaps);
  const [from, to] = range ?? [points[0]?.at ?? 0, points.at(-1)?.at ?? 0];
  const available = lines.flat();
  const values = available.map((point) => point.value);
  const high = maximum ?? Math.max(1, ...values);
  const low = Math.min(0, ...values);
  const x = (at: number) =>
    Math.min(width, Math.max(0, ((at - from) / Math.max(1, to - from)) * width));
  const y = (value: number) =>
    height * (1 - Math.min(1, Math.max(0, (value - low) / (high - low))));
  const baseline = y(0);
  const clampX = (at: number) => Math.min(width - 3, Math.max(3, x(at)));
  const showAxis = !mini && !navigator;
  const tick = (at: number) => {
    const time = clockText(at, to - from > 86_400_000, showSeconds);
    return showSeconds && Math.floor(from / 1000) === Math.floor(to / 1000)
      ? `${time}.${String(at % 1000).padStart(3, "0")}`
      : time;
  };

  return (
    <figure className="monitor-chart" data-tone={tone} data-mini={mini} data-navigator={navigator}>
      <div className="monitor-chart__graph">
        <svg
          role="img"
          aria-label={label}
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          onClick={
            onSelect
              ? (event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  if (!box.width || !available.length) return;
                  const at = from + ((event.clientX - box.left) / box.width) * (to - from);
                  if (gaps.some((gap) => at > gap.from && at < gap.to)) return;
                  const nearest = available.reduce((best, point) =>
                    Math.abs(point.at - at) < Math.abs(best.at - at) ? point : best,
                  );
                  onSelect(nearest.at);
                }
              : undefined
          }
        >
          <defs>
            <linearGradient id={fill} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.23" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.025" />
            </linearGradient>
            <pattern id={gapPattern} width="9" height="9" patternUnits="userSpaceOnUse">
              <path d="M -2 2 L 2 -2 M 0 9 L 9 0 M 7 11 L 11 7" className="monitor-chart__hatch" />
            </pattern>
          </defs>
          {showAxis &&
            axisSteps.map((step) => (
              <g key={step} className="monitor-chart__grid">
                <line
                  x1={0}
                  x2={width}
                  y1={height * step}
                  y2={height * step}
                  vectorEffect="non-scaling-stroke"
                />
                <line
                  x1={width * step}
                  x2={width * step}
                  y1={0}
                  y2={height}
                  vectorEffect="non-scaling-stroke"
                />
              </g>
            ))}
          {gaps.map((gap, index) => (
            <rect
              key={index}
              className="monitor-chart__gap"
              data-testid="history-gap"
              x={x(gap.from)}
              width={Math.max(0, x(gap.to) - x(gap.from))}
              height={height}
              fill={`url(#${gapPattern})`}
            />
          ))}
          {lines.map((line) => {
            const first = line[0];
            const last = line.at(-1);
            if (!first || !last) return null;
            const coords = line.map(({ at, value }) => `${x(at)},${y(value)}`).join(" ");
            return (
              <g key={first.at}>
                {line.length > 1 ? (
                  <>
                    <polygon
                      fill={`url(#${fill})`}
                      points={`${x(first.at)},${baseline} ${coords} ${x(last.at)},${baseline}`}
                    />
                    <polyline
                      className="monitor-chart__line"
                      fill="none"
                      points={coords}
                      vectorEffect="non-scaling-stroke"
                    />
                  </>
                ) : (
                  <line
                    className="monitor-chart__line"
                    x1={clampX(first.at) - 2}
                    x2={clampX(first.at) + 2}
                    y1={y(first.value)}
                    y2={y(first.value)}
                    vectorEffect="non-scaling-stroke"
                  />
                )}
              </g>
            );
          })}
          {selected != null && selected >= from && selected <= to && (
            <line
              className="monitor-chart__cursor"
              x1={x(selected)}
              x2={x(selected)}
              y1={0}
              y2={height}
              vectorEffect="non-scaling-stroke"
            />
          )}
        </svg>
        {!available.length && showAxis && (
          <span className="monitor-chart__empty">暂无采样数据</span>
        )}
        {showAxis && format && <span className="monitor-chart__scale">{format(high)}</span>}
        {showAxis && format && low < 0 && (
          <span className="monitor-chart__scale monitor-chart__scale--low">{format(low)}</span>
        )}
      </div>
      {showAxis && from > 0 && to > from && (
        <figcaption className="monitor-chart__axis">
          <time>{tick(from)}</time>
          <time>{tick(to)}</time>
        </figcaption>
      )}
    </figure>
  );
}
