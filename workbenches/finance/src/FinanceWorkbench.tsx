import { FINANCE_VALUATION_INDICES } from "@workbench/sdk";
import { AppIcon, Button, IconButton } from "@workbench/ui";
import { useState, type Ref } from "react";
import {
  displayFinanceError,
  financeApi,
  useFinanceCache,
  useFinanceState,
  useFinanceUpdate,
} from "./api";
import { FinanceDashboard, type FinanceDashboardData } from "./FinanceDashboard";
import { financeDate } from "./series-view";

const stages = {
  calendar: "交易日历",
  stock_basic: "证券目录",
  index: "指数数据",
  recent: "近期行情",
  backfill_valuation: "回填估值",
  backfill: "回填个股",
  compute: "计算指标",
};

type WorkbenchApi = FinanceDashboardData &
  Pick<typeof financeApi, "cacheStatus" | "cancelUpdate" | "requestUpdate">;

export function FinanceWorkbench({
  api = financeApi,
  settingsButton,
  openSettings,
}: {
  api?: WorkbenchApi;
  settingsButton?: Ref<HTMLButtonElement>;
  openSettings: (target?: "token") => void;
}) {
  const update = useFinanceUpdate();
  const token = useFinanceState((state) => state.token);
  const runtimeError = useFinanceState((state) => state.error);
  const { status: cache } = useFinanceCache(api.cacheStatus);
  const [actionError, setActionError] = useState<string>();
  const [partialOpen, setPartialOpen] = useState(false);
  const [updateMenuOpen, setUpdateMenuOpen] = useState(false);
  const busy = update.status === "running" || update.status === "already_running";
  const partial = update.status === "partial";
  const diagnostic = update.diagnostic;
  const missingToken = diagnostic?.code === "TOKEN_MISSING" || token?.configured === false;
  const tokenProblem = missingToken || diagnostic?.code === "TOKEN_INVALID";
  const failure =
    actionError ??
    (!busy &&
      (missingToken
        ? "尚未设置 Tushare token，请在设置中填写。"
        : update.status === "failed" || diagnostic?.code === "TOKEN_INVALID"
          ? (diagnostic?.message ?? runtimeError ?? "更新失败，请重试。")
          : !partial
            ? runtimeError
            : null));
  const progress = update.progress;
  const detail = update.stage ? stages[update.stage] : undefined;
  const progressLabel =
    detail && progress && progress.total > 0
      ? `${detail} ${progress.done}/${progress.total}`
      : detail;
  const progressIndex = FINANCE_VALUATION_INDICES.find(
    ({ value }) => value === progress?.index,
  )?.label;
  const date = cache?.latestDate;

  function retry() {
    setActionError(undefined);
    void api.requestUpdate().catch((error: unknown) => setActionError(displayFinanceError(error)));
  }

  function stop() {
    setActionError(undefined);
    setUpdateMenuOpen(false);
    void api.cancelUpdate().catch((error: unknown) => setActionError(displayFinanceError(error)));
  }

  return (
    <main className="finance-workbench" aria-label="金融指标工作台">
      <header className="finance-header">
        <div className="finance-heading">
          <AppIcon icon="line-chart" accent="green" />
          <h1>金融指标</h1>
        </div>
        <div className="finance-update-status">
          <span className="text-sm text-muted-foreground">
            数据截至 {date ? financeDate(date).slice(5) : "—"}
          </span>
          {busy && (
            <div className="finance-progress">
              <span role="status" title={progressIndex}>
                {progressLabel ?? "更新中…"}
              </span>
              <progress
                aria-label="更新进度"
                aria-valuetext={
                  progressIndex ? `${progressLabel}，${progressIndex}` : progressLabel
                }
                {...(progress && progress.total > 0
                  ? { value: progress.done, max: progress.total }
                  : {})}
              />
              <div className="finance-menu">
                <IconButton
                  label="更新选项"
                  aria-expanded={updateMenuOpen}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setUpdateMenuOpen(false);
                  }}
                  onClick={() => setUpdateMenuOpen((value) => !value)}
                >
                  <span aria-hidden="true">···</span>
                </IconButton>
                {updateMenuOpen && (
                  <div className="finance-menu-content">
                    <Button variant="ghost" size="sm" onClick={stop}>
                      停止更新
                    </Button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
        <div className="finance-header-actions">
          <IconButton ref={settingsButton} label="金融设置" onClick={() => openSettings()}>
            <AppIcon icon="settings" accent="slate" />
          </IconButton>
        </div>
      </header>
      {failure ? (
        <div className="finance-status-error" role="alert">
          <span>{failure}</span>
          <div className="flex flex-wrap gap-2">
            {!tokenProblem && (
              <Button variant="destructive" size="sm" onClick={retry}>
                重试
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => openSettings("token")}>
              去设置
            </Button>
          </div>
        </div>
      ) : partial ? (
        <div className="finance-status-partial">
          <button
            type="button"
            aria-expanded={partialOpen}
            onClick={() => setPartialOpen((value) => !value)}
          >
            部分数据待补齐
            <span aria-hidden="true">{partialOpen ? " ▴" : " ▾"}</span>
          </button>
          {partialOpen && <p>{diagnostic?.message ?? "下次更新会继续补齐缺失的交易日。"}</p>}
        </div>
      ) : null}
      <FinanceDashboard api={api} revision={update.revision} busy={busy} />
    </main>
  );
}
