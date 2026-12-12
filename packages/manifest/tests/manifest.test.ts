import { describe, expect, it, vi } from "vitest";
import { CORE_MODULE_ID, validateManifest } from "../src/index";

const basic = {
  id: "com.royce.pomodoro",
  name: "番茄钟",
  version: "1.0.0",
  minHostVersion: "0.1.0",
  entry: "ui/index.html",
  permissions: ["storage", "notifications"],
};
const engine = {
  path: "engine/worker.exe",
  sha256: "a1".repeat(32),
  concurrency: 2,
};

describe("模块 manifest", () => {
  it("接受静态模块和带引擎的严格语义版本", () => {
    expect(validateManifest(basic)).toEqual(basic);
    const trusted = {
      ...basic,
      version: "1.2.3-beta.2+windows.01",
      permissions: ["engine", "dialog.open", "engine.exec_paths"],
      engine,
      uninstall: {
        credentials: [{ service: "fake", account: "synthetic" }],
        tables: ["module_metrics"],
        settingsPrefixes: ["feature."],
      },
    };
    expect(validateManifest(trusted)).toEqual(trusted);
  });

  it.each([
    { icon: "crosshair", accent: "orange" },
    { icon: "future-icon", accent: "future-color" },
    { icon: "a", accent: "x".repeat(32) },
    { icon: "line-chart" },
    { accent: "blue" },
  ])("原样保留合法外观名称 %j", (appearance) => {
    expect(validateManifest({ ...basic, ...appearance })).toEqual({ ...basic, ...appearance });
  });

  it.each([
    "icon.png",
    "images/x.svg",
    "Blue",
    "blue_green",
    "x".repeat(33),
    "x".repeat(100),
    ["x".repeat(100), "y".repeat(100), "z".repeat(38)].join("/"),
  ])("丢弃可移植的旧图标路径 %j 并记录一条提示", (icon) => {
    const { console } = globalThis as typeof globalThis & {
      console: { warn(message: string): void };
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const input = { ...basic, icon, accent: "blue" };
    try {
      expect(validateManifest(input)).toStrictEqual({ ...basic, accent: "blue" });
      expect(input.icon).toBe(icon);
      expect(warn).toHaveBeenCalledExactlyOnceWith("已忽略旧式模块图标路径，将使用默认图标。");
    } finally {
      warn.mockRestore();
    }
  });

  it.each(["Blue", "blue_green", "x".repeat(33), "images/x.svg"])(
    "accent 只接受名称 %j",
    (accent) => {
      expect(() => validateManifest({ ...basic, accent })).toThrow();
    },
  );

  describe.each(["icon", "accent"] as const)("%s", (field) => {
    it.each([
      "",
      "x".repeat(101),
      ["x".repeat(100), "y".repeat(100), "z".repeat(39)].join("/"),
      "blue\n",
      "https://example.invalid/icon.svg",
      "/icon.png",
      "C:/icon.png",
      "../icon.png",
      "images/../icon.png",
      "images\\icon.png",
      "images/NUL.png",
      "#2563eb",
      "<svg/>",
      1,
      null,
    ])("拒绝非法外观值 %j", (value) => {
      expect(() => validateManifest({ ...basic, [field]: value })).toThrow();
    });
  });

  it.each([
    { id: "com.example" },
    { id: "com.-example.plugin" },
    { id: "com.example.plugin-" },
    { id: "com.Example.plugin" },
    { id: "con.example.plugin" },
    { id: CORE_MODULE_ID },
    { version: "01.0.0" },
    { version: "1.0" },
    { version: "1.0.0-beta.01" },
    { version: "18446744073709551616.0.0" },
    { version: "1000000000.0.0" },
    { minHostVersion: ">=0.1.0" },
    { permissions: ["storage", "storage"] },
    { permissions: ["net"] },
    { permissions: ["engine"] },
    { permissions: ["engine.exec_paths"], engine },
    { engine: { ...engine, sha256: "z".repeat(64) } },
    { engine: { ...engine, concurrency: 0 } },
    { engine: { ...engine, concurrency: 9 } },
    { engine: { ...engine, path: "engine/start.bat" } },
    { engine: { ...engine, path: "C:/worker.exe" } },
    { engine: { ...engine, startup: true } },
    { uninstall: { credentials: [{ service: "../test", account: "synthetic" }] } },
    { uninstall: { settingsPrefixes: ["*"] } },
    { uninstall: { tables: ["sqlite_master"] } },
    { uninstall: { tables: ["tasks", "TASKS"] } },
    { uninstall: { tables: ["tasks;select"] } },
    { home: "unexpected" },
    { homepage: "file:///a" },
    { description: " " },
  ])("拒绝无效声明 %j", (override) => {
    expect(() => validateManifest({ ...basic, ...override })).toThrow();
  });

  it.each([
    "../index.html",
    "ui/../index.html",
    "ui/./index.html",
    "ui//index.html",
    "ui\\index.html",
    "ui/%2e%2e/index.html",
    "/index.html",
    "C:/index.html",
    "ui/aux.html",
    "ui/COM9/index.html",
    "ui./index.html",
    "ui/index.html?other",
    "index.js",
  ])("拒绝不安全或无效的入口 %s", (entry) => {
    expect(() => validateManifest({ ...basic, entry })).toThrow();
  });
});
