import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Button, Input, Section, Select } from "@workbench/ui";
import { aiApi, type AiApi } from "./api";
import { AiShortcutSettings } from "./AiShortcutSettings";
import { AiLimitsSettings } from "./AiLimitsSettings";
import {
  aiError,
  aiModelSchema,
  type AiKeyStatus,
  type AiModel,
  DEFAULT_AI_MODEL,
} from "../../../apps/desktop/src/core/ai/llm-client";

const AiHistorySettings = lazy(async () => ({
  default: (await import("./AiHistorySettings")).AiHistorySettings,
}));

export function AiSettings({
  api = aiApi,
  embedded = false,
  onSummaryChange,
}: { api?: AiApi; embedded?: boolean; onSummaryChange?: (summary: string) => void } = {}) {
  const [status, setStatus] = useState<AiKeyStatus | null>(null);
  const [model, setModel] = useState<AiModel>(DEFAULT_AI_MODEL);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");
  const working = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    let live = true;
    void Promise.all([api.keyStatus(), api.loadModel()])
      .then(([key, selected]) => {
        if (live) {
          setStatus(key);
          setModel(selected);
        }
      })
      .catch((error: unknown) => {
        if (live) setFailure(aiError(error).message);
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [api]);

  useEffect(() => {
    if (loading) return;
    const key = status?.configured
      ? `已配置（尾号 ${status.tail}）`
      : status
        ? "未配置"
        : "状态暂不可用";
    onSummaryChange?.(`${key} · ${model}`);
  }, [loading, status, model, onSummaryChange]);

  async function act(action: () => Promise<void>, success = "") {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setFailure("");
    setMessage("");
    try {
      await action();
      setMessage(success);
    } catch (error) {
      setFailure(aiError(error).message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  }
  const description = "DeepSeek API key 仅保存在本机 Windows 凭据管理器中，保存后只显示末 4 位。";
  const content = (
    <>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (busy || loading || !input.current) return;
          const key = input.current.value;
          input.current.value = "";
          void act(async () => {
            setStatus(await api.saveKey(key));
          }, "已保存 API key");
        }}
      >
        <label className="grid max-w-md gap-2 font-medium">
          DeepSeek API key
          <Input
            ref={input}
            type="password"
            autoComplete="off"
            spellCheck={false}
            maxLength={200}
            disabled={busy || loading}
          />
        </label>
        <p className="text-muted-foreground">
          {status?.configured
            ? `已设置（尾号 ${status.tail}）`
            : loading
              ? "正在读取凭据状态…"
              : status
                ? "尚未设置"
                : "无法读取凭据状态，请重试"}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy || loading}>
            保存
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || loading || !status?.configured}
            onClick={() => void act(api.testKey, "连接正常")}
          >
            测试连接
          </Button>
          <Button
            type="button"
            variant="outline"
            disabled={busy || loading || status?.configured === false}
            onClick={() =>
              void act(async () => {
                await api.clearKey();
                if (input.current) input.current.value = "";
                setStatus((previous) =>
                  previous ? { ...previous, configured: false, tail: null } : previous,
                );
                setStatus(await api.keyStatus());
              }, "已清除 API key")
            }
          >
            清除
          </Button>
        </div>
      </form>
      <p className="text-muted-foreground">
        在{" "}
        <Button
          size="sm"
          variant="ghost"
          className="px-2 text-primary underline"
          disabled={busy}
          onClick={() => void act(api.openPlatform)}
        >
          DeepSeek 开放平台
        </Button>{" "}
        申请 API key，链接会在系统浏览器打开。
      </p>
      <div className="grid max-w-md gap-2">
        <label htmlFor="ai-settings-model" className="font-medium">
          模型
        </label>
        <Select
          id="ai-settings-model"
          value={model}
          disabled={busy || loading}
          options={[
            { value: "deepseek-flash", label: "deepseek-flash（默认，快速）" },
            { value: "deepseek-v4-pro", label: "deepseek-v4-pro" },
          ]}
          onValueChange={(value) => {
            const next = aiModelSchema.safeParse(value);
            if (next.success)
              void act(async () => {
                await api.saveModel(next.data);
                setModel(next.data);
              }, "已保存模型设置");
          }}
        />
      </div>
      <div className="space-y-2 border-t border-border pt-3">
        <h3 className="font-medium">今日用量（北京时间）</h3>
        <p>
          {status
            ? `${status.usage.date} · 已调用 ${status.usage.calls} 次 · 输入 ${status.usage.prompt_tokens} / 输出 ${status.usage.completion_tokens} token`
            : "暂未读取用量"}
        </p>
        <p className="text-muted-foreground">
          请求发出后即计数，失败和超时也会计入。测试连接不计模型调用。
        </p>
        <Button
          type="button"
          variant="outline"
          disabled={busy || loading}
          onClick={() =>
            void act(async () => {
              setStatus(await api.keyStatus());
            })
          }
        >
          刷新用量 / 重试
        </Button>
      </div>
      {busy && <p role="status">正在处理…</p>}
      {message && <p role="status">{message}</p>}
      {failure && (
        <p className="text-destructive" role="alert">
          {failure}
        </p>
      )}
      <AiShortcutSettings api={api} />
      <AiLimitsSettings api={api} />
      <Suspense fallback={null}>
        <AiHistorySettings api={api} />
      </Suspense>
    </>
  );
  return embedded ? (
    <div className="space-y-4">
      <p className="text-muted-foreground">{description}</p>
      {content}
    </div>
  ) : (
    <Section id="ai-settings" title="AI 助手" description={description}>
      {content}
    </Section>
  );
}
