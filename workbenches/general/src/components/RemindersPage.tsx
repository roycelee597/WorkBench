import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bell,
  CalendarDays,
  Check,
  Circle,
  Flag,
  Plus,
  Repeat2,
  Trash2,
  AlarmClock,
} from "lucide-react";
import { Badge, Button, Dialog, EmptyState, ListRow, cn } from "@workbench/ui";
import { generalApi, isFinanceReminder, type ReminderItem, type ReminderTarget } from "../api";
import {
  priorities,
  reminderFields,
  reminderForm,
  reminderGroups,
  filterReminders,
  reminderTime,
  type ReminderFormDraft,
  type ReminderGroup,
} from "../reminder-model";
import { ReminderFields } from "./ReminderFields";
import { WorkspacePageActions } from "./WorkspacePageActions";
import { workspace } from "../workspace-store";

const message = (error: unknown) =>
  error instanceof Error ? error.message : "操作未完成，请刷新后重试。";
function ReminderEditor({
  item,
  onClose,
  onSaved,
  visible = true,
}: {
  item?: ReminderItem | undefined;
  onClose: () => void;
  onSaved: () => Promise<void>;
  visible?: boolean;
}) {
  const [initial] = useState(() => reminderForm(item?.reminder));
  const [draft, setDraft] = useState<ReminderFormDraft>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const historical = Boolean(item && (!item.isCurrent || item.completed_at !== null));
  const generated = item?.reminder.source === "event";
  async function run(action: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
      onClose();
      await onSaved();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  function target(): ReminderTarget {
    return {
      reminderId: item!.reminder.id,
      dueAt: item!.due_at,
      scheduleVersion: item!.reminder.schedule_version,
      ...(item?.occurrenceId ? { occurrenceId: item.occurrenceId } : {}),
    };
  }
  function save() {
    try {
      const fields = reminderFields(draft, initial, item?.reminder);
      if (generated && item) {
        fields.title = item.reminder.title;
        fields.notes = item.reminder.notes;
      }
      void run(() =>
        item
          ? generalApi.saveReminder(item.reminder.id, fields, item.reminder)
          : generalApi.createReminder(fields),
      );
    } catch (error) {
      setError(message(error));
    }
  }
  return (
    <Dialog
      open={visible}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      className="calendar-form-dialog"
      title={deleting ? "删除这条提醒？" : item ? "提醒详情" : "新建提醒"}
      description={
        deleting
          ? "提醒及其实例状态会进入回收站，30 天内可以恢复。"
          : generated
            ? "此提醒由日程生成，请在日程中修改时间和内容。"
            : historical
              ? "这是已触发或完成的实例，下一次提醒独立保留。"
              : "为重要的事留一个提醒，也可以只作为待办。"
      }
      footer={
        deleting ? (
          <>
            <Button variant="outline" disabled={busy} onClick={() => setDeleting(false)}>
              返回
            </Button>
            <Button
              variant="destructive"
              disabled={busy}
              onClick={() => void run(() => generalApi.deleteReminder(item!.reminder.id))}
            >
              移入回收站
            </Button>
          </>
        ) : (
          <>
            <Button variant="outline" disabled={busy} onClick={onClose}>
              关闭
            </Button>
            {item && item.completed_at === null && (
              <>
                <Button
                  variant="outline"
                  disabled={busy || item.due_at === null}
                  onClick={() => void run(() => generalApi.snoozeReminder(target()))}
                >
                  <AlarmClock />
                  稍后 10 分钟
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => void run(() => generalApi.completeReminder(target()))}
                >
                  <Check />
                  完成
                </Button>
              </>
            )}
            {!historical && (
              <Button form="reminder-form" type="submit" disabled={busy}>
                {busy ? "正在保存…" : "保存"}
              </Button>
            )}
          </>
        )
      }
    >
      {error && (
        <p className="event-form-error" role="alert">
          {error}
        </p>
      )}
      {!deleting &&
        (historical ? (
          <div className="reminder-history">
            <h3>{item!.title}</h3>
            <p>{reminderTime(item!, item!.reminder.timezone)}</p>
            <div>{item!.notes || "没有备注"}</div>
            {item!.completed_at !== null && (
              <p>完成于 {new Date(item!.completed_at).toLocaleString("zh-CN")}</p>
            )}
          </div>
        ) : (
          <form
            id="reminder-form"
            className="event-form"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            <ReminderFields
              draft={draft}
              onChange={setDraft}
              disabled={busy}
              generated={generated}
              autoFocus
            >
              {item && (
                <Button
                  type="button"
                  variant="ghost"
                  className="justify-self-start"
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 />
                  删除提醒
                </Button>
              )}
            </ReminderFields>
          </form>
        ))}
    </Dialog>
  );
}

export function RemindersPage({
  focus,
  createRequested = false,
  visible = true,
  headerActionsTarget,
}: {
  focus?: ReminderTarget | null;
  createRequested?: boolean;
  visible?: boolean;
  headerActionsTarget?: HTMLElement | null;
}) {
  const [items, setItems] = useState<ReminderItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [group, setGroup] = useState<ReminderGroup>(focus ? "all" : "today");
  const [selected, setSelected] = useState<string | null>(null);
  const [dismissedFocus, setDismissedFocus] = useState(false);
  const [newOpen, setNewOpen] = useState(createRequested);
  const [now, setNow] = useState(() => Date.now());
  const request = useRef(0);
  const reload = useCallback(async () => {
    const id = ++request.current;
    const rows = await generalApi.listReminders();
    if (id === request.current) setItems(rows);
  }, []);
  useEffect(() => {
    const generation = request;
    const id = ++generation.current;
    let current = true;
    let off: (() => void) | undefined;
    void generalApi
      .listReminders()
      .then((rows) => {
        if (current && id === generation.current) setItems(rows);
      })
      .catch((error: unknown) => {
        if (current) setError(message(error));
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    void generalApi
      .subscribeChanges(() => {
        if (current) void reload().catch((error: unknown) => setError(message(error)));
      })
      .then((unsubscribe) => {
        if (current) off = unsubscribe;
        else unsubscribe();
      })
      .catch((error: unknown) => {
        if (current) setError(message(error));
      });
    const timer = setInterval(() => {
      setNow(Date.now());
      void reload().catch((error: unknown) => setError(message(error)));
    }, 30_000);
    if (createRequested) workspace.useWorkspace.setState({ reminderCreate: false });
    return () => {
      current = false;
      generation.current++;
      off?.();
      clearInterval(timer);
    };
  }, [reload, createRequested]);
  const rows = filterReminders(items, group, now);
  const active = selected
    ? items.find((item) => item.key === selected)
    : !dismissedFocus && focus
      ? items.find((item) =>
          focus.occurrenceId
            ? item.occurrenceId === focus.occurrenceId
            : item.reminder.id === focus.reminderId &&
              (focus.dueAt !== undefined
                ? item.due_at === focus.dueAt &&
                  item.reminder.schedule_version === focus.scheduleVersion
                : item.isCurrent),
        )
      : undefined;
  function close() {
    setSelected(null);
    setNewOpen(false);
    setDismissedFocus(true);
  }
  async function complete(item: ReminderItem) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await generalApi.completeReminder({
        reminderId: item.reminder.id,
        dueAt: item.due_at,
        scheduleVersion: item.reminder.schedule_version,
        ...(item.occurrenceId ? { occurrenceId: item.occurrenceId } : {}),
      });
      await reload();
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="reminders-page">
      <WorkspacePageActions target={headerActionsTarget}>
        <select
          className="workspace-filter"
          aria-label="提醒分组"
          value={group}
          onChange={(event) => {
            const choice = reminderGroups.find(({ value }) => value === event.target.value);
            if (choice) setGroup(choice.value);
          }}
        >
          {reminderGroups.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label} · {filterReminders(items, choice.value, now).length}
            </option>
          ))}
        </select>
        <Button
          size="sm"
          onClick={() => {
            setNewOpen(true);
            setError(null);
          }}
        >
          <Plus aria-hidden="true" />
          新建提醒
        </Button>
      </WorkspacePageActions>
      <div className="reminders-main">
        <div className="workspace-list-heading">
          <h2 id="reminders-list-title">
            {reminderGroups.find((choice) => choice.value === group)?.label}
          </h2>
          <span>{rows.length} 条</span>
        </div>
        {error && (
          <div className="calendar-error" role="alert">
            <span>{error}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() =>
                void reload()
                  .then(() => setError(null))
                  .catch((error: unknown) => setError(message(error)))
              }
            >
              刷新
            </Button>
          </div>
        )}
        {!loading && focus && !active && !dismissedFocus && (
          <p className="reminder-focus-note">这条通知对应的提醒已改变或删除，请查看当前列表。</p>
        )}
        <div
          className="reminder-list"
          role="list"
          aria-labelledby="reminders-list-title"
          aria-busy={loading}
        >
          {rows.map((item) => {
            const due = item.snooze_until ?? item.due_at;
            return (
              <div
                role="listitem"
                className={cn("reminder-card", item.completed_at !== null && "completed")}
                key={item.key}
              >
                <button
                  type="button"
                  className="reminder-check"
                  disabled={busy || item.completed_at !== null}
                  aria-label={`完成 ${item.title}`}
                  aria-pressed={item.completed_at !== null}
                  onClick={() => void complete(item)}
                >
                  {item.completed_at !== null ? (
                    <Check size={18} aria-hidden="true" />
                  ) : (
                    <Circle size={18} aria-hidden="true" />
                  )}
                </button>
                <ListRow
                  className="reminder-content"
                  selected={active?.key === item.key}
                  onClick={() => {
                    setSelected(item.key);
                    setNewOpen(false);
                  }}
                  title={
                    <span className="reminder-title">
                      {item.reminder.source === "event" && (
                        <CalendarDays size={15} aria-label="由日程生成" />
                      )}
                      <span>{item.title}</span>
                      {isFinanceReminder(item.reminder) && <Badge variant="muted">金融</Badge>}
                      {item.reminder.rrule && <Repeat2 size={13} aria-label="重复提醒" />}
                    </span>
                  }
                  description={
                    <>
                      {item.notes && (
                        <span className="reminder-note">{item.notes.split(/\r?\n/, 1)[0]}</span>
                      )}
                      <span
                        className={cn(
                          "reminder-due",
                          item.completed_at === null && due !== null && due < now && "overdue",
                        )}
                      >
                        {item.completed_at !== null
                          ? `完成于 ${new Date(item.completed_at).toLocaleString("zh-CN")}`
                          : reminderTime(item)}
                        {item.notified_at !== null && item.completed_at === null && (
                          <Badge variant="muted">已通知</Badge>
                        )}
                        {!item.isCurrent && item.completed_at === null && (
                          <Badge variant="muted">较早的实例</Badge>
                        )}
                      </span>
                    </>
                  }
                  trailing={
                    item.priority > 0 ? (
                      <span
                        className={`reminder-priority priority-${item.priority}`}
                        title={`${priorities[item.priority]}优先级`}
                      >
                        <Flag size={14} aria-hidden="true" />
                        {priorities[item.priority]}
                      </span>
                    ) : undefined
                  }
                />
              </div>
            );
          })}
        </div>
        {rows.length === 0 &&
          (loading ? (
            <p className="reminder-focus-note" role="status">
              正在读取提醒…
            </p>
          ) : (
            <EmptyState
              className="reminder-empty"
              icon={<Bell size={24} />}
              message={group === "today" ? "今天没有待完成的提醒" : "这里暂时没有提醒"}
            />
          ))}
      </div>
      {(newOpen || active) && (
        <ReminderEditor
          visible={visible}
          key={newOpen ? "new" : active!.key}
          item={newOpen ? undefined : active}
          onClose={close}
          onSaved={async () => {
            await reload();
            setGroup("all");
          }}
        />
      )}
    </section>
  );
}
