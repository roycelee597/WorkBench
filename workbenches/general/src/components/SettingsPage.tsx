import { Monitor, Sun, Moon, Check } from "lucide-react";
import { Button, Input, Section, Select, Switch, cn } from "@workbench/ui";
import { workspace } from "../workspace-store";
import type { Theme } from "../api";
import { generalApi } from "../api";
import { reminderChoices } from "../calendar-model";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  DEFAULT_SHORTCUT,
  type ShortcutStatus,
} from "../../../../apps/desktop/src/core/shortcut-controller";

const choices = [
  { value: "system", label: "跟随系统", Icon: Monitor },
  { value: "light", label: "浅色", Icon: Sun },
  { value: "dark", label: "深色", Icon: Moon },
] as const;

const areas = [
  { id: "appearance", label: "外观" },
  { id: "reminders", label: "日程与提醒" },
  { id: "startup", label: "启动与快捷键" },
  { id: "ai", label: "AI 助手" },
  { id: "modules", label: "模块管理" },
] as const;
type Area = (typeof areas)[number]["id"];

export type SettingsSections = {
  ai?: ReactNode;
  modules?: ReactNode;
};

function ThemePreview({ theme }: { theme: Theme }) {
  function panel(palette: "light" | "dark") {
    return (
      <span className={`settings-theme-window palette-${palette}`}>
        <span className="settings-theme-sidebar" />
        <span className="settings-theme-content">
          <i />
          <i />
          <i />
        </span>
      </span>
    );
  }
  return (
    <span className={`settings-theme-preview settings-theme-${theme}`} aria-hidden="true">
      {theme === "system" ? (
        <>
          {panel("dark")}
          {panel("light")}
        </>
      ) : (
        panel(theme)
      )}
    </span>
  );
}

export function SettingsPage({ sections }: { sections?: SettingsSections | undefined } = {}) {
  const state = workspace.useWorkspace();
  const layout = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLSpanElement>(null);
  const [activeArea, setActiveArea] = useState<Area>("appearance");
  const hasAi = Boolean(sections?.ai);
  const hasModules = Boolean(sections?.modules);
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

  useEffect(() => {
    const container = layout.current;
    const scrollRoot = container?.closest(".workspace-panel");
    const finish = end.current;
    if (!container || !scrollRoot || !finish || typeof IntersectionObserver === "undefined") return;
    const groups = [...container.querySelectorAll<HTMLElement>("[data-settings-area]")];
    const visible = new Set<Element>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target);
          else visible.delete(entry.target);
        }
        // 滚动到最后一组时，较短的组有可能无法贴到视口顶部。
        const current =
          visible.has(finish) && scrollRoot.scrollHeight > scrollRoot.clientHeight
            ? groups.at(-1)
            : groups.find((group) => visible.has(group));
        if (current) setActiveArea(current.dataset.settingsArea as Area);
      },
      { root: scrollRoot, rootMargin: "-24px 0px 0px 0px" },
    );
    groups.forEach((group) => observer.observe(group));
    observer.observe(finish);
    return () => observer.disconnect();
  }, [hasAi, hasModules]);

  function choose(theme: Theme) {
    void state.setTheme(theme);
  }
  return (
    <div ref={layout} className="settings-layout">
      <nav className="settings-navigation" aria-label="设置分组">
        {areas
          .filter(({ id }) => (id === "ai" ? hasAi : id === "modules" ? hasModules : true))
          .map(({ id, label }) => (
            <a
              key={id}
              href={`#settings-${id}`}
              aria-current={activeArea === id ? "location" : undefined}
              onClick={(event) => {
                event.preventDefault();
                setActiveArea(id);
                const reducedMotion = window.matchMedia?.(
                  "(prefers-reduced-motion: reduce)",
                ).matches;
                document.getElementById(`settings-${id}`)?.scrollIntoView({
                  block: "start",
                  behavior: reducedMotion ? "auto" : "smooth",
                });
              }}
            >
              {label}
            </a>
          ))}
      </nav>
      <div className="settings-groups">
        <Section
          id="settings-appearance"
          data-settings-area="appearance"
          title="外观"
          description="选择主题，或让 WorkBench 与系统保持一致。"
        >
          <div className="settings-theme-choices" role="radiogroup" aria-label="外观主题">
            {choices.map(({ value, label, Icon }) => (
              <button
                type="button"
                role="radio"
                aria-checked={state.theme === value}
                tabIndex={state.theme === value ? 0 : -1}
                key={value}
                disabled={state.busy}
                onClick={() => choose(value)}
                onKeyDown={(event) => {
                  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
                    event.preventDefault();
                    const index = choices.findIndex((choice) => choice.value === value);
                    const next =
                      choices[
                        (index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? 2 : 1)) % 3
                      ]!;
                    choose(next.value);
                    (
                      event.currentTarget.parentElement?.children[
                        (index + (event.key === "ArrowLeft" || event.key === "ArrowUp" ? 2 : 1)) % 3
                      ] as HTMLElement
                    )?.focus();
                  }
                }}
                className={cn("settings-theme-option", state.theme === value && "selected")}
              >
                <ThemePreview theme={value} />
                <span className="settings-theme-label">
                  <Icon size={16} aria-hidden="true" />
                  {label}
                  {state.theme === value && (
                    <Check size={16} className="ml-auto text-primary" aria-hidden="true" />
                  )}
                </span>
              </button>
            ))}
          </div>
        </Section>
        <Section id="settings-reminders" data-settings-area="reminders" title="日程与提醒">
          <div className="settings-control-row">
            <div>
              <label className="font-medium" htmlFor="default-event-reminder">
                日程默认提前提醒
              </label>
              <p
                id="default-event-reminder-description"
                className="mt-1 text-sm text-muted-foreground"
              >
                用于新建日程，已有日程保持原来的提前量。
              </p>
            </div>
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
          </div>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </Section>
        <Section id="settings-startup" data-settings-area="startup" title="启动与快捷键">
          <div className="settings-control-row">
            <div>
              <label className="font-medium" htmlFor="settings-autostart">
                开机自启
              </label>
              <p id="settings-autostart-description" className="mt-1 text-sm text-muted-foreground">
                默认关闭。开启后应用会在登录 Windows 时启动并留在托盘，提醒才可持续运行。
              </p>
            </div>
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
          </div>
          {autoError && (
            <p role="alert" className="text-destructive">
              {autoError}
            </p>
          )}
          <form
            className="grid gap-3 border-t border-border pt-4"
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
              <p
                id="settings-global-shortcut-description"
                className="mt-1 text-sm text-muted-foreground"
              >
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
                disabled={shortcutBusy}
                onChange={(event) => setShortcut(event.target.value)}
                placeholder="Ctrl+Alt+N"
              />
              <Button type="submit" loading={shortcutBusy}>
                保存 / 重试
              </Button>
              <span className="text-sm text-muted-foreground">
                {shortcutState?.active ? `当前生效：${shortcutState.active}` : "尚未注册成功"}
              </span>
            </div>
            {(shortcutError || shortcutState?.error) && (
              <p className="text-destructive" role="alert">
                {shortcutError ?? shortcutState?.error}
              </p>
            )}
          </form>
        </Section>
        {hasAi && (
          <div id="settings-ai" data-settings-area="ai">
            {sections?.ai}
          </div>
        )}
        {hasModules && (
          <div id="settings-modules" data-settings-area="modules">
            {sections?.modules}
          </div>
        )}
        <span className="settings-end" ref={end} aria-hidden="true" />
      </div>
    </div>
  );
}
