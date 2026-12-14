import { Badge, Button, Dialog, Input, Select } from "@workbench/ui";
import { useState, type FormEvent } from "react";
import type {
  FinanceIndicator as IndicatorMeta,
  FinanceModuleThreshold as FinanceThreshold,
  FinancePoint,
  FinanceThresholdInput as ThresholdInput,
} from "@workbench/sdk";
import { valuationSeries } from "./valuation-series";

const directionLabels = { above: "高于", below: "低于" };
type Draft = {
  id?: string;
  seriesKey: string;
  direction: ThresholdInput["direction"];
  level: string;
  hysteresis: number;
  label: string;
  enabled: boolean;
};

export function ThresholdPanel({
  indicator,
  seriesKey,
  thresholds,
  currentBySeries,
  breached,
  save,
  remove,
}: {
  indicator: IndicatorMeta;
  seriesKey: string;
  thresholds: FinanceThreshold[];
  currentBySeries: ReadonlyMap<string, FinancePoint | undefined>;
  breached: ReadonlySet<string>;
  save: (input: ThresholdInput, id?: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>();
  const [deleting, setDeleting] = useState<FinanceThreshold>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function run(job: () => Promise<void>) {
    setBusy(true);
    setError(undefined);
    try {
      await job();
      setDraft(undefined);
      setDeleting(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法保存阈值");
    } finally {
      setBusy(false);
    }
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || busy) return;
    const { id, level, seriesKey: target, ...rest } = draft;
    void run(() =>
      save({ ...rest, series_key: target, indicator_id: indicator.id, level: Number(level) }, id),
    );
  }
  return (
    <section className="finance-card finance-thresholds" aria-label="阈值">
      <h2>
        <Button
          variant="ghost"
          className="w-full justify-between"
          aria-expanded={open}
          aria-controls="finance-threshold-list"
          onClick={() => setOpen((value) => !value)}
        >
          阈值（{thresholds.length}）<span aria-hidden="true">{open ? "▴" : "▾"}</span>
        </Button>
      </h2>
      <div id="finance-threshold-list" hidden={!open}>
        <div className="finance-section-heading">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              setError(undefined);
              setDraft({
                seriesKey,
                direction: "above",
                level: "",
                hysteresis: 0,
                label: "",
                enabled: true,
              });
            }}
          >
            新增阈值
          </Button>
        </div>
        {error && !deleting && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {!thresholds.length && <p className="text-sm text-muted-foreground">暂无阈值</p>}
        {thresholds.map((item) => {
          const { id, indicator_id, series_key, direction, level, hysteresis, enabled, label } =
            item;
          const hasBreach = breached.has(id);
          const value = currentBySeries.get(series_key)?.value;
          const valuation = valuationSeries(series_key);
          const unit = (valuation?.percent ?? indicator.unit === "percent") ? "%" : "";
          return (
            <div
              key={id}
              className="flex flex-wrap items-center justify-between gap-2 border-t border-border py-2"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="text-sm font-medium">
                  {label || "阈值"} · {valuation ? `${valuation.label} ` : ""}
                  {directionLabels[direction]} {level}
                  {unit}
                </span>
                <Badge
                  variant={hasBreach ? "destructive" : "muted"}
                  className={hasBreach ? "finance-breach-badge gap-1" : undefined}
                >
                  {hasBreach ? (
                    <>
                      <span aria-hidden="true">!</span>
                      <span>已越线</span>
                    </>
                  ) : enabled ? (
                    value == null ? (
                      "等待数据"
                    ) : (
                      "未越线"
                    )
                  ) : (
                    "已停用"
                  )}
                </Badge>
              </div>
              <div className="flex flex-wrap gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`编辑 ${label || level}`}
                  onClick={() => {
                    setError(undefined);
                    setDraft({
                      id,
                      seriesKey: series_key,
                      direction,
                      level: String(level),
                      hysteresis,
                      enabled,
                      label,
                    });
                  }}
                >
                  编辑
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`${enabled ? "停用" : "启用"} ${label || level}`}
                  onClick={() =>
                    void run(() =>
                      save(
                        {
                          indicator_id,
                          series_key,
                          direction,
                          level,
                          hysteresis,
                          enabled: !enabled,
                          label,
                        },
                        id,
                      ),
                    )
                  }
                >
                  {enabled ? "停用" : "启用"}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`删除 ${label || level}`}
                  onClick={() => {
                    setError(undefined);
                    setDeleting(item);
                  }}
                >
                  删除
                </Button>
              </div>
            </div>
          );
        })}
        {draft && (
          <form
            onSubmit={submit}
            className="space-y-3 rounded-lg border border-border p-3"
            aria-label={draft.id ? "编辑阈值" : "新增阈值"}
          >
            {valuationSeries(draft.seriesKey) && (
              <p className="text-sm text-muted-foreground">
                {valuationSeries(draft.seriesKey)?.label}
              </p>
            )}
            <div className="grid gap-3 text-sm sm:grid-cols-2">
              <label className="finance-field">
                方向
                <Select
                  aria-label="方向"
                  options={[
                    { value: "above", label: "高于" },
                    { value: "below", label: "低于" },
                  ]}
                  value={draft.direction}
                  onValueChange={(value) =>
                    setDraft({ ...draft, direction: value === "below" ? "below" : "above" })
                  }
                />
              </label>
              <label className="finance-field">
                阈值数值
                <Input
                  type="number"
                  step="any"
                  required
                  value={draft.level}
                  onChange={(event) => setDraft({ ...draft, level: event.target.value })}
                />
              </label>
              <label className="finance-field sm:col-span-2">
                备注
                <Input
                  value={draft.label}
                  onChange={(event) => setDraft({ ...draft, label: event.target.value })}
                />
              </label>
            </div>
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => setDraft(undefined)}
              >
                取消
              </Button>
              <Button type="submit" size="sm" disabled={busy}>
                保存阈值
              </Button>
            </div>
          </form>
        )}
      </div>
      <Dialog
        open={Boolean(deleting)}
        onOpenChange={(opened) => {
          if (!opened && !busy) setDeleting(undefined);
        }}
        title="删除阈值"
        description="删除后将移除此阈值的图表标注和越线状态。"
        footer={
          <>
            <Button variant="outline" disabled={busy} onClick={() => setDeleting(undefined)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => {
                if (deleting) void run(() => remove(deleting.id));
              }}
            >
              确认删除
            </Button>
          </>
        }
      >
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
      </Dialog>
    </section>
  );
}
