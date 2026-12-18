import {
  Badge,
  Button,
  SegmentedControl,
  SegmentedList,
  SegmentedTrigger,
  Select,
} from "@workbench/ui";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type { FinancePoint, FinanceModuleThreshold as FinanceThreshold } from "@workbench/sdk";
import { FINANCE_VALUATION_INDICES } from "@workbench/sdk";
import type { financeApi } from "./api";
import { buildChartOption, overlaySeriesName } from "./chart-option";
import { Chart } from "./components/Chart";
import { IndicatorInfo } from "./IndicatorInfo";
import { ThresholdDrawer } from "./ThresholdDrawer";
import { beijingDay, monthlyAverage } from "./monthly";
import { isAkshare } from "./data-source";
import { valuationSeries } from "./valuation-series";
import { readPreferences, type FinancePreferences, type FinanceRange } from "./preferences";
import {
  breachedThresholds,
  displayValue,
  historyShortage,
  latestPoints,
  metricLabels,
  resolveSeries,
  viewLabels,
  windowLabels,
} from "./series-view";

export type FinanceDashboardData = Pick<
  typeof financeApi,
  | "listIndicators"
  | "getRecent"
  | "getSeries"
  | "getOverlay"
  | "loadPreferences"
  | "savePreference"
  | "loadThresholds"
  | "saveThreshold"
  | "deleteThreshold"
>;

const indicators = {
  top5_turnover_share: "前5%成交额占比",
  new_high_60d_share: "创60日新高占比",
  index_valuation: "指数估值",
} as const;
const ranges: { value: FinanceRange; label: string }[] = [
  { value: "1y", label: "1 年" },
  { value: "3y", label: "3 年" },
  { value: "5y", label: "5 年" },
  { value: "all", label: "全部" },
];
const views = [
  { value: "daily", label: "日线" },
  { value: "monthly", label: "月均" },
] as const;
const emptyPoints: FinancePoint[] = [];
const emptyThresholds: FinanceThreshold[] = [];

function useRequest<T>(request: () => Promise<T>) {
  const [state, setState] = useState<{ request: () => Promise<T>; value?: T; error?: string }>();
  useEffect(() => {
    let live = true;
    void request().then(
      (value) => {
        if (live) setState({ request, value });
      },
      (error: unknown) => {
        if (live) {
          setState((previous) => ({
            ...previous,
            request,
            error: error instanceof Error ? error.message : "暂时无法读取金融数据",
          }));
        }
      },
    );
    return () => {
      live = false;
    };
  }, [request]);
  return { value: state?.value, error: state?.error, pending: state?.request !== request };
}

function subscribeTheme(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  return () => observer.disconnect();
}

function getDarkTheme() {
  return document.documentElement.classList.contains("dark");
}

function Choices<T extends string>({
  label,
  choices,
  selected,
  onSelect,
}: {
  label: string;
  choices: readonly { value: T; label: string }[];
  selected?: T | undefined;
  onSelect: (value: T) => void;
}) {
  return (
    <SegmentedControl
      value={selected}
      onValueChange={(value) => {
        const choice = choices.find((item) => item.value === value);
        if (choice) onSelect(choice.value);
      }}
    >
      <SegmentedList aria-label={label}>
        {choices.map((item) => (
          <SegmentedTrigger key={item.value} value={item.value}>
            {item.label}
          </SegmentedTrigger>
        ))}
      </SegmentedList>
    </SegmentedControl>
  );
}

function ValuationOptions({
  preferences,
  choice,
  indicesWithBreaches,
  setPreference,
  children,
}: {
  preferences: FinancePreferences;
  choice: ReturnType<typeof resolveSeries>;
  indicesWithBreaches: ReadonlySet<string>;
  children: ReactNode;
  setPreference: <K extends keyof FinancePreferences>(
    field: K,
    value: FinancePreferences[K],
  ) => void;
}) {
  const [more, setMore] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <div className="finance-valuation-options" aria-label="估值选项" role="group">
      <Select
        className="finance-index-select"
        aria-label="选择指数"
        options={FINANCE_VALUATION_INDICES.map(({ value, label }) => ({
          value,
          label: indicesWithBreaches.has(value) ? `${label} · ⚠ 越线` : label,
        }))}
        value={choice.index?.value}
        onValueChange={(value) => setPreference("valuationIndex", value)}
      />
      <Choices
        label="估值指标"
        choices={[
          { value: "pe_ttm", label: "PE" },
          { value: "pb", label: "PB" },
        ]}
        selected={choice.metric}
        onSelect={(value) => setPreference("valuationMetric", value)}
      />
      <div
        className="finance-menu"
        onKeyDown={(event) => {
          if (more && event.key === "Escape") {
            setMore(false);
            trigger.current?.focus();
          }
        }}
      >
        <Button
          ref={trigger}
          variant="ghost"
          size="sm"
          aria-expanded={more}
          onClick={() => setMore((value) => !value)}
        >
          更多 <span aria-hidden="true">▾</span>
        </Button>
        {more && (
          <div className="finance-menu-content" aria-label="更多估值设置" role="group">
            <p>分位窗口</p>
            <Choices
              label="分位窗口"
              choices={[
                { value: "5y", label: windowLabels["5y"] },
                { value: "10y", label: windowLabels["10y"] },
                { value: "all", label: windowLabels.all },
              ]}
              selected={preferences.valuationWindow}
              onSelect={(value) => setPreference("valuationWindow", value)}
            />
            <p>显示方式</p>
            <Choices
              label="显示方式"
              choices={[
                { value: "percentile", label: viewLabels.percentile },
                { value: "raw", label: viewLabels.raw },
              ]}
              selected={preferences.valuationView}
              onSelect={(value) => setPreference("valuationView", value)}
            />
          </div>
        )}
      </div>
      {children}
    </div>
  );
}

export function FinanceDashboard({
  api,
  revision,
  busy,
}: {
  api: FinanceDashboardData;
  revision: number;
  busy: boolean;
}) {
  const dark = useSyncExternalStore(subscribeTheme, getDarkTheme, () => false);
  const initial = useRequest(useCallback(() => api.loadPreferences(), [api]));
  const [changes, setChanges] = useState<Partial<FinancePreferences>>({});
  const [saveError, setSaveError] = useState<string>();
  const prefs = useMemo(
    () => ({ ...readPreferences({}), ...initial.value, ...changes }),
    [initial.value, changes],
  );
  const catalog = useRequest(useCallback(() => api.listIndicators(), [api, revision]));
  const [thresholdRevision, setThresholdRevision] = useState(0);
  const [thresholdsOpen, setThresholdsOpen] = useState(false);
  const savedThresholds = useRequest(
    useCallback(() => api.loadThresholds(), [api, revision, thresholdRevision]),
  );
  const allThresholds = savedThresholds.value ?? emptyThresholds;
  const valuationThresholds = useMemo(
    () =>
      allThresholds.flatMap((threshold) => {
        const valuation =
          threshold.indicator_id === "index_valuation" && valuationSeries(threshold.series_key);
        return valuation ? [{ threshold, ...valuation }] : [];
      }),
    [allThresholds],
  );
  const rows = Object.entries(indicators).flatMap(([id, label]) => {
    const indicator = catalog.value?.find((item) => item.id === id);
    return indicator ? [{ id, label, indicator, choice: resolveSeries(indicator, prefs) }] : [];
  });
  const selected = rows.find((item) => item.id === prefs.indicator) ?? rows[0];
  const meta = selected?.indicator;
  const choice = selected?.choice;
  const key = choice?.series?.key;
  const rawKey = choice?.raw?.key;
  const recentKeys = JSON.stringify([
    ...new Set(
      [
        ...rows.map((row) => row.choice.series?.key),
        rawKey,
        ...valuationThresholds
          .filter(({ threshold }) => threshold.enabled)
          .map(({ threshold }) => threshold.series_key),
      ].filter((item): item is string => Boolean(item)),
    ),
  ]);
  const recent = useRequest(
    useCallback(
      () => api.getRecent(JSON.parse(recentKeys) as string[]),
      [api, recentKeys, revision],
    ),
  );
  const currentBySeries = useMemo(
    () => new Map(recent.value?.map(({ key, points }) => [key, latestPoints(points).latest])),
    [recent.value],
  );
  const breached = useMemo(
    () =>
      new Set(
        allThresholds
          .filter(
            (threshold) =>
              breachedThresholds([threshold], currentBySeries.get(threshold.series_key)?.value)
                .length > 0,
          )
          .map(({ id }) => id),
      ),
    [allThresholds, currentBySeries],
  );
  const indicesWithBreaches = new Set(
    valuationThresholds
      .filter(({ threshold }) => breached.has(threshold.id))
      .map(({ index }) => index),
  );
  const breachedIndexNames = FINANCE_VALUATION_INDICES.filter(({ value }) =>
    indicesWithBreaches.has(value),
  ).map(({ label }) => label);
  const series = useRequest(
    useCallback(
      () =>
        key ? api.getSeries(rawKey && rawKey !== key ? [key, rawKey] : [key]) : Promise.resolve([]),
      [api, key, rawKey, revision],
    ),
  );
  const overlayOn = Boolean(meta?.views?.overlay_hs300 && prefs.overlay);
  const valuationIndex = choice?.index;
  const overlayIndex = valuationIndex?.value;
  const overlayLabel = valuationIndex?.label ?? FINANCE_VALUATION_INDICES[0].label;
  const overlay = useRequest(
    useCallback(async () => {
      if (!overlayOn) return undefined;
      const points = overlayIndex
        ? await api.getOverlay({ index: overlayIndex })
        : await api.getOverlay();
      return { index: overlayIndex, points };
    }, [api, overlayIndex, overlayOn, revision]),
  );
  const points = series.value?.find((item) => item.key === key)?.points ?? emptyPoints;
  const rawPoints = series.value?.find((item) => item.key === rawKey)?.points ?? emptyPoints;
  const latest = latestPoints(
    recent.value?.find((item) => item.key === key)?.points ?? emptyPoints,
  );
  const raw = latestPoints(
    recent.value?.find((item) => item.key === rawKey)?.points ?? emptyPoints,
  ).latest;
  const monthly = Boolean(meta?.views?.monthly_avg && prefs.top5View === "monthly");
  const today = beijingDay(new Date());
  const visible = useMemo(
    () => (monthly ? monthlyAverage(points, today) : points),
    [monthly, points, today],
  );
  const title =
    choice?.index && choice.metric
      ? [choice.index.label, metricLabels[choice.metric], valuationSeries(key)?.label]
          .filter(Boolean)
          .join(" · ")
      : (selected?.label ?? "金融指标");
  const last = points.at(-1)?.trade_date;
  const currentIndex = choice?.index?.value;
  const currentMetric = choice?.metric;
  const panelThresholds = currentIndex
    ? valuationThresholds
        .filter(({ index, metric }) => index === currentIndex && metric === currentMetric)
        .map(({ threshold }) => threshold)
    : allThresholds.filter((entry) => entry.series_key === key);
  const activeBreaches = panelThresholds.filter(({ id }) => breached.has(id));
  const chartThresholds = useMemo(
    () => allThresholds.filter((entry) => entry.series_key === key && entry.enabled),
    [allThresholds, key],
  );
  const percent = choice?.percent ?? false;
  const percentile = choice?.view === "percentile";
  const decimals = choice?.decimals ?? 1;
  const overlayPoints =
    overlayOn && overlay.value?.index === overlayIndex
      ? (overlay.value?.points ?? emptyPoints)
      : emptyPoints;
  const option = useMemo(
    () =>
      last != null && visible.some((point) => point.value != null)
        ? buildChartOption(visible, overlayPoints, chartThresholds, {
            name: monthly ? "月均" : title,
            valuationIndexName: valuationIndex?.label,
            percent,
            percentile,
            decimals,
            dark,
            range: prefs.range,
            last,
          })
        : undefined,
    [
      visible,
      overlayPoints,
      chartThresholds,
      monthly,
      title,
      valuationIndex,
      percent,
      percentile,
      decimals,
      dark,
      prefs.range,
      last,
    ],
  );
  const error =
    catalog.error ??
    series.error ??
    recent.error ??
    (overlayOn && !overlay.pending ? overlay.error : undefined) ??
    initial.error ??
    savedThresholds.error ??
    saveError;
  const loading = catalog.pending || series.pending || recent.pending;
  const setPreference = useCallback(
    <K extends keyof FinancePreferences>(field: K, value: FinancePreferences[K]) => {
      setChanges((previous) => ({ ...previous, [field]: value }));
      setSaveError(undefined);
      void api.savePreference(field, value).catch(() => setSaveError("未能保存显示设置"));
    },
    [api],
  );
  const setOverlay = useCallback(
    (enabled: boolean) => setPreference("overlay", enabled),
    [setPreference],
  );
  const value = latest.latest?.value;
  const prior = latest.previous?.value;
  const delta = value != null && prior != null ? value - prior : null;
  const shortage =
    value != null && percentile && choice?.window
      ? historyShortage(rawPoints, choice.window)
      : null;
  const thresholdButton = key && (
    <Button
      variant="outline"
      size="sm"
      className="finance-threshold-trigger"
      aria-haspopup="dialog"
      aria-expanded={thresholdsOpen}
      onClick={(event) => {
        event.currentTarget.focus();
        setThresholdsOpen(true);
      }}
    >
      阈值 {panelThresholds.length} 条
      {activeBreaches.length > 0 && (
        <>
          <span className="finance-threshold-dot" aria-hidden="true" />
          <span className="sr-only">，有越线</span>
        </>
      )}
    </Button>
  );

  return (
    <div className="finance-layout">
      <nav className="finance-nav" aria-label="指标目录">
        <h2>指标目录</h2>
        {rows.map((row) => {
          const rowKey = row.choice.series?.key;
          const hasBreach =
            row.id === "index_valuation"
              ? indicesWithBreaches.size > 0
              : allThresholds.some((item) => item.series_key === rowKey && breached.has(item.id));
          const breachLabel =
            row.id === "index_valuation"
              ? `${row.label}：${breachedIndexNames.join("、")} 越线`
              : `${row.label} 越线`;
          return (
            <button
              key={row.id}
              type="button"
              aria-current={selected?.id === row.id ? "page" : undefined}
              className="finance-nav-item"
              onClick={() => setPreference("indicator", row.id)}
            >
              <span>{row.label}</span>
              {hasBreach && (
                <span className="finance-nav-marker" aria-label={breachLabel} role="img">
                  !
                </span>
              )}
            </button>
          );
        })}
      </nav>
      <section className="finance-detail" aria-label="指标详情">
        {error && (
          <p className="finance-status-error" role="alert">
            {error}
          </p>
        )}
        {meta && choice ? (
          <>
            <section className="finance-card finance-value-card" aria-label="当前值">
              <div className="finance-value-top">
                <div className="finance-value-heading">
                  <h2>{title}</h2>
                  {meta.description_md && (
                    <IndicatorInfo key={meta.id} text={meta.description_md} />
                  )}
                </div>
                {choice.index ? (
                  <ValuationOptions
                    preferences={prefs}
                    choice={choice}
                    indicesWithBreaches={indicesWithBreaches}
                    setPreference={setPreference}
                  >
                    {thresholdButton}
                  </ValuationOptions>
                ) : (
                  thresholdButton
                )}
              </div>
              <div className="finance-value-number">
                <strong>{displayValue(value, percent, decimals)}</strong>
                {activeBreaches.length > 0 && (
                  <div className="finance-value-badges">
                    {activeBreaches.map((threshold) => {
                      const valuation = valuationSeries(threshold.series_key);
                      const direction = threshold.direction === "above" ? "高于" : "低于";
                      const boundary = `${direction} ${threshold.level}${(valuation?.percent ?? percent) ? "%" : ""}`;
                      const label = `${valuation ? `${valuation.label} ` : ""}${boundary}`;
                      const windowPrefix =
                        valuation && (threshold.series_key !== key || activeBreaches.length > 1)
                          ? valuation.label.replace(/分位$/, "")
                          : undefined;
                      return (
                        <Badge
                          key={threshold.id}
                          variant="destructive"
                          className="finance-breach-badge"
                          role="img"
                          aria-label={label}
                          title={label}
                        >
                          {windowPrefix && <span>{windowPrefix}</span>}
                          <span aria-hidden="true">
                            {threshold.direction === "above" ? "↑" : "↓"}
                          </span>
                          <span>{boundary}</span>
                        </Badge>
                      );
                    })}
                  </div>
                )}
              </div>
              <div className="finance-value-meta">
                <span>
                  较前一交易日{" "}
                  {delta == null
                    ? "—"
                    : (delta >= 0 ? "+" : "") +
                      delta.toFixed(decimals) +
                      (percent ? " 个百分点" : "")}
                </span>
                {choice.index && percentile && (
                  <span>
                    原始 {choice.metric && metricLabels[choice.metric]}{" "}
                    {displayValue(raw?.value, false, 2)}
                  </span>
                )}
              </div>
              {shortage && <p className="finance-summary-text">{shortage}</p>}
            </section>
            <section className="finance-card finance-chart-card" aria-label="指标折线图">
              <div className="finance-chart-toolbar">
                <Choices
                  label="显示范围"
                  choices={ranges}
                  selected={prefs.range}
                  onSelect={(value) => setPreference("range", value)}
                />
                {meta.views?.monthly_avg && (
                  <Choices
                    label="成交额视图"
                    choices={views}
                    selected={prefs.top5View}
                    onSelect={(value) => setPreference("top5View", value)}
                  />
                )}
                {meta.views?.overlay_hs300 && (
                  <label className="finance-inline-control">
                    <input
                      type="checkbox"
                      checked={prefs.overlay}
                      onChange={(event) => setOverlay(event.target.checked)}
                    />
                    {`叠加${overlayLabel}`}
                  </label>
                )}
              </div>
              {option ? (
                <Chart
                  option={option}
                  label={title + "的历史折线图"}
                  overlayName={overlaySeriesName(overlayLabel)}
                  onOverlay={setOverlay}
                />
              ) : (
                <p className="finance-chart-empty" role="status">
                  {loading || busy
                    ? "数据正在准备…"
                    : error
                      ? "图表暂时无法读取"
                      : "所选序列暂无可用数据"}
                </p>
              )}
              {(visible.some(isAkshare) || overlayPoints.some(isAkshare)) && (
                <p className="finance-summary-text">
                  菱形点表示 AKShare 备用源，月均标记表示含备用源日值。
                </p>
              )}
              {monthly && visible.some((point) => "monthToDate" in point && point.monthToDate) && (
                <p className="finance-summary-text">
                  本月至今按已发布交易日日值计算。当前值和阈值状态按日值判断。
                </p>
              )}
            </section>
            {key && (
              <ThresholdDrawer
                key={
                  currentIndex ? `thresholds:${currentIndex}:${currentMetric}` : `thresholds:${key}`
                }
                indicator={meta}
                title={
                  choice.index && choice.metric
                    ? `${choice.index.label} ${choice.metric === "pe_ttm" ? "PE" : "PB"}`
                    : (selected?.label ?? meta.name)
                }
                open={thresholdsOpen}
                onOpenChange={setThresholdsOpen}
                seriesKey={key}
                thresholds={panelThresholds}
                currentBySeries={currentBySeries}
                breached={breached}
                save={async (fields, id) => {
                  await api.saveThreshold(fields, id);
                  setThresholdRevision((count) => count + 1);
                }}
                remove={async (id) => {
                  await api.deleteThreshold(id);
                  setThresholdRevision((count) => count + 1);
                }}
              />
            )}
          </>
        ) : (
          <p className="finance-card finance-chart-empty" role="status">
            {loading || busy
              ? "数据正在准备…"
              : error
                ? "无法读取指标目录"
                : "更新行情后，这里会显示指标图表。"}
          </p>
        )}
      </section>
    </div>
  );
}
