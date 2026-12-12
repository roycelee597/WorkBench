import { useEffect, useRef, useState } from "react";
import { Button, EmptyState, PageHeader } from "@workbench/ui";
import { useAiStore, type AiStore } from "./ai-store";
import { aiApi } from "./api";
import { aiError } from "../../../apps/desktop/src/core/ai/llm-client";
import { Composer } from "./components/Composer";
import { MessageList } from "./components/MessageList";
import { ErrorCard } from "./components/ErrorCard";
import { ClearHistoryDialog } from "./components/ClearHistoryDialog";

const examples = [
  "明天下午三点提醒我交实验报告",
  "明天有什么安排",
  "这周还有哪些没完成的提醒",
  "记一下：实验室门禁找张老师",
];

export function AiWorkbench({
  openSettings,
  manualCreate,
  focusVersion,
  financeAvailable = true,
  store = useAiStore,
}: {
  openSettings: () => void;
  manualCreate: () => void;
  focusVersion: number;
  financeAvailable?: boolean;
  store?: AiStore;
}) {
  const state = store();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [platformError, setPlatformError] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  const refresh = state.refresh;
  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => {
    textarea.current?.focus({ preventScroll: true });
  }, [focusVersion]);
  function openPlatform() {
    void aiApi.openPlatform().catch((error: unknown) => setPlatformError(aiError(error).message));
  }
  return (
    <section className="ai-workbench" aria-label="AI 助手工作台">
      <PageHeader
        title="AI 助手"
        actions={
          <>
            <Button
              variant="ghost"
              disabled={
                state.pending ||
                state.proposalBusy ||
                state.clearingHistory ||
                !state.messages.length
              }
              onClick={() => setConfirmClear(true)}
            >
              清空对话
            </Button>
            <Button variant="outline" onClick={openSettings}>
              设置
            </Button>
          </>
        }
      />
      <div className="ai-chat-surface">
        {state.historyError && (
          <p role="alert" className="text-destructive">
            {state.historyError}
          </p>
        )}
        {state.connectionError && (
          <ErrorCard
            error={state.connectionError}
            openSettings={openSettings}
            manualCreate={manualCreate}
            openPlatform={openPlatform}
          />
        )}
        {state.key?.configured === false && (
          <div className="ai-key-guide">
            <div>
              <strong>先连接你的 AI 助手</strong>
              <p>先在 设置 → AI 助手 填写 DeepSeek API key。</p>
            </div>
            <Button variant="outline" size="sm" onClick={openSettings}>
              去设置
            </Button>
          </div>
        )}
        {!state.messages.length ? (
          <div className="ai-welcome">
            <EmptyState
              className="gap-2 p-0"
              icon={
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.5"
                >
                  <path
                    d="M12 2.5 14.6 9.4 21.5 12l-6.9 2.6L12 21.5l-2.6-6.9L2.5 12l6.9-2.6Z"
                    strokeLinejoin="round"
                  />
                </svg>
              }
              message={
                <>
                  <h2>从一句话开始</h2>
                  <p>查询安排，或提出修改；所有写入都要核对卡片并确认。</p>
                </>
              }
            />
            <div className="ai-examples">
              {examples.map((example) => (
                <button
                  key={example}
                  type="button"
                  onClick={() => {
                    state.setDraft(example);
                    textarea.current?.focus();
                  }}
                >
                  {example}
                  <span aria-hidden="true">↗</span>
                </button>
              ))}
            </div>
          </div>
        ) : (
          <MessageList
            store={store}
            messages={state.messages}
            activity={state.activity}
            financeAvailable={financeAvailable}
            openSettings={openSettings}
            manualCreate={manualCreate}
            openPlatform={openPlatform}
          />
        )}
        {platformError && (
          <p role="alert" className="text-destructive">
            {platformError}
          </p>
        )}
        {state.connectionError && (
          <Button
            className="self-start"
            size="sm"
            variant="outline"
            disabled={state.checking}
            onClick={() => void state.refresh()}
          >
            重新读取设置
          </Button>
        )}
        <Composer
          value={state.draft}
          onChange={state.setDraft}
          send={() => void state.send()}
          disabled={
            state.pending || state.checking || state.clearingHistory || !state.key?.configured
          }
          pending={state.pending}
          activity={state.activity}
          inputRef={textarea}
        />
        <p className="ai-disclaimer">
          {state.checking ? "正在读取设置…" : `当前模型：${state.model}`} · AI
          可能理解有误，请核对回复。
        </p>
      </div>
      <ClearHistoryDialog store={store} open={confirmClear} setOpen={setConfirmClear} />
    </section>
  );
}
