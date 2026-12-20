// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ModuleManager } from "../src/runtime/ModuleManager";
import { argusModuleId, moduleApi } from "../src/runtime/module-api";
import type { ComponentProps } from "react";

const catalog: ComponentProps<typeof ModuleManager>["catalog"] = {
  modules: [
    {
      manifest: {
        id: "com.example.test-module",
        name: "合成模块",
        icon: "notebook",
        accent: "pink",
        entry: "index.html",
        version: "1.2.3",
        minHostVersion: "0.1.0",
        permissions: ["storage", "notifications"],
      },
      grants: ["storage"],
      url: "wbpkg://com.example.test-module/index.html",
    },
  ],
  error: null,
  pending: [],
  loading: false,
  officialErrors: {},
  refresh: vi.fn(async () => {}),
};

function Fixture() {
  const [detailId, setDetailId] = useState<string>();
  return (
    <>
      {detailId && (
        <button type="button" onClick={() => setDetailId(undefined)}>
          返回模块管理
        </button>
      )}
      <ModuleManager
        catalog={catalog}
        generalHidden={false}
        navigation={{
          detailId,
          onOpenDetail: ({ id }) => setDetailId(id),
          onCloseDetail: () => setDetailId(undefined),
        }}
        onGeneralVisibility={async () => {}}
      />
    </>
  );
}

it("模块行展示图标、版本和状态，进入详情后按权限状态显示撤销操作", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Fixture />));
    const row = [...container.querySelectorAll<HTMLButtonElement>("button[aria-labelledby]")].find(
      (button) =>
        document.getElementById(button.getAttribute("aria-labelledby")!)?.textContent ===
        "合成模块",
    )!;
    const revoke = () =>
      container.querySelector<HTMLButtonElement>(
        'button[aria-label="撤销：读取和写入模块自己的存储"]',
      );
    expect(row.textContent).toContain("合成模块");
    expect(
      row.querySelector('[data-icon="notebook"][data-accent="pink"][aria-hidden="true"]'),
    ).not.toBeNull();
    expect(row.textContent).toContain("1.2.3");
    expect(row.textContent).toContain("已安装");
    expect(revoke()).toBeNull();

    await act(async () => row.click());
    const permissions = [...container.querySelectorAll("section[aria-labelledby]")].find(
      (section) =>
        document.getElementById(section.getAttribute("aria-labelledby")!)?.textContent === "权限",
    );
    expect(permissions?.textContent).toContain("显示软件内通知");
    expect(permissions?.textContent).toContain("已撤销");
    expect(revoke()).not.toBeNull();
    await act(async () => revoke()!.click());
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("读取和写入模块自己的存储");
    expect(dialog?.textContent).toContain("撤销权限");
    const cancel = [...dialog!.querySelectorAll("button")].find(
      (button) => button.textContent === "取消",
    );
    await act(async () => cancel!.click());
    const back = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "返回模块管理",
    );
    await act(async () => back!.click());
    expect(revoke()).toBeNull();
    expect(container.textContent).toContain("合成模块");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});

it("未安装的系统监控显示官方模块图标并在安装前预览权限", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const preview = vi.spyOn(moduleApi, "preview").mockResolvedValue({
    ticket: "synthetic-ticket",
    manifest: {
      id: argusModuleId,
      name: "系统监控",
      entry: "ui/index.html",
      version: "0.1.0",
      minHostVersion: "0.1.0",
      permissions: ["storage", "engine"],
      engine: { path: "engine/argus-engine.exe", sha256: "0".repeat(64), concurrency: 1 },
    },
  });
  const discard = vi.spyOn(moduleApi, "discard").mockResolvedValue(undefined);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Fixture />));
    expect(container.querySelector('[data-icon="bar-chart"][data-accent="teal"]')).not.toBeNull();
    const install = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "安装官方系统监控模块",
    )!;
    await act(async () => install.click());
    expect(preview).toHaveBeenCalledExactlyOnceWith(argusModuleId);
    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog?.textContent).toContain("系统监控");
    expect(dialog?.textContent).toContain("启动和管理本地引擎");
    expect(dialog?.textContent).toContain("读取和写入模块自己的存储");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    preview.mockRestore();
    discard.mockRestore();
    vi.unstubAllGlobals();
  }
});
