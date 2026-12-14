import { useEffect, useRef, useState } from "react";
import { Button, Dialog, IconButton, Input, PageHeader, Switch } from "@workbench/ui";
import {
  displayFinanceError,
  financeApi,
  useFinanceCache,
  useFinanceState,
  useFinanceUpdate,
} from "./api";
import { financeDate } from "./series-view";

export function FinanceSettings({
  api = financeApi,
  focusToken = false,
  onBack,
}: {
  api?: typeof financeApi;
  focusToken?: boolean;
  onBack?: () => void;
}) {
  const [value, setValue] = useState("");
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const [working, setWorking] = useState(false);
  const [rebuild, setRebuild] = useState(false);
  const [fallback, setFallback] = useState<boolean | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const token = useFinanceState((state) => state.token);
  const runtimeError = useFinanceState((state) => state.error);
  const { status, error } = useFinanceCache(api.cacheStatus);
  const update = useFinanceUpdate();
  const busy = working || update.status === "running" || update.status === "already_running";

  useEffect(() => {
    let live = true;
    void api.loadFallback().then(
      (enabled) => {
        if (live) setFallback(enabled);
      },
      (error: unknown) => {
        if (live) setFailure(displayFinanceError(error));
      },
    );
    return () => {
      live = false;
    };
  }, [api]);

  useEffect(() => {
    (focusToken ? tokenInput.current : back.current)?.focus({ preventScroll: !focusToken });
  }, [focusToken]);

  useEffect(() => {
    if (!onBack || rebuild) return;
    function returnOnEscape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      onBack?.();
    }
    window.addEventListener("keydown", returnOnEscape);
    return () => window.removeEventListener("keydown", returnOnEscape);
  }, [onBack, rebuild]);

  async function act(action: () => Promise<void>, success = "") {
    setWorking(true);
    setFailure("");
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (error) {
      setFailure(displayFinanceError(error));
    } finally {
      setWorking(false);
    }
  }

  return (
    <main className="finance-settings-page">
      <PageHeader
        className="finance-settings-header"
        title="设置"
        titleIcon={
          onBack && (
            <IconButton ref={back} label="返回金融指标" onClick={onBack}>
              <span aria-hidden="true">←</span>
            </IconButton>
          )
        }
        breadcrumb={
          <nav className="finance-settings-breadcrumb" aria-label="当前路径">
            <ol>
              <li>金融指标</li>
              <li aria-current="page">设置</li>
            </ol>
          </nav>
        }
      />
      <form
        className="finance-settings-section space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!busy && value.trim())
            void act(async () => {
              await api.saveToken(value);
              setValue("");
            }, "已保存凭据");
        }}
      >
        <h2 className="font-semibold">数据来源</h2>
        <p className="text-sm text-muted-foreground">Tushare 凭据由 Windows 凭据管理器保存。</p>
        <label className="finance-field">
          Tushare token
          <Input
            ref={tokenInput}
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={value}
            onChange={(event) => setValue(event.target.value)}
            disabled={busy}
          />
        </label>
        <p className="text-muted-foreground">
          {token?.configured
            ? `已设置${token.tail ? `（尾号 ${token.tail}）` : ""}`
            : token
              ? "尚未设置"
              : "正在读取凭据状态"}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || !value.trim()}>
            保存
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || !token?.configured}
            onClick={() => void act(api.verify, "连接正常，积分满足要求")}
          >
            测试连接
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || !token?.configured}
            onClick={() =>
              void act(async () => {
                await api.clearToken();
                setValue("");
              }, "已清除凭据")
            }
          >
            清除
          </Button>
        </div>
      </form>
      <section className="finance-settings-section space-y-2">
        <div className="finance-section-heading">
          <label htmlFor="finance-fallback" className="font-medium">
            Tushare 失败时使用 AKShare 备用源
          </label>
          <Switch
            id="finance-fallback"
            checked={fallback ?? true}
            disabled={busy || fallback === null}
            onCheckedChange={(enabled) => {
              void act(async () => {
                await api.saveFallback(enabled);
                setFallback(enabled);
              });
            }}
          />
        </div>
        <p className="text-sm text-muted-foreground">
          仅补交易日历、沪深300收盘和当天成交额。默认安装包不含该组件，未安装时会自动跳过。
        </p>
      </section>
      <section className="finance-settings-section space-y-2">
        <h2 className="font-medium">数据状态</h2>
        <p>
          最早 {financeDate(status?.firstDate)} · 最新 {financeDate(status?.latestDate)} ·{" "}
          {((status?.bytes ?? 0) / 1024 / 1024).toFixed(1)} MiB
        </p>
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={busy || !token?.configured}
            onClick={() => void act(() => api.requestUpdate())}
          >
            立即更新
          </Button>
          <Button variant="outline" disabled={working} onClick={() => void act(api.openDirectory)}>
            打开数据文件夹
          </Button>
          <Button
            variant="outline"
            disabled={busy || !token?.configured}
            onClick={() => setRebuild(true)}
          >
            重建金融数据
          </Button>
        </div>
      </section>
      {message && <p role="status">{message}</p>}
      {(failure || runtimeError || error || update.diagnostic?.message) && (
        <p className="text-destructive" role="alert">
          {failure || runtimeError || error || update.diagnostic?.message}
        </p>
      )}
      <Dialog
        open={rebuild}
        onOpenChange={setRebuild}
        title="重建金融数据？"
        description="这会重建本地金融行情缓存，预计需要 35–50 分钟。备忘录、日程和提醒将保留。"
        footer={
          <>
            <Button variant="outline" onClick={() => setRebuild(false)}>
              取消
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                setRebuild(false);
                void act(() => api.requestUpdate("full-rebuild"));
              }}
            >
              确认重建
            </Button>
          </>
        }
      />
    </main>
  );
}
