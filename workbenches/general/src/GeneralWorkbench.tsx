import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Sun, FileText, CalendarDays, Bell, CircleAlert } from "lucide-react";
import {
  Button,
  PageHeader,
  SegmentedControl,
  SegmentedList,
  SegmentedPanel,
  SegmentedTrigger,
} from "@workbench/ui";
import { workspace } from "./workspace-store";
import { TodayPage } from "./components/TodayPage";
import { MemosPage } from "./components/MemosPage";
import { SettingsPage, type SettingsSections } from "./components/SettingsPage";
import { TrashPage } from "./components/TrashPage";
import { CreateDraftDialog } from "./components/CreateDraftDialog";
import { openAiTarget } from "./ai-navigation";
const CalendarPage = lazy(() =>
  import("./components/CalendarPage").then((module) => ({ default: module.CalendarPage })),
);
const RemindersPage = lazy(() =>
  import("./components/RemindersPage").then((module) => ({ default: module.RemindersPage })),
);

const tabs = [
  { page: "today", label: "今天", Icon: Sun },
  { page: "memos", label: "备忘录", Icon: FileText },
  { page: "calendar", label: "日程", Icon: CalendarDays },
  { page: "reminders", label: "提醒事项", Icon: Bell },
] as const;
export function GeneralWorkbench({
  settingsSections,
  active = true,
}: { settingsSections?: SettingsSections; active?: boolean } = {}) {
  const state = workspace.useWorkspace();
  const initialize = state.initialize;
  const [dateTarget, setDateTarget] = useState<HTMLSpanElement | null>(null);
  const [summaryTarget, setSummaryTarget] = useState<HTMLSpanElement | null>(null);
  const [toolbarTarget, setToolbarTarget] = useState<HTMLDivElement | null>(null);
  const [calendarCreateRequested, setCalendarCreateRequested] = useState(false);
  const handleCalendarCreate = useCallback(() => setCalendarCreateRequested(false), []);
  if (state.page !== "calendar" && calendarCreateRequested) setCalendarCreateRequested(false);
  useEffect(() => {
    void initialize();
  }, [initialize]);
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      const dark = state.theme === "dark" || (state.theme === "system" && media.matches);
      document.documentElement.classList.toggle("dark", dark);
      document.documentElement.style.colorScheme = dark ? "dark" : "light";
    };
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [state.theme]);
  if (!state.ready)
    return (
      <div className="initial-screen">
        <div className="empty-icon">
          <FileText size={28} />
        </div>
        <h1>{state.loading ? "正在打开工作空间…" : "暂时无法打开工作空间"}</h1>
        {state.error && (
          <>
            <p role="alert">{state.error}</p>
            <Button className="mt-5" onClick={() => void state.initialize()}>
              重新尝试
            </Button>
          </>
        )}
      </div>
    );
  const isToday = state.page === "today";
  const title = tabs.find(({ page }) => page === state.page)?.label;
  const error = state.error && (
    <div className="error-banner" role="alert">
      <CircleAlert size={16} aria-hidden />
      <span>{state.error}</span>
      <Button
        size="sm"
        variant="outline"
        onClick={() =>
          void workspace
            .flush()
            .then(() => workspace.useWorkspace.setState({ error: null }))
            .catch(() => undefined)
        }
      >
        重试保存
      </Button>
    </div>
  );
  return (
    <div className="general-workbench">
      {state.page === "settings" || state.page === "trash" ? (
        <>
          {state.page === "trash" && <PageHeader title="回收站" />}
          {error}
          <div className="workspace-panel">
            {state.page === "settings" ? (
              <SettingsPage sections={settingsSections} />
            ) : (
              <TrashPage />
            )}
          </div>
        </>
      ) : (
        <SegmentedControl
          className="flex min-h-0 min-w-0 flex-1 flex-col"
          value={state.page}
          onValueChange={(value) => {
            const tab = tabs.find(({ page }) => page === value);
            if (tab) void state.navigate(tab.page);
          }}
        >
          <PageHeader
            className="general-page-header"
            title={isToday ? <span ref={setDateTarget} className="tabular-nums" /> : title}
            subtitle={
              isToday ? (
                <span ref={setSummaryTarget} className="general-page-summary tabular-nums" />
              ) : undefined
            }
            actions={
              <SegmentedList aria-label="综合工作台页签">
                {tabs.map(({ page, label, Icon }) => (
                  <SegmentedTrigger
                    key={page}
                    value={page}
                    disabled={state.busy}
                    className="gap-1.5"
                  >
                    <Icon size={15} aria-hidden />
                    {label}
                  </SegmentedTrigger>
                ))}
              </SegmentedList>
            }
          />
          {!isToday && (
            <div
              ref={setToolbarTarget}
              className="general-page-toolbar"
              role="group"
              aria-label={`${title}工具栏`}
            />
          )}
          {error}
          {tabs.map(({ page }) =>
            page === state.page ? null : <SegmentedPanel key={page} value={page} />,
          )}
          <SegmentedPanel value={state.page} className="workspace-panel rounded-none">
            {isToday && state.missedCount > 0 && (
              <div className="missed-reminders-banner">
                <Bell size={18} aria-hidden />
                <span>你有 {state.missedCount} 条错过的提醒。</span>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void state.navigate("reminders")}
                >
                  查看提醒
                </Button>
              </div>
            )}
            {state.page === "memos" ? (
              <MemosPage headerActionsTarget={toolbarTarget} />
            ) : state.page === "calendar" ? (
              <Suspense
                fallback={
                  <p className="p-6" role="status">
                    正在打开日历…
                  </p>
                }
              >
                <CalendarPage
                  key={state.calendarNavigationVersion}
                  focus={state.calendarTarget}
                  visible={active}
                  headerActionsTarget={toolbarTarget}
                  createRequested={calendarCreateRequested}
                  onCreateHandled={handleCalendarCreate}
                />
              </Suspense>
            ) : state.page === "reminders" ? (
              <Suspense
                fallback={
                  <p className="p-6" role="status">
                    正在打开提醒…
                  </p>
                }
              >
                <RemindersPage
                  key={state.reminderNavigationVersion}
                  focus={state.reminderTarget}
                  createRequested={state.reminderCreate}
                  visible={active}
                  headerActionsTarget={toolbarTarget}
                />
              </Suspense>
            ) : (
              <TodayPage
                dateTarget={dateTarget}
                summaryTarget={summaryTarget}
                onNewEvent={() => {
                  void state.navigate("calendar").then(() => {
                    if (workspace.useWorkspace.getState().page === "calendar")
                      setCalendarCreateRequested(true);
                  });
                }}
              />
            )}
          </SegmentedPanel>
        </SegmentedControl>
      )}
      {state.createDraft && (
        <CreateDraftDialog
          initial={state.createDraft}
          open={active}
          onClose={() => workspace.useWorkspace.setState({ createDraft: null })}
          onSaved={(target) => {
            workspace.useWorkspace.setState({ createDraft: null });
            if (target)
              void openAiTarget(target).catch(() =>
                workspace.useWorkspace.setState({
                  desktopError: "内容已保存，暂时无法打开。请到对应页面查看。",
                }),
              );
          }}
        />
      )}
    </div>
  );
}
