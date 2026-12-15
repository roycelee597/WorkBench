import { Badge, Button, Dialog, IconButton, Input, Select, Switch } from "@workbench/ui";
import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type {
  FinanceIndicator,
  FinanceModuleThreshold,
  FinancePoint,
  FinanceThresholdInput,
} from "@workbench/sdk";
import { valuationSeries } from "./valuation-series";
import "./threshold-drawer.css";

const directionLabels = { above: "高于", below: "低于" } as const;
const directions = [
  { value: "above", label: directionLabels.above },
  { value: "below", label: directionLabels.below },
] as const;
const labelLimit = 20;

type Draft = Omit<FinanceThresholdInput, "level"> & { level: string };
type View =
  | { kind: "list" }
  | { kind: "form"; draft: Draft; id?: string; originalLabel?: string }
  | { kind: "delete"; item: FinanceModuleThreshold };
type Issues = Partial<Record<"series_key" | "level" | "label", string>>;

function windowOptions(
  indicator: FinanceIndicator,
  seriesKey: string,
  thresholds: FinanceModuleThreshold[],
) {
  const valuation = valuationSeries(seriesKey);
  if (!valuation) return [];
  const scope = `valuation.${valuation.index}.${valuation.metric}.`;
  const keys = new Set([
    `${scope}raw`,
    ...(indicator.dimensions?.windows ?? []).map((window) => `${scope}pct_${window}`),
    seriesKey,
    ...thresholds.map(({ series_key }) => series_key).filter((key) => key.startsWith(scope)),
  ]);
  return [...keys].flatMap((key) => {
    const parsed = valuationSeries(key);
    return parsed ? [{ value: key, label: parsed.label }] : [];
  });
}

function thresholdText(indicator: FinanceIndicator, item: FinanceModuleThreshold) {
  const valuation = valuationSeries(item.series_key);
  const unit = (valuation?.percent ?? indicator.unit === "percent") ? "%" : "";
  return `${valuation ? `${valuation.label} ` : ""}${directionLabels[item.direction]} ${item.level}${unit}`;
}

export function ThresholdDrawer({
  open,
  onOpenChange,
  indicator,
  title,
  seriesKey,
  thresholds,
  currentBySeries,
  breached,
  save,
  remove,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  indicator: FinanceIndicator;
  title: string;
  seriesKey: string;
  thresholds: FinanceModuleThreshold[];
  currentBySeries: ReadonlyMap<string, FinancePoint | undefined>;
  breached: ReadonlySet<string>;
  save: (input: FinanceThresholdInput, id?: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}) {
  const [view, setView] = useState<View>({ kind: "list" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [issues, setIssues] = useState<Issues>({});
  const formId = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const levelInput = useRef<HTMLInputElement>(null);
  const labelInput = useRef<HTMLInputElement>(null);
  const cancelDeletion = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement>(null);
  const options = windowOptions(indicator, seriesKey, thresholds);

  useLayoutEffect(() => {
    if (!open) return;
    if (view.kind === "form") levelInput.current?.focus();
    else if (view.kind === "delete") cancelDeletion.current?.focus();
    else if (returnFocus.current) {
      const previous = returnFocus.current;
      returnFocus.current = null;
      (previous.isConnected ? previous : addButton.current)?.focus();
    }
  }, [open, view.kind]);

  function show(next: View) {
    setView(next);
    setIssues({});
    setError(undefined);
  }

  async function run(job: () => Promise<void>, fallback: string, returnToList: boolean) {
    setBusy(true);
    setError(undefined);
    try {
      await job();
      if (returnToList) show({ kind: "list" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : fallback);
    } finally {
      setBusy(false);
    }
  }

  function edit<K extends "direction" | keyof Issues>(field: K, value: Draft[K]) {
    if (view.kind !== "form") return;
    setView({ ...view, draft: { ...view.draft, [field]: value } });
    if (field !== "direction") setIssues({ ...issues, [field]: undefined });
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (view.kind !== "form" || busy) return;
    const { level: input, ...fields } = view.draft;
    const level = Number(input);
    const keepOriginalLabel = view.originalLabel === fields.label;
    const label = keepOriginalLabel ? fields.label : fields.label.trim();
    const next: Issues = {};
    if (!input.trim() || !Number.isFinite(level)) next.level = "请输入有效的阈值数值。";
    if (options.length && !options.some(({ value }) => value === fields.series_key))
      next.series_key = "请选择有效的估值口径。";
    if (!keepOriginalLabel && label.length > labelLimit) next.label = `备注最多 ${labelLimit} 字。`;
    setIssues(next);
    if (Object.keys(next).length) {
      if (next.level) levelInput.current?.focus();
      else if (next.label) labelInput.current?.focus();
      return;
    }
    void run(() => save({ ...fields, level, label }, view.id), "无法保存阈值。", true);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (!next) {
          returnFocus.current = null;
          show({ kind: "list" });
        }
        onOpenChange(next);
      }}
      title={`阈值 · ${title}`}
      description=""
      className="finance-threshold-drawer"
      footer={
        view.kind === "list" ? (
          <Button
            ref={addButton}
            className="finance-threshold-add"
            disabled={busy}
            onClick={(event) => {
              returnFocus.current = event.currentTarget;
              show({
                kind: "form",
                draft: {
                  indicator_id: indicator.id,
                  series_key: seriesKey,
                  direction: "above",
                  level: "",
                  hysteresis: 0,
                  label: "",
                  enabled: true,
                },
              });
            }}
          >
            <span aria-hidden="true">+</span> 新增阈值
          </Button>
        ) : (
          <>
            <Button
              ref={view.kind === "delete" ? cancelDeletion : undefined}
              variant="outline"
              disabled={busy}
              onClick={() => show({ kind: "list" })}
            >
              取消
            </Button>
            {view.kind === "delete" ? (
              <Button
                variant="destructive"
                disabled={busy}
                onClick={() => void run(() => remove(view.item.id), "无法删除阈值。", true)}
              >
                确认删除
              </Button>
            ) : (
              <Button type="submit" form={formId} disabled={busy}>
                保存阈值
              </Button>
            )}
          </>
        )
      }
    >
      {error && (
        <p role="alert" className="finance-threshold-error">
          {error}
        </p>
      )}
      {view.kind === "list" &&
        (thresholds.length ? (
          <ul className="finance-threshold-list">
            {thresholds.map((item) => {
              const { id, label, level, enabled, series_key } = item;
              const rule = thresholdText(indicator, item);
              const note = label.trim();
              const name = note || rule;
              const hasBreach = enabled && breached.has(id);
              const value = currentBySeries.get(series_key)?.value;
              const status = hasBreach
                ? "已越线"
                : !enabled
                  ? "已停用"
                  : value == null
                    ? "等待数据"
                    : "未越线";
              const statusId = `${formId}-${id}-status`;
              return (
                <li key={id} className="finance-threshold-row" data-enabled={enabled}>
                  <span className="finance-threshold-rule">
                    {note && (
                      <>
                        <span className="finance-threshold-label">{note}</span>
                        {" · "}
                      </>
                    )}
                    {rule}
                  </span>
                  <Badge
                    id={statusId}
                    aria-live="polite"
                    variant={hasBreach ? "destructive" : "muted"}
                    className={hasBreach ? "finance-breach-badge" : undefined}
                  >
                    {status}
                  </Badge>
                  <div className="finance-threshold-row-actions">
                    <Switch
                      aria-label={`启用阈值：${name}`}
                      aria-describedby={statusId}
                      checked={enabled}
                      disabled={busy}
                      onCheckedChange={(nextEnabled) => {
                        const { id, ...fields } = item;
                        void run(
                          () => save({ ...fields, enabled: nextEnabled }, id),
                          "无法修改启用状态。",
                          false,
                        );
                      }}
                    />
                    <IconButton
                      disabled={busy}
                      label={`编辑 ${name}`}
                      title="编辑阈值"
                      onClick={(event) => {
                        returnFocus.current = event.currentTarget;
                        const { id, ...fields } = item;
                        show({
                          kind: "form",
                          id,
                          draft: { ...fields, level: String(level) },
                          originalLabel: label,
                        });
                      }}
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="m14 5 5 5M4 20l4.5-1 12-12a2.8 2.8 0 0 0-4-4l-12 12L4 20Z" />
                      </svg>
                    </IconButton>
                    <IconButton
                      disabled={busy}
                      label={`删除 ${name}`}
                      title="删除阈值"
                      onClick={(event) => {
                        returnFocus.current = event.currentTarget;
                        show({ kind: "delete", item });
                      }}
                    >
                      <svg
                        aria-hidden="true"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.8"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      >
                        <path d="M4 7h16M9 7V4h6v3m3 0-1 13H7L6 7m4 4v5m4-5v5" />
                      </svg>
                    </IconButton>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="finance-threshold-empty">暂无阈值。新增一条以在图表上标记水平线。</p>
        ))}
      {view.kind === "form" && (
        <form id={formId} noValidate onSubmit={submit} className="finance-threshold-form">
          <h3>{view.id ? "编辑阈值" : "新增阈值"}</h3>
          <label className="finance-field">
            方向
            <Select
              aria-label="方向"
              options={directions}
              value={view.draft.direction}
              disabled={busy}
              onValueChange={(value) => edit("direction", value === "below" ? "below" : "above")}
            />
          </label>
          <label className="finance-field">
            阈值数值
            <Input
              ref={levelInput}
              type="number"
              step="any"
              required
              disabled={busy}
              value={view.draft.level}
              aria-label="阈值数值"
              aria-invalid={Boolean(issues.level)}
              aria-describedby={issues.level ? `${formId}-level-error` : undefined}
              onChange={(event) => edit("level", event.target.value)}
            />
            {issues.level && (
              <span id={`${formId}-level-error`} role="alert" className="finance-threshold-error">
                {issues.level}
              </span>
            )}
          </label>
          {options.length > 0 && (
            <label className="finance-field">
              窗口或口径
              <Select
                aria-label="窗口或口径"
                aria-invalid={Boolean(issues.series_key)}
                aria-describedby={issues.series_key ? `${formId}-series-error` : undefined}
                options={options}
                value={view.draft.series_key}
                disabled={busy}
                onValueChange={(value) => edit("series_key", value)}
              />
              {issues.series_key && (
                <span
                  id={`${formId}-series-error`}
                  role="alert"
                  className="finance-threshold-error"
                >
                  {issues.series_key}
                </span>
              )}
            </label>
          )}
          <label className="finance-field">
            备注（可选）
            <Input
              ref={labelInput}
              type="text"
              maxLength={labelLimit}
              placeholder="如：交易拥挤"
              disabled={busy}
              value={view.draft.label}
              aria-label="备注（可选）"
              aria-invalid={Boolean(issues.label)}
              aria-describedby={issues.label ? `${formId}-label-error` : undefined}
              onChange={(event) => edit("label", event.target.value)}
            />
            {issues.label && (
              <span id={`${formId}-label-error`} role="alert" className="finance-threshold-error">
                {issues.label}
              </span>
            )}
          </label>
        </form>
      )}
      {view.kind === "delete" && (
        <div className="finance-threshold-form">
          <h3>删除阈值</h3>
          <p>
            将删除「{view.item.label.trim() || thresholdText(indicator, view.item)}
            」，并移除其图表标注和越线状态。
          </p>
        </div>
      )}
    </Dialog>
  );
}
