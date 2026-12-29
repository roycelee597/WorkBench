import { useId, useMemo, useState, type KeyboardEvent } from "react";
import { ProgramIcon, useProgramInfo, useVisiblePrograms } from "../program-metadata";
import type { ProgramCandidate } from "../program-cache";
import {
  layoutProcessDistribution,
  nextDistributionTile,
  processDistributionCategories,
  type ProcessDistributionApp as DistributionApp,
  type ProcessDistributionMetric,
  type ProcessDistributionTile,
} from "./process-distribution";
import { memorySize, numberText, percent } from "./readings";
import "./process-distribution.css";

export interface ProcessDistributionApp extends DistributionApp {
  program?: ProgramCandidate | null | undefined;
}

interface DistributionPanelProps {
  apps: readonly ProcessDistributionApp[];
  onSelect: (key: string) => void;
  selectedKey?: string | null | undefined;
}

type DisplayedMetric = ProcessDistributionMetric | "both";
type Arrangement = "side" | "stacked";

const metricOptions = [
  { id: "cpu", name: "CPU" },
  { id: "memory", name: "内存" },
  { id: "both", name: "CPU 与内存" },
] as const;

const metricNames = { cpu: "CPU", memory: "内存" } as const;
const formatReading = { cpu: percent, memory: memorySize } as const;

function styleFor(tile: ProcessDistributionTile) {
  return {
    left: `${tile.x * 100}%`,
    top: `${tile.y * 100}%`,
    width: `${tile.width * 100}%`,
    height: `${tile.height * 100}%`,
  };
}

function DistributionChart({
  apps,
  metric,
  paused,
  selectedKey,
  onSelect,
}: DistributionPanelProps & { metric: ProcessDistributionMetric; paused: boolean }) {
  const [layout, setLayout] = useState(() => ({
    apps,
    tiles: layoutProcessDistribution(apps, metric),
  }));
  if (!paused && layout.apps !== apps) {
    setLayout({ apps, tiles: layoutProcessDistribution(apps, metric, layout.tiles) });
  }
  const source = useMemo(() => new Map(apps.map((app) => [app.key, app])), [apps]);
  const visiblePrograms = useMemo(
    () =>
      layout.tiles
        .filter((tile) => tile.kind === "app")
        .map((tile) => source.get(tile.key)?.program ?? null),
    [layout.tiles, source],
  );
  useVisiblePrograms(visiblePrograms);
  const getProgram = useProgramInfo();
  const liveOthers = useMemo(() => {
    const totals = new Map<DistributionApp["category"], { value: number; count: number }>();
    if (!paused || layout.apps === apps) return totals;
    const visible = new Set(
      layout.tiles.filter((tile) => tile.kind === "app").map((tile) => tile.key),
    );
    for (const app of apps) {
      const value = app[metric];
      if (value == null || !Number.isFinite(value) || value <= 0 || visible.has(app.key)) continue;
      const previous = totals.get(app.category) ?? { value: 0, count: 0 };
      totals.set(app.category, {
        value: previous.value + value,
        count: previous.count + app.processCount,
      });
    }
    return totals;
  }, [apps, layout.apps, layout.tiles, metric, paused]);
  const [pointing, setPointing] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const descriptionId = useId();
  const active = pointing ?? focused;
  const highlight = layout.tiles.find((tile) => active === `${tile.kind}:${tile.key}`);
  const metricName = metricNames[metric];

  function describe(tile: ProcessDistributionTile) {
    const app = tile.kind === "app" ? source.get(tile.key) : undefined;
    const liveOther = tile.kind === "other" ? liveOthers.get(tile.category) : undefined;
    const label = app?.label ?? tile.label;
    const value =
      paused && layout.apps !== apps
        ? tile.kind === "app"
          ? app?.[metric]
          : (liveOther?.value ?? 0)
        : tile.value;
    const reading = formatReading[metric](value);
    const processCount = app?.processCount ?? liveOther?.count ?? tile.processCount;
    return { app, label, reading, count: `${numberText(processCount)} 个进程` };
  }
  const hint = highlight && describe(highlight);

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, tile: ProcessDistributionTile) {
    const next = nextDistributionTile(layout.tiles, tile, event.key);
    if (!next || next === tile) return;
    const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
      "[data-distribution-tile]",
    );
    const target = Array.from(buttons ?? []).find(
      (button) => button.dataset.tileKey === next.key && button.dataset.kind === next.kind,
    );
    if (!target) return;
    event.preventDefault();
    setPointing(null);
    target.focus();
  }

  return (
    <figure className="process-distribution__chart" data-distribution-metric={metric}>
      <figcaption>{metricName}</figcaption>
      <div className="process-distribution__map">
        {layout.tiles.length ? (
          layout.tiles.map((tile) => {
            const key = `${tile.kind}:${tile.key}`;
            const { app, label, reading, count } = describe(tile);
            const category = processDistributionCategories.find(
              (item) => item.id === tile.category,
            );
            return (
              <button
                type="button"
                key={key}
                className="process-distribution__tile"
                data-distribution-tile=""
                data-tile-key={tile.key}
                data-category={tile.category}
                data-kind={tile.kind}
                style={styleFor(tile)}
                aria-label={`${label} · ${category?.label} · ${metricName} ${reading} · ${count}`}
                aria-describedby={active === key ? descriptionId : undefined}
                aria-disabled={!app || undefined}
                aria-pressed={tile.kind === "app" ? selectedKey === tile.key : undefined}
                onPointerEnter={() => setPointing(key)}
                onPointerLeave={() => setPointing((prior) => (prior === key ? null : prior))}
                onFocus={() => setFocused(key)}
                onBlur={() => setFocused(null)}
                onKeyDown={(event) => moveFocus(event, tile)}
                onClick={() => {
                  if (app) onSelect(tile.key);
                }}
              >
                <span className="process-distribution__tile-name">
                  {tile.kind === "app" && <ProgramIcon info={getProgram(app?.program ?? null)} />}
                  <span>{label}</span>
                </span>
                <strong>{reading}</strong>
              </button>
            );
          })
        ) : (
          <p className="monitor-empty">暂无可比较的占用数据</p>
        )}
        {hint && (
          <div id={descriptionId} role="tooltip" className="process-distribution__tooltip">
            <strong>{hint.label}</strong>
            <span>
              {metricName} {hint.reading}
            </span>
            <span>{hint.count}</span>
          </div>
        )}
      </div>
    </figure>
  );
}

export function ProcessDistribution(props: DistributionPanelProps) {
  const [metric, setMetric] = useState<DisplayedMetric>("cpu");
  const [arrangement, setArrangement] = useState<Arrangement>("side");
  const [paused, setPaused] = useState(false);
  const activeMetrics: ProcessDistributionMetric[] =
    metric === "both" ? ["cpu", "memory"] : [metric];
  const visibleCategories = new Set(props.apps.map(({ category }) => category));

  return (
    <section className="process-distribution" aria-label="进程资源分布" data-layout-paused={paused}>
      <div className="process-distribution__toolbar">
        <div className="monitor-segments" role="group" aria-label="分布指标">
          {metricOptions.map(({ id, name }) => (
            <button
              type="button"
              key={id}
              onClick={() => setMetric(id)}
              aria-pressed={id === metric}
            >
              {name}
            </button>
          ))}
        </div>
        {metric === "both" && (
          <div className="monitor-segments" role="group" aria-label="分布排列">
            <button
              type="button"
              aria-pressed={arrangement === "side"}
              onClick={() => setArrangement("side")}
            >
              左右
            </button>
            <button
              type="button"
              aria-pressed={arrangement === "stacked"}
              onClick={() => setArrangement("stacked")}
            >
              上下
            </button>
          </div>
        )}
        <span className="monitor-process-order-status" role="status" hidden={!paused}>
          布局已暂停
        </span>
      </div>
      {visibleCategories.size > 0 && (
        <ul className="process-distribution__legend" aria-label="进程分类">
          {processDistributionCategories
            .filter(({ id }) => visibleCategories.has(id))
            .map(({ id, label }) => (
              <li key={id} data-category={id}>
                {label}
              </li>
            ))}
        </ul>
      )}
      <div
        className="process-distribution__charts"
        data-arrangement={metric === "both" ? arrangement : "single"}
        onPointerEnter={() => setPaused(true)}
        onPointerLeave={() => setPaused(false)}
      >
        {activeMetrics.map((activeMetric) => (
          <DistributionChart key={activeMetric} {...props} metric={activeMetric} paused={paused} />
        ))}
      </div>
    </section>
  );
}
