// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SettingsPage,
  type SettingsSections,
} from "../../../workbenches/general/src/components/SettingsPage";

const mock = vi.hoisted(() => ({
  getAutostart: vi.fn<() => Promise<boolean>>(),
  setAutostart: vi.fn<(value: boolean) => Promise<void>>(),
  setDefaultEventReminder: vi.fn<(value: number | null) => Promise<void>>(),
  setTheme: vi.fn(),
}));

vi.mock("../../../workbenches/general/src/api", () => ({
  generalApi: {
    getAutostart: mock.getAutostart,
    setAutostart: mock.setAutostart,
    getDefaultEventReminder: async () => null,
    setDefaultEventReminder: mock.setDefaultEventReminder,
    getGlobalShortcut: async () => ({
      active: "Ctrl+Alt+N",
      configured: "Ctrl+Alt+N",
      error: null,
    }),
  },
}));

vi.mock("../../../workbenches/general/src/workspace-store", async () => {
  const { useState } = await import("react");
  return {
    workspace: {
      useWorkspace: () => {
        const [theme, setTheme] = useState<"system" | "light" | "dark">("system");
        return {
          busy: false,
          theme,
          setTheme: async (value: typeof theme) => {
            mock.setTheme(value);
            setTheme(value);
          },
        };
      },
    },
  };
});

let panel: HTMLElement;
let root: Root;
const originalScrollIntoView = Object.getOwnPropertyDescriptor(
  HTMLElement.prototype,
  "scrollIntoView",
);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
  mock.getAutostart.mockResolvedValue(false);
  mock.setAutostart.mockImplementation(async (value) => {
    mock.getAutostart.mockResolvedValue(value);
  });
  mock.setDefaultEventReminder.mockResolvedValue(undefined);
  panel = document.createElement("main");
  panel.className = "workspace-panel";
  document.body.append(panel);
  root = createRoot(panel);
});

afterEach(async () => {
  await act(async () => root.unmount());
  panel.remove();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  if (originalScrollIntoView)
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", originalScrollIntoView);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
});

const sections: SettingsSections = {
  ai: (
    <label>
      合成密钥
      <input type="password" />
    </label>
  ),
  aiSummary: "已配置（尾号 ab12） · deepseek-flash",
  modules: {
    installedCount: 1,
    render: ({ detailId, onOpenDetail }) =>
      detailId ? (
        <p>权限详情</p>
      ) : (
        <button
          type="button"
          onClick={() => onOpenDetail({ id: "com.example.test", name: "合成模块" })}
        >
          合成模块
        </button>
      ),
  },
};

function button(name: string) {
  return [...panel.querySelectorAll("button")].find((item) => {
    if (item.closest("[hidden]")) return false;
    const labelId = item.getAttribute("aria-labelledby");
    const text =
      item.getAttribute("aria-label") ??
      (labelId ? document.getElementById(labelId)?.textContent : item.textContent);
    return text?.trim() === name;
  });
}

async function click(name: string) {
  const control = button(name);
  expect(control).toBeDefined();
  await act(async () => {
    control!.focus();
    control!.click();
  });
}

async function key(target: Element, value: string) {
  await act(async () =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true })),
  );
}

function title() {
  return panel.querySelector("h1")?.textContent;
}

describe("两层设置", () => {
  it("首页直接保存主题、日程默认提前提醒和开机自启", async () => {
    await act(async () => root.render(<SettingsPage sections={{ ai: sections.ai }} />));
    expect(title()).toBe("设置");
    expect(button("模块管理")).toBeUndefined();

    const systemTheme = button("跟随系统")!;
    expect(systemTheme.getAttribute("aria-checked")).toBe("true");
    await key(systemTheme, "ArrowRight");
    expect(mock.setTheme).toHaveBeenCalledWith("light");
    expect(button("浅色")?.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(button("浅色"));

    const reminder = panel.querySelector<HTMLButtonElement>(
      '[role="combobox"][aria-label="日程默认提前提醒"]',
    )!;
    await key(reminder, "Enter");
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent === "提前 15 分钟",
    );
    expect(option).toBeDefined();
    await act(async () => option!.click());
    expect(mock.setDefaultEventReminder).toHaveBeenCalledWith(15);
    expect(reminder.textContent).toBe("提前 15 分钟");

    const label = [...panel.querySelectorAll("label")].find(
      (item) => item.textContent === "开机自启",
    )!;
    const autostart = document.getElementById(label.htmlFor)!;
    expect(autostart.getAttribute("role")).toBe("switch");
    expect(autostart.getAttribute("aria-checked")).toBe("false");
    await act(async () => autostart.click());
    expect(mock.setAutostart).toHaveBeenCalledWith(true);
    expect(autostart.getAttribute("aria-checked")).toBe("true");
  });

  it("三个入口可进出，模块有第三级，返回设置恢复滚动和焦点", async () => {
    await act(async () => root.render(<SettingsPage sections={sections} />));
    expect(button("全局快捷键")?.textContent).toContain("Ctrl+Alt+N");
    expect(button("AI 助手")?.textContent).toContain("已配置（尾号 ab12） · deepseek-flash");
    expect(button("模块管理")?.textContent).toContain("已安装 1 个");
    panel.scrollTop = 116;
    await click("全局快捷键");
    expect(title()).toBe("全局快捷键");
    expect(panel.scrollTop).toBe(0);
    expect(panel.querySelector("nav[aria-label='设置路径']")?.textContent).toBe("设置全局快捷键");
    await key(button("返回设置")!, "Escape");
    expect(title()).toBe("设置");
    expect(panel.scrollTop).toBe(116);
    expect(document.activeElement).toBe(button("全局快捷键"));

    await click("AI 助手");
    expect(title()).toBe("AI 助手");
    expect(
      panel.querySelector<HTMLInputElement>('input[type="password"]')?.closest("[hidden]"),
    ).toBeNull();
    await click("返回设置");
    expect(title()).toBe("设置");

    await click("模块管理");
    expect(title()).toBe("模块管理");
    panel.scrollTop = 31;
    await click("合成模块");
    expect(title()).toBe("合成模块");
    expect(panel.querySelector("nav[aria-label='设置路径']")?.textContent).toBe(
      "设置模块管理合成模块",
    );
    expect(panel.textContent).toContain("权限详情");
    await key(button("返回模块管理")!, "Escape");
    expect(title()).toBe("模块管理");
    expect(panel.scrollTop).toBe(31);
    await click("返回设置");
    expect(title()).toBe("设置");
    expect(panel.scrollTop).toBe(116);
  });

  it("快捷键草稿和已输入密钥获得焦点时，Esc 不返回首页", async () => {
    await act(async () => root.render(<SettingsPage sections={sections} />));
    await click("全局快捷键");
    const shortcut = panel.querySelector<HTMLInputElement>('input[aria-label="全局快捷键"]')!;
    shortcut.focus();
    await key(shortcut, "Escape");
    expect(title()).toBe("设置");

    await click("全局快捷键");
    const draft = panel.querySelector<HTMLInputElement>('input[aria-label="全局快捷键"]')!;
    await act(async () => {
      draft.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(draft, "Ctrl+Alt+K");
      draft.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(draft.dataset.settingsDirty).toBe("true");
    await key(draft, "Escape");
    expect(title()).toBe("全局快捷键");
    await click("返回设置");
    await click("全局快捷键");
    expect(panel.querySelector<HTMLInputElement>('input[aria-label="全局快捷键"]')?.value).toBe(
      "Ctrl+Alt+K",
    );
    await click("返回设置");

    await click("AI 助手");
    const password = panel.querySelector<HTMLInputElement>('input[type="password"]')!;
    password.focus();
    password.value = "synthetic-key";
    await key(password, "Escape");
    expect(title()).toBe("AI 助手");
  });

  it("处理外部入口发出的新导航请求，返回后不反弹", async () => {
    await act(async () =>
      root.render(
        <SettingsPage sections={{ ...sections, request: { page: "ai", revision: 1 } }} />,
      ),
    );
    expect(title()).toBe("AI 助手");
    await click("返回设置");
    expect(title()).toBe("设置");
    await act(async () =>
      root.render(
        <SettingsPage sections={{ ...sections, request: { page: "shortcut", revision: 2 } }} />,
      ),
    );
    expect(title()).toBe("全局快捷键");
  });
});
