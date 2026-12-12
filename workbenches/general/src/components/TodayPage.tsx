import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Bell, CalendarDays, Check, Circle, FileText, ArrowUpRight, Pin } from "lucide-react";
import { Badge, Button, EmptyState } from "@workbench/ui";
import { generalApi, memoTitle, type ReminderItem } from "../api";
import { watchToday, type TodayData } from "../today-model";
import { workspace } from "../workspace-store";
import { reminderTime } from "../reminder-model";

function eventDuration(minutes: number) {
  const hours = Math.floor(minutes / 60);
  const remaining = minutes % 60;
  if (!hours) return `${minutes} 分钟`;
  return remaining ? `${hours} 小时 ${remaining} 分钟` : `${hours} 小时`;
}

export function TodayPage({
  dateTarget,
  summaryTarget,
  onNewEvent,
}: {
  dateTarget?: HTMLElement | null;
  summaryTarget?: HTMLElement | null;
  onNewEvent: () => void;
}) {
  const state = workspace.useWorkspace();
  const [now, setNow] = useState(() => Date.now());
  const [data, setData] = useState<TodayData>({ events: [], reminders: [], memos: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const sequence = useRef(0);
  const writing = useRef(false);
  const refresh = useRef<() => Promise<void>>(async () => undefined);
  useEffect(() => {
    let current = true;
    const generation = sequence;
    let off: (() => void) | undefined;
    const reload = async () => {
      const id = ++generation.current;
      try {
        const result = await generalApi.loadToday();
        if (current && id === generation.current) {
          setData(result);
          setError(null);
        }
      } catch (error) {
        if (current && id === generation.current)
          setError(error instanceof Error ? error.message : "未能读取今天的内容，请重试。");
      } finally {
        if (current) setLoading(false);
      }
    };
    refresh.current = reload;
    void reload();
    void generalApi
      .subscribeChanges(() => {
        void reload();
      })
      .then((unsubscribe) => {
        if (current) off = unsubscribe;
        else unsubscribe();
      })
      .catch(() => {
        if (current) setError("内容更新监听暂不可用，请重新打开今天页。");
      });
    const day = watchToday(() => {
      void reload();
    }, setNow);
    window.addEventListener("focus", day.check);
    document.addEventListener("visibilitychange", day.check);
    return () => {
      current = false;
      generation.current++;
      off?.();
      day.stop();
      window.removeEventListener("focus", day.check);
      document.removeEventListener("visibilitychange", day.check);
    };
  }, []);
  async function complete(item: ReminderItem) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setError(null);
    try {
      await generalApi.completeReminderItem(item);
      await refresh.current();
    } catch (error) {
      setError(error instanceof Error ? error.message : "未能完成提醒，请重试。");
    } finally {
      writing.current = false;
      setBusy(false);
    }
  }
  const clock = new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const date = new Intl.DateTimeFormat("zh-CN", { month: "long", day: "numeric" });
  const weekday = new Intl.DateTimeFormat("zh-CN", { weekday: "long" });
  const formattedDate = `${date.format(now)} ${weekday.format(now)}`;
  const summary = loading
    ? "正在读取今天的安排…"
    : `今天 ${data.events.length} 项日程 · ${data.reminders.length} 条提醒`;
  return (
    <section className="today-overview" aria-label="今天总览" aria-busy={loading}>
      {dateTarget && createPortal(formattedDate, dateTarget)}
      {summaryTarget && createPortal(summary, summaryTarget)}
      {error && (
        <div className="calendar-error" role="alert">
          <span>{error}</span>
          <Button size="sm" variant="outline" onClick={() => void refresh.current()}>
            重试
          </Button>
        </div>
      )}
      <div className="overview-agenda">
        <section className="overview-group">
          <header>
            <CalendarDays size={16} aria-hidden />
            <h2>今天的日程</h2>
          </header>
          {data.events.length ? (
            <ul className="overview-rows" role="list">
              {data.events.map((item) => {
                const note = item.event.notes.trim().split(/\r?\n/, 1)[0];
                const minutes = Math.max(1, Math.round((item.end_at - item.start_at) / 60_000));
                return (
                  <li key={item.key}>
                    <button
                      type="button"
                      disabled={state.busy}
                      className="overview-action overview-event"
                      onClick={() => void state.openCalendar(item)}
                    >
                      <span className="overview-event-time">
                        {item.event.all_day ? "全天" : clock.format(item.start_at)}
                      </span>
                      <span
                        className="overview-event-color"
                        style={{
                          backgroundColor: item.event.color ?? "var(--primary)",
                          blockSize: Math.min(32, 10 + minutes / 5),
                        }}
                        aria-hidden
                      />
                      <span className="overview-item-copy">
                        <strong title={item.event.title}>{item.event.title}</strong>
                        {note && <small title={note}>{note}</small>}
                      </span>
                      {!item.event.all_day && (
                        <small className="overview-event-duration">{eventDuration(minutes)}</small>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : loading ? (
            <p className="overview-loading" role="status">
              正在读取日程…
            </p>
          ) : (
            <EmptyState
              icon={<CalendarDays size={22} />}
              message="今天还没有日程。"
              action={
                <Button size="sm" variant="outline" disabled={state.busy} onClick={onNewEvent}>
                  新建日程
                </Button>
              }
            />
          )}
        </section>
        <section className="overview-group">
          <header>
            <Bell size={16} aria-hidden />
            <h2>今天和逾期提醒</h2>
          </header>
          {data.reminders.length ? (
            <ul className="overview-rows" role="list">
              {data.reminders.map((item) => {
                const overdue = item.due_at !== null && item.due_at < now;
                return (
                  <li key={item.key} className="overview-reminder">
                    <button
                      type="button"
                      className="reminder-check"
                      disabled={busy || state.busy}
                      aria-label={`完成 ${item.title}`}
                      onClick={() => void complete(item)}
                    >
                      {busy ? <Check size={18} aria-hidden /> : <Circle size={19} aria-hidden />}
                    </button>
                    <button
                      disabled={state.busy}
                      type="button"
                      className="overview-action overview-reminder-target"
                      onClick={() =>
                        void state.openReminder({
                          reminderId: item.reminder.id,
                          dueAt: item.due_at,
                          scheduleVersion: item.reminder.schedule_version,
                          ...(item.occurrenceId ? { occurrenceId: item.occurrenceId } : {}),
                        })
                      }
                    >
                      <span className="overview-item-copy">
                        <strong title={item.title}>
                          {item.reminder.source === "event" && (
                            <CalendarDays size={14} aria-hidden />
                          )}
                          {item.title}
                        </strong>
                        <small>{reminderTime(item)}</small>
                      </span>
                      <Badge variant={overdue ? "destructive" : "warning"}>
                        {overdue ? "逾期" : "今日到期"}
                      </Badge>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : loading ? (
            <p className="overview-loading" role="status">
              正在读取提醒…
            </p>
          ) : (
            <EmptyState
              icon={<Bell size={22} />}
              message="没有今天或逾期的待办提醒。"
              action={
                <Button
                  size="sm"
                  variant="outline"
                  disabled={state.busy}
                  onClick={() => void state.newReminder()}
                >
                  新建提醒
                </Button>
              }
            />
          )}
        </section>
      </div>
      <section className="overview-group overview-pinned">
        <header>
          <Pin size={16} aria-hidden />
          <h2>置顶备忘录</h2>
        </header>
        {data.memos.length ? (
          <ul className="overview-memo-grid" role="list">
            {data.memos.map((memo) => (
              <li key={memo.id}>
                <button
                  type="button"
                  className="overview-action overview-memo"
                  disabled={state.busy}
                  onClick={() => void state.openMemo(memo.id)}
                >
                  <strong title={memoTitle(memo)}>{memoTitle(memo)}</strong>
                  <span className="overview-memo-preview">{memo.preview || "还没有正文"}</span>
                  <time dateTime={new Date(memo.updated_at).toISOString()}>
                    {date.format(memo.updated_at)}
                  </time>
                  <ArrowUpRight size={14} aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        ) : loading ? (
          <p className="overview-loading" role="status">
            正在读取备忘录…
          </p>
        ) : (
          <EmptyState
            icon={<FileText size={22} />}
            message="置顶的备忘录会显示在这里。"
            action={
              <Button
                size="sm"
                variant="outline"
                disabled={state.busy}
                onClick={() => void state.navigate("memos")}
              >
                去备忘录
              </Button>
            }
          />
        )}
      </section>
    </section>
  );
}
