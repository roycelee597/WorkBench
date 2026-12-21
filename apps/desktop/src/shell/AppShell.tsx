import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { isTauri, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { enable, disable, isEnabled } from "@tauri-apps/plugin-autostart";
import { initializeReminderRuntime } from "../core/scheduler/runtime";
import {
  createInAppNotificationPort,
  type NotificationAction,
} from "../core/scheduler/notification-port";
import { useReminderNotices } from "./reminder-notices";
import { ReminderNotices } from "./ReminderNotices";
import { dispatchNotification } from "./notification-action";
import { initializeQuickHost } from "./quick-bridge";
import {
  aiShortcutController,
  configureAiShortcutOpening,
  getAiShortcutStatus,
  shortcutController,
  subscribeAiShortcutStatus,
} from "./shortcut-runtime";
import type { ReminderScheduler } from "../core/scheduler/scheduler";
import {
  GeneralWorkbench,
  workspace,
  generalApi,
  configureHostServices,
  onAutostartOffer,
  generalAiActions,
  openAiTarget,
  type SettingsSections,
} from "@workbench/general";
import { aiRegistry } from "../core/ai/registry";
import { Button, Dialog, PageHeader, Spinner } from "@workbench/ui";
import { FINANCE_WORKBENCH } from "../core/finance/finance-target";
import { financeHost } from "../core/finance/finance-host";
import { AiSettings, configureAiHostServices } from "@workbench/ai";
import { ModuleLoader } from "../runtime/ModuleLoader";
import { ModuleManager } from "../runtime/ModuleManager";
import { moduleApi } from "../runtime/module-api";
import { useModules } from "../runtime/use-modules";
import { FinanceStartupPrompt } from "./FinanceStartupPrompt";
import { Sidebar, type SidebarItem } from "./Sidebar";
import { useSidebarPreference } from "./sidebar-preference";
import { WindowTitleBar } from "./WindowTitleBar";
import type { ArgusOverlayStatus } from "./argus-overlay-api";

const AiWorkbench = lazy(() =>
  import("@workbench/ai/page").then((module) => ({ default: module.AiWorkbench })),
);
const ArgusOverlayPanel = import.meta.env.DEV
  ? lazy(() =>
      import("./ArgusOverlayPanel").then((module) => ({ default: module.ArgusOverlayPanel })),
    )
  : null;
if (!aiRegistry.get("reminders_create")) aiRegistry.register(generalAiActions);
const builtinWorkbenches = [
  {
    id: "general",
    name: "综合工作台",
    icon: "layout-dashboard",
    accent: "blue",
    component: GeneralWorkbench,
  },
  { id: "ai", name: "AI 助手", icon: "sparkles", accent: "violet", component: AiWorkbench },
] as const;
type BuiltinWorkbench = (typeof builtinWorkbenches)[number]["id"];
type WorkbenchSelection = BuiltinWorkbench | `module:${string}` | "argus-overlay-spike";

async function waitForWorkspace() {
  if (!workspace.useWorkspace.getState().busy) return;
  await new Promise<void>((resolve) => {
    const off = workspace.useWorkspace.subscribe((state) => {
      if (!state.busy) {
        off();
        resolve();
      }
    });
  });
}

function ensureWorkspaceNavigation() {
  const error = workspace.useWorkspace.getState().error;
  if (error) throw new Error(error);
}

async function handleNotification(action: NotificationAction, showGeneral: () => void) {
  await waitForWorkspace();
  async function openGeneral(open: () => Promise<unknown>) {
    await open();
    ensureWorkspaceNavigation();
    showGeneral();
  }
  return dispatchNotification(action, {
    resolve: generalApi.reminderTarget,
    complete: generalApi.completeReminder,
    snooze: generalApi.snoozeReminder,
    openMissed: (count) => openGeneral(() => workspace.useWorkspace.getState().openMissed(count)),
    openReminder: (target) =>
      openGeneral(() => workspace.useWorkspace.getState().openReminder(target)),
  });
}

function reportSidebarError() {
  workspace.useWorkspace.setState({ desktopError: "未能读取或保存侧栏偏好，请稍后重试。" });
}

export function AppShell() {
  const state = workspace.useWorkspace();
  const sidebar = useSidebarPreference(reportSidebarError);
  const [activeWorkbench, setActiveWorkbench] = useState<WorkbenchSelection>("general");
  const [settingsRequest, setSettingsRequest] = useState<SettingsSections["request"]>();
  const [aiSettingsSummary, setAiSettingsSummary] = useState<string>();
  const [generalHidden, setGeneralHidden] = useState(false);
  const [moduleBadges, setModuleBadges] = useState<Record<string, number>>({});
  const catalog = useModules();
  const financeRecord = catalog.modules.find(({ manifest }) => manifest.id === FINANCE_WORKBENCH);
  const financeEnabled = Boolean(financeRecord?.grants.includes("finance"));
  const financeEngineEnabled = Boolean(financeRecord?.grants.includes("engine"));
  const activeModule = catalog.modules.find(
    ({ manifest }) => activeWorkbench === `module:${manifest.id}`,
  );
  const setModuleBadge = useCallback((id: string, count: number) => {
    setModuleBadges((current) => {
      if (count > 0) return { ...current, [id]: count };
      if (!Object.hasOwn(current, id)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }, []);
  const [financeNavigation, setFinanceNavigation] = useState(0);
  const [financeSettings, setFinanceSettings] = useState(false);
  const [aiFocusVersion, setAiFocusVersion] = useState(0);
  const aiShortcut = useSyncExternalStore(subscribeAiShortcutStatus, getAiShortcutStatus);
  const [enabling, setEnabling] = useState(false);
  const [offerError, setOfferError] = useState<string | null>(null);
  const [overlayStatus, setOverlayStatus] = useState<ArgusOverlayStatus>();
  const [overlayControls, setOverlayControls] = useState<HTMLDivElement | null>(null);
  const overlayActive = import.meta.env.DEV && activeWorkbench === "argus-overlay-spike";
  useEffect(() => {
    if (!import.meta.env.DEV || !isTauri()) return;
    let live = true;
    void import("./argus-overlay-api")
      .then(({ argusOverlayApi }) => argusOverlayApi.status())
      .then((status) => {
        if (live && status?.state) setOverlayStatus(status);
      })
      .catch(() => undefined); // 只有隔离验收实例有权调用试验命令。
    return () => {
      live = false;
    };
  }, []);
  useEffect(() => {
    if (financeEnabled) return financeHost.startRuntime(financeEngineEnabled);
  }, [financeEnabled, financeEngineEnabled]);
  useEffect(() => {
    if (!isTauri()) return;
    let current = true;
    void moduleApi
      .isGeneralHidden()
      .then(async (hidden) => {
        if (!current) return;
        setGeneralHidden(hidden);
        if (hidden && workspace.useWorkspace.getState().page === "today")
          await workspace.useWorkspace.getState().navigate("settings");
      })
      .catch((error: unknown) => console.error("读取综合工作台可见性失败", error));
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => {
    if (!isTauri()) return;
    configureHostServices({
      getAutostart: isEnabled,
      getShortcut: async () => {
        await shortcutController.start();
        return shortcutController.getStatus();
      },
      setShortcut: (value) => shortcutController.configure(value),
      setAutostart: async (enabled) => {
        if (enabled) await enable();
        else await disable();
      },
    });
    configureAiHostServices({
      getShortcut: async () => {
        await aiShortcutController.start();
        return aiShortcutController.getStatus();
      },
      setShortcut: (value) => aiShortcutController.configure(value),
      openTarget: (target) =>
        queue(async () => {
          await workspace.flush();
          await openAiTarget(target);
          setActiveWorkbench("general");
        }),
      openCreateForm: (actionName, draft) =>
        queue(async () => {
          if (workspace.useWorkspace.getState().createDraft)
            throw new Error("请先保存或关闭已打开的新建表单");
          await workspace.flush();
          await workspace.useWorkspace.getState().openCreateDraft(actionName, draft);
          ensureWorkspaceNavigation();
          setActiveWorkbench("general");
        }),
    });
    void initializeQuickHost().catch(() =>
      workspace.useWorkspace.setState({ shortcutError: "快速新建服务未能启动，请重启应用。" }),
    );
    const offOffer = onAutostartOffer(() =>
      workspace.useWorkspace.setState({ autostartOffer: true }),
    );
    let disposed = false;
    let offRequests: (() => void) | undefined;
    let scheduler: ReminderScheduler | undefined;
    let sequence = Promise.resolve();
    function queue(action: () => Promise<void>) {
      const pending = sequence.then(async () => {
        await waitForWorkspace();
        await action();
      });
      sequence = pending.catch(async (error: unknown) => {
        console.error("桌面操作失败", error);
        workspace.useWorkspace.setState({
          desktopError: error instanceof Error ? error.message : "操作未完成，请在提醒页重试。",
        });
        await invoke("show_main").catch(() => undefined);
      });
      return pending;
    }
    const offAiOpening = configureAiShortcutOpening(async () => {
      await invoke("show_main");
      await queue(async () => {
        await workspace.flush();
        setActiveWorkbench("ai");
        setAiFocusVersion((value) => value + 1);
      });
    });
    void shortcutController.start();
    void aiShortcutController.start();
    async function drain() {
      const requests = await invoke<string[]>("take_shell_requests");
      for (const request of requests)
        await queue(async () => {
          if (request === "new-reminder") {
            await workspace.useWorkspace.getState().newReminder();
            ensureWorkspaceNavigation();
            setActiveWorkbench("general");
          } else if (request === "hide") {
            await workspace.flush();
            await invoke("hide_main");
          } else if (request === "exit") {
            await workspace.flush();
            scheduler?.stop();
            await invoke("exit_app");
          }
        }).catch(() => undefined);
    }
    void listen("shell-requests", () => {
      void drain().catch((error: unknown) => {
        console.error("读取托盘请求失败", error);
      });
    })
      .then((off) => {
        if (disposed) off();
        else offRequests = off;
        return drain();
      })
      .catch((error: unknown) => {
        console.error("桌面生命周期初始化失败", error);
        workspace.useWorkspace.setState({ desktopError: "桌面控制暂不可用，请重启应用。" });
      });
    void initializeReminderRuntime(
      createInAppNotificationPort({
        showMain: () => invoke("show_main"),
        push: (message) => useReminderNotices.getState().push(message),
      }),
      () =>
        workspace.useWorkspace.setState({
          desktopError: "提醒显示暂不可用，应用会在稍后重试。",
        }),
      () => workspace.useWorkspace.setState({ desktopError: null }),
    )
      .then((value) => {
        scheduler = value;
      })
      .catch((error: unknown) => {
        console.error("提醒服务初始化失败", error);
        workspace.useWorkspace.setState({ desktopError: "提醒服务暂不可用，请重启应用。" });
      });
    return () => {
      disposed = true;
      offRequests?.();
      offOffer();
      offAiOpening();
    };
  }, []);
  async function openGeneral(
    page: "today" | "settings" | "trash",
    section: "home" | "shortcut" | "ai" = "home",
  ) {
    await waitForWorkspace();
    await workspace.useWorkspace.getState().navigate(page);
    ensureWorkspaceNavigation();
    if (page === "settings") {
      setSettingsRequest((current) => ({
        page: section,
        revision: (current?.revision ?? 0) + 1,
      }));
    }
    setActiveWorkbench("general");
  }
  function reportNavigation(error: unknown) {
    workspace.useWorkspace.setState({
      desktopError: error instanceof Error ? error.message : "未能打开工作台，请重试。",
    });
  }
  function navigateGeneral(page: "today" | "settings" | "trash") {
    void openGeneral(page).catch(reportNavigation);
  }
  function openAiSettings() {
    void openGeneral("settings", "ai").catch(reportNavigation);
  }
  async function openModule(id: string, settings = false) {
    await workspace.flush();
    if (id === FINANCE_WORKBENCH) {
      setFinanceSettings(settings);
      setFinanceNavigation((value) => value + 1);
    }
    setActiveWorkbench(`module:${id}`);
  }
  async function openWorkbench(id: BuiltinWorkbench) {
    if (id === "general") return openGeneral("today");
    await workspace.flush();
    setActiveWorkbench(id);
    if (id === "ai") setAiFocusVersion((value) => value + 1);
  }
  function manualCreate() {
    void waitForWorkspace()
      .then(() => workspace.useWorkspace.getState().newReminder())
      .then(() => {
        ensureWorkspaceNavigation();
        setActiveWorkbench("general");
      })
      .catch(reportNavigation);
  }
  const disabled = !state.ready || state.busy;
  const generalUtility = state.page === "settings" || state.page === "trash";
  const workspaces: SidebarItem[] = [
    ...builtinWorkbenches
      .filter(({ id }) => id !== "general" || !generalHidden)
      .map(({ id, name, icon, accent }) => ({
        id,
        label: name,
        icon,
        accent,
        selected: activeWorkbench === id && (id !== "general" || !generalUtility),
        disabled,
        onClick: () => void openWorkbench(id).catch(reportNavigation),
      })),
    ...catalog.modules.map(({ manifest }) => ({
      id: manifest.id,
      label: manifest.name,
      icon: manifest.icon,
      accent: manifest.accent,
      selected: activeWorkbench === `module:${manifest.id}`,
      disabled,
      count: moduleBadges[manifest.id] ?? 0,
      onClick: () => void openModule(manifest.id).catch(reportNavigation),
    })),
  ];
  if (import.meta.env.DEV && overlayStatus) {
    workspaces.push({
      id: "argus-overlay-spike",
      label: "Argus 覆盖试验",
      icon: "bar-chart",
      accent: "teal",
      selected: overlayActive,
      disabled,
      onClick: () =>
        void workspace
          .flush()
          .then(() => setActiveWorkbench("argus-overlay-spike"))
          .catch(reportNavigation),
    });
  }
  const utilities: SidebarItem[] = [
    {
      id: "settings",
      label: "设置",
      icon: "settings",
      accent: "slate",
      selected: activeWorkbench === "general" && state.page === "settings",
      disabled,
      onClick: () => navigateGeneral("settings"),
    },
    {
      id: "trash",
      label: "回收站",
      icon: "trash-2",
      accent: "slate",
      selected: activeWorkbench === "general" && state.page === "trash",
      disabled,
      count: state.deleted.length + state.deletedEvents.length + state.deletedReminders.length,
      onClick: () => navigateGeneral("trash"),
    },
  ];
  return (
    <div className="app-shell with-titlebar" data-sidebar-ready={sidebar.ready}>
      <WindowTitleBar
        collapsed={sidebar.collapsed}
        toggleDisabled={sidebar.toggleDisabled}
        onToggle={sidebar.toggle}
        {...(import.meta.env.DEV &&
          overlayActive && {
            actions: <div className="flex shrink-0 items-center gap-2" ref={setOverlayControls} />,
          })}
      />
      <Sidebar
        collapsed={sidebar.collapsed}
        ready={sidebar.ready}
        motion={sidebar.motion}
        workspaces={workspaces}
        utilities={utilities}
      />
      <main className={import.meta.env.DEV && overlayActive ? "app-main relative" : "app-main"}>
        {state.shortcutError && (
          <div className="desktop-error" role="alert">
            {state.shortcutError}
            <Button
              size="sm"
              variant="outline"
              onClick={() => void openGeneral("settings", "shortcut").catch(reportNavigation)}
            >
              快捷键设置
            </Button>
          </div>
        )}
        {aiShortcut.error && (
          <div className="desktop-error" role="alert">
            {aiShortcut.error}
            <Button size="sm" variant="outline" onClick={openAiSettings}>
              AI 快捷键设置
            </Button>
          </div>
        )}
        {state.desktopError && (
          <div className="desktop-error" role="alert">
            {state.desktopError}
          </div>
        )}
        <div className={activeWorkbench === "general" ? "contents" : "hidden"}>
          <GeneralWorkbench
            active={activeWorkbench === "general"}
            settingsSections={{
              ai: <AiSettings embedded onSummaryChange={setAiSettingsSummary} />,
              aiSummary: aiSettingsSummary,
              request: settingsRequest,
              ...(isTauri() && {
                modules: {
                  installedCount: catalog.modules.length,
                  render: (navigation) => (
                    <ModuleManager
                      catalog={catalog}
                      generalHidden={generalHidden}
                      navigation={navigation}
                      onFinanceSettings={() =>
                        void openModule(FINANCE_WORKBENCH, true).catch(reportNavigation)
                      }
                      onGeneralVisibility={async (hidden) => {
                        await moduleApi.setGeneralHidden(hidden);
                        setGeneralHidden(hidden);
                      }}
                    />
                  ),
                },
              }),
            }}
          />
        </div>
        {activeWorkbench === "ai" && (
          <Suspense
            fallback={
              <>
                <PageHeader title="AI 助手" />
                <div className="flex items-center gap-2 p-6 text-muted-foreground" role="status">
                  <Spinner />
                  正在打开 AI 助手…
                </div>
              </>
            }
          >
            <AiWorkbench
              openSettings={openAiSettings}
              manualCreate={manualCreate}
              focusVersion={aiFocusVersion}
              financeAvailable={financeEnabled}
            />
          </Suspense>
        )}
        {activeModule && (
          <ModuleLoader
            key={`${activeModule.url}:${activeModule === financeRecord ? financeNavigation : 0}`}
            record={activeModule}
            onBadge={setModuleBadge}
            financeSettings={activeModule === financeRecord && financeSettings}
          />
        )}
        {import.meta.env.DEV && ArgusOverlayPanel && overlayStatus && (
          <Suspense fallback={null}>
            <ArgusOverlayPanel
              active={overlayActive}
              initialStatus={overlayStatus}
              controls={overlayControls}
            />
          </Suspense>
        )}
      </main>
      <ReminderNotices
        onAction={(action) => handleNotification(action, () => setActiveWorkbench("general"))}
      />
      {financeEnabled && financeEngineEnabled && activeModule !== financeRecord && (
        <FinanceStartupPrompt />
      )}
      <Dialog
        open={state.autostartOffer}
        onOpenChange={(open) => {
          if (!open && !enabling) workspace.useWorkspace.setState({ autostartOffer: false });
        }}
        title="开启开机自启？"
        description="开启开机自启，重启电脑后提醒才能准时？"
        footer={
          <>
            <Button
              variant="outline"
              autoFocus
              disabled={enabling}
              onClick={() => workspace.useWorkspace.setState({ autostartOffer: false })}
            >
              暂不
            </Button>
            <Button
              disabled={enabling}
              onClick={async () => {
                setEnabling(true);
                setOfferError(null);
                try {
                  await generalApi.setAutostart(true);
                  workspace.useWorkspace.setState({ autostartOffer: false });
                } catch {
                  setOfferError("未能开启，请稍后在设置页重试。");
                } finally {
                  setEnabling(false);
                }
              }}
            >
              {enabling ? "正在开启…" : "开启"}
            </Button>
          </>
        }
      >
        {offerError && (
          <p role="alert" className="event-form-error">
            {offerError}
          </p>
        )}
      </Dialog>
    </div>
  );
}
