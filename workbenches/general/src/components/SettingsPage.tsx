import { ArrowLeft, Monitor, Moon, Sun } from "lucide-react";
import { Button, IconButton, Input, PageHeader, Select, SettingsRow, Switch } from "@workbench/ui";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_SHORTCUT,
  type ShortcutStatus,
} from "../../../../apps/desktop/src/core/shortcut-controller";
import { generalApi } from "../api";
import { reminderChoices } from "../calendar-model";
import { workspace } from "../workspace-store";

const themeChoices = [
  { value: "system", label: "跟随系统", Icon: Monitor },
  { value: "light", label: "浅色", Icon: Sun },
  { value: "dark", label: "深色", Icon: Moon },
] as const;

type SettingsPageName = "home" | "shortcut" | "ai" | "modules";
type SettingsRoute = { page: SettingsPageName } | { page: "module"; id: string; name: string };

export type SettingsModuleNavigation = {
  detailId?: string | undefined;
  onOpenDetail: (module: { id: string; name: string }) => void;
  onCloseDetail: (id: string) => void;
};

export type SettingsSections = {
  ai?: ReactNode;
  aiSummary?: ReactNode;
  modules?: {
    installedCount: number;
    render: (navigation: SettingsModuleNavigation) => ReactNode;
  };
  request?: { page: "home" | "shortcut" | "ai"; revision: number } | undefined;
};

function ModuleSettingsContent({
  render,
  navigation,
}: {
  render: NonNullable<SettingsSections["modules"]>["render"];
  navigation: SettingsModuleNavigation;
}) {
  return <div className="settings-content">{render(navigation)}</div>;
}

function SettingsGroup({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="settings-group" aria-labelledby={id}>
      <h2 id={id} className="settings-group-title">
        {title}
      </h2>
      <div className="settings-group-rows">{children}</div>
    </section>
  );
}

export function SettingsPage({ sections }: { sections?: SettingsSections | undefined } = {}) {
  const state = workspace.useWorkspace();
  const layout = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef({ home: 0, modules: 0 });
  const returnFocus = useRef<HTMLElement | null>(null);
  const revision = sections?.request?.revision;
  const [navigation, setNavigation] = useState<{
    route: SettingsRoute;
    revision: number | undefined;
  }>(() => ({ route: { page: sections?.request?.page ?? "home" }, revision }));
  const route: SettingsRoute =
    navigation.revision === revision
      ? navigation.route
      : { page: sections?.request?.page ?? "home" };
  const page = route.page;
  const detail = route.page === "module" ? route : undefined;

  const [reminder, setReminder] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [autostart, setAutostart] = useState(false);
  const [autoBusy, setAutoBusy] = useState(true);
  const [autoError, setAutoError] = useState<string | null>(null);
  const [shortcut, setShortcut] = useState(DEFAULT_SHORTCUT);
  const [shortcutState, setShortcutState] = useState<ShortcutStatus | null>(null);
  const [shortcutBusy, setShortcutBusy] = useState(true);
  const [shortcutError, setShortcutError] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    void generalApi
      .getGlobalShortcut()
      .then((value) => {
        if (current) {
          setShortcut(value.configured);
          setShortcutState(value);
        }
      })
      .catch((error: unknown) => {
        if (current) setShortcutError(error instanceof Error ? error.message : "读取快捷键失败");
      })
      .finally(() => {
        if (current) setShortcutBusy(false);
      });
    void generalApi
      .getDefaultEventReminder()
      .then((value) => {
        if (current) setReminder(value);
      })
      .catch(() => {
        if (current) setError("未能读取日程默认提醒，请重新打开设置。");
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    void generalApi
      .getAutostart()
      .then((value) => {
        if (current) setAutostart(value);
      })
      .catch(() => {
        if (current) setAutoError("未能读取自启状态，请重新打开设置。");
      })
      .finally(() => {
        if (current) setAutoBusy(false);
      });
    return () => {
      current = false;
    };
  }, []);

  useLayoutEffect(() => {
    const content = layout.current;
    const scrollArea = content?.closest<HTMLElement>(".workspace-panel");
    const retained = page === "home" || page === "modules" ? page : null;
    if (scrollArea) scrollArea.scrollTop = retained ? scrollPositions.current[retained] : 0;

    // 返回时恢复原入口焦点，避免键盘用户从头查找。
    if (page === "home" && returnFocus.current?.isConnected) {
      returnFocus.current.focus({ preventScroll: true });
      returnFocus.current = null;
    } else if (page !== "home") {
      content?.querySelector<HTMLButtonElement>("[data-settings-back]")?.focus({
        preventScroll: true,
      });
    }

    if (!scrollArea || !retained) return;
    const rememberScroll = () => {
      scrollPositions.current[retained] = scrollArea.scrollTop;
    };
    scrollArea.addEventListener("scroll", rememberScroll);
    return () => scrollArea.removeEventListener("scroll", rememberScroll);
  }, [page, detail?.id, revision]);

  function open(next: SettingsRoute) {
    if (page === "home" || page === "modules") {
      const scrollArea = layout.current?.closest<HTMLElement>(".workspace-panel");
      if (scrollArea) scrollPositions.current[page] = scrollArea.scrollTop;
      if (page === "home" && document.activeElement instanceof HTMLElement) {
        const trigger = document.activeElement;
        if (layout.current?.contains(trigger)) returnFocus.current = trigger;
      }
    }
    setNavigation({ route: next, revision });
  }

  function back() {
    open({ page: page === "module" ? "modules" : "home" });
  }

  const labels = { home: "设置", shortcut: "全局快捷键", ai: "AI 助手", modules: "模块管理" };
  const title = route.page === "module" ? route.name : labels[route.page];

  return (
    <div
      className="settings-layout"
      ref={layout}
      onKeyDown={(event) => {
        if (
          event.key !== "Escape" ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          page === "home"
        )
          return;
        const target = event.target;
        if (target instanceof Element && target.closest('[role="dialog"], [role="listbox"]'))
          return;
        if (
          target instanceof HTMLInputElement &&
          (target.dataset.settingsDirty === "true" || (target.type === "password" && target.value))
        )
          return;
        event.preventDefault();
        back();
      }}
    >
      <PageHeader
        className="settings-header"
        title={title}
        titleIcon={
          page !== "home" && (
            <IconButton
              label={page === "module" ? "返回模块管理" : "返回设置"}
              onClick={back}
              data-settings-back
            >
              <ArrowLeft size={18} aria-hidden="true" />
            </IconButton>
          )
        }
        breadcrumb={
          page !== "home" && (
            <nav aria-label="设置路径">
              <ol className="settings-path">
                <li>设置</li>
                {page === "module" && <li>模块管理</li>}
                <li aria-current="page">{title}</li>
              </ol>
            </nav>
          )
        }
      />
      <div className="settings-content" hidden={page !== "home"}>
        <SettingsGroup id="settings-appearance" title="外观">
          <SettingsRow
            title="主题"
            description="选择浅色、深色或跟随系统。"
            trailing={
              <span className="settings-theme-choices" role="radiogroup" aria-label="外观主题">
                {themeChoices.map(({ value, label, Icon }, index) => (
                  <button
                    type="button"
                    role="radio"
                    aria-checked={state.theme === value}
                    tabIndex={state.theme === value ? 0 : -1}
                    key={value}
                    disabled={state.busy}
                    onClick={() => void state.setTheme(value)}
                    onKeyDown={(event) => {
                      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key))
                        return;
                      event.preventDefault();
                      const count = themeChoices.length;
                      const previous = event.key === "ArrowLeft" || event.key === "ArrowUp";
                      const nextIndex = (index + (previous ? count - 1 : 1)) % count;
                      void state.setTheme(themeChoices[nextIndex]!.value);
                      (
                        event.currentTarget.parentElement?.children[nextIndex] as
                          HTMLElement | undefined
                      )?.focus();
                    }}
                    className="settings-theme-option"
                  >
                    <Icon size={16} aria-hidden="true" />
                    {label}
                  </button>
                ))}
              </span>
            }
          />
        </SettingsGroup>
        <SettingsGroup id="settings-reminders" title="日程与提醒">
          <SettingsRow
            title={<label htmlFor="default-event-reminder">日程默认提前提醒</label>}
            description={
              <span id="default-event-reminder-description">
                用于新建日程，已有日程保持原来的提前量。
              </span>
            }
            trailing={
              <Select
                id="default-event-reminder"
                className="w-40 max-w-full"
                aria-label="日程默认提前提醒"
                aria-describedby="default-event-reminder-description"
                disabled={loading || state.busy}
                value={reminder === null ? "none" : String(reminder)}
                options={reminderChoices.map((choice) => ({
                  label: choice.label,
                  value: choice.value === null ? "none" : String(choice.value),
                }))}
                onValueChange={async (selected) => {
                  const value = selected === "none" ? null : Number(selected);
                  setLoading(true);
                  setError(null);
                  try {
                    await generalApi.setDefaultEventReminder(value);
                    setReminder(value);
                  } catch {
                    setError("保存失败，请重试。");
                  } finally {
                    setLoading(false);
                  }
                }}
              />
            }
          />
          {error && (
            <p className="settings-error" role="alert">
              {error}
            </p>
          )}
        </SettingsGroup>
        <SettingsGroup id="settings-startup" title="启动">
          <SettingsRow
            title={<label htmlFor="settings-autostart">开机自启</label>}
            description={
              <span id="settings-autostart-description">
                登录 Windows 时启动并留在托盘，让提醒持续运行。
              </span>
            }
            trailing={
              <Switch
                id="settings-autostart"
                aria-describedby="settings-autostart-description"
                checked={autostart}
                disabled={autoBusy || state.busy}
                onCheckedChange={async (checked) => {
                  setAutoBusy(true);
                  setAutoError(null);
                  try {
                    await generalApi.setAutostart(checked);
                    setAutostart(await generalApi.getAutostart());
                  } catch {
                    setAutoError("未能更改自启设置，请重试。");
                  } finally {
                    setAutoBusy(false);
                  }
                }}
              />
            }
          />
          {autoError && (
            <p className="settings-error" role="alert">
              {autoError}
            </p>
          )}
        </SettingsGroup>
        <SettingsGroup id="settings-advanced" title="更多设置">
          <SettingsRow
            title={labels.shortcut}
            value={shortcutState?.active ?? (shortcutBusy ? "正在读取…" : "尚未注册成功")}
            onClick={() => open({ page: "shortcut" })}
          />
          {sections?.ai && (
            <SettingsRow
              title={labels.ai}
              value={sections.aiSummary ?? "正在读取…"}
              onClick={() => open({ page: "ai" })}
            />
          )}
          {sections?.modules && (
            <SettingsRow
              title={labels.modules}
              value={`已安装 ${sections.modules.installedCount} 个`}
              onClick={() => open({ page: "modules" })}
            />
          )}
        </SettingsGroup>
      </div>
      {page === "shortcut" && (
        <form
          className="settings-content settings-shortcut"
          onSubmit={async (event) => {
            event.preventDefault();
            if (shortcutBusy) return;
            setShortcutBusy(true);
            setShortcutError(null);
            try {
              const value = await generalApi.setGlobalShortcut(shortcut);
              setShortcut(value.configured);
              setShortcutState(value);
            } catch (error) {
              setShortcutError(error instanceof Error ? error.message : "快捷键保存失败，请重试");
            } finally {
              setShortcutBusy(false);
            }
          }}
        >
          <div>
            <label htmlFor="settings-global-shortcut" className="font-medium">
              全局快速新建
            </label>
            <p id="settings-global-shortcut-description" className="mt-1 text-muted-foreground">
              应用隐藏在托盘时也能呼出。支持 Ctrl / Alt / Shift 加字母、数字或 F1–F12。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="settings-global-shortcut"
              className="w-44 max-w-full"
              aria-label="全局快捷键"
              aria-describedby="settings-global-shortcut-description"
              value={shortcut}
              data-settings-dirty={shortcut !== (shortcutState?.configured ?? DEFAULT_SHORTCUT)}
              disabled={shortcutBusy}
              onChange={(event) => setShortcut(event.target.value)}
              placeholder="Ctrl+Alt+N"
            />
            <Button type="submit" loading={shortcutBusy}>
              保存 / 重试
            </Button>
          </div>
          <p className="tabular-nums text-muted-foreground">
            {shortcutState?.active ? `当前生效：${shortcutState.active}` : "尚未注册成功"}
          </p>
          {(shortcutError || shortcutState?.error) && (
            <p className="text-destructive" role="alert">
              {shortcutError ?? shortcutState?.error}
            </p>
          )}
        </form>
      )}
      {sections?.ai && (
        <div className="settings-content" hidden={page !== "ai"}>
          {sections.ai}
        </div>
      )}
      {sections?.modules && (page === "modules" || detail) && (
        <ModuleSettingsContent
          render={sections.modules.render}
          navigation={{
            detailId: detail?.id,
            onOpenDetail: (selected) => open({ page: "module", ...selected }),
            onCloseDetail: (id) =>
              setNavigation((current) =>
                current.revision === revision &&
                current.route.page === "module" &&
                current.route.id === id
                  ? { route: { page: "modules" }, revision }
                  : current,
              ),
          }}
        />
      )}
    </div>
  );
}
