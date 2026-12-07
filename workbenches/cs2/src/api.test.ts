import { WorkbenchError } from "@workbench/sdk";
import { describe, expect, it, vi } from "vitest";
import { cs2Api, defaults, displayError, normalizeCrosshairCode, parseSettings } from "./api";

const storage = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn(), remove: vi.fn() }));

vi.mock(import("@workbench/sdk"), async (importOriginal) => {
  const original = await importOriginal();
  return {
    ...original,
    createWorkbenchSdk: (options) => {
      const sdk = original.createWorkbenchSdk(options);
      return { ...sdk, storage: { ...sdk.storage, ...storage } };
    },
  };
});

describe("CS2 权限错误提示", () => {
  it.each([
    "该模块未获此权限，或权限已撤销",
    "操作期间权限已撤销",
    "该模块未获执行路径权限",
    "模块权限未授予或已撤销",
    "CS2 模块未获此权限，或权限已撤销",
    "缺少权限 engine.exec_paths",
    "缺少权限 dialog.open",
  ])("明确的模块授权错误引导用户检查权限（%s）", (message) => {
    expect(displayError(new WorkbenchError("PERMISSION_DENIED", message))).toContain(
      "请在设置的模块管理中检查权限",
    );
  });

  it("路径授权失效时提示重新选择路径", () => {
    const error = new WorkbenchError("PERMISSION_DENIED", "路径授权无效或已失效，请重新选择");
    expect(displayError(error)).toBe("路径授权已失效，请重新选择");
  });

  it.each([
    "请选择模块目录之外的录制文件或路径",
    "录制任务不能使用正式版 WorkBench 数据目录。",
    "录制成品目录必须位于已授权的输出目录内。",
  ])("保留其他宿主或引擎错误原文（%s）", (message) => {
    expect(displayError(new WorkbenchError("PERMISSION_DENIED", message))).toBe(message);
  });
});

describe("CS2 准星分享码", () => {
  // 仅构造匹配语法的无效载荷，游戏不会接受这些夹具。
  const legacyShape = `CSGO${`-${"A".repeat(5)}`.repeat(5)}`;
  const currentShape = `CS${"A".repeat(44)}`;

  it("接受旧格式和当前格式，并去掉首尾空白", () => {
    expect(normalizeCrosshairCode(` ${legacyShape} `) === legacyShape).toBe(true);
    expect(normalizeCrosshairCode(currentShape) === currentShape).toBe(true);
  });

  it("拒绝错误的长度、字母表和附加的控制台输入", () => {
    expect(normalizeCrosshairCode(currentShape.slice(0, -1))).toBeNull();
    expect(normalizeCrosshairCode(`${currentShape.slice(0, -1)}0`)).toBeNull();
    expect(normalizeCrosshairCode(`${legacyShape}; quit`)).toBeNull();
    expect(normalizeCrosshairCode(null)).toBeNull();
  });

  it("通过模块存储读取、保存和清除已验证格式的设置", async () => {
    storage.get.mockResolvedValueOnce(currentShape).mockResolvedValueOnce("无效设置");
    storage.set.mockResolvedValueOnce(null);
    storage.remove.mockResolvedValueOnce(null);

    expect((await cs2Api.loadCrosshairCode()) === currentShape).toBe(true);
    expect(await cs2Api.loadCrosshairCode()).toBeNull();
    await cs2Api.saveCrosshairCode(legacyShape);
    await expect(cs2Api.saveCrosshairCode("无效设置")).rejects.toThrow("准星分享码格式不正确");
    await cs2Api.saveCrosshairCode(null);

    expect(storage.get).toHaveBeenCalledWith("my-crosshair-code");
    expect(storage.set).toHaveBeenCalledTimes(1);
    expect(storage.set.mock.calls[0]?.[0]).toBe("my-crosshair-code");
    expect(storage.set.mock.calls[0]?.[1] === legacyShape).toBe(true);
    expect(storage.remove).toHaveBeenCalledExactlyOnceWith("my-crosshair-code");
  });
});

describe("CS2 录制界面设置", () => {
  it("死亡后时长默认 1 秒并保留有效的旧存档设置", async () => {
    expect(defaults.victimAfter).toBe("1");
    expect(parseSettings(null).victimAfter).toBe("1");
    expect(parseSettings({}).victimAfter).toBe("1");
    expect(parseSettings({ victimAfter: -1 }).victimAfter).toBe("1");
    expect(parseSettings({ victimAfter: "1.5" }).victimAfter).toBe("1");
    expect(parseSettings({ victimAfter: 0 }).victimAfter).toBe("0");

    storage.get.mockResolvedValueOnce({ victimAfter: 1.5 });
    const saved = await cs2Api.loadSettings();
    expect(saved.victimAfter).toBe("1.5");
    await cs2Api.saveSettings(saved);
    expect(storage.set).toHaveBeenLastCalledWith(
      "recording-options",
      expect.objectContaining({ victimAfter: 1.5 }),
    );
  });

  it("仅布尔 true 启用去掉界面，旧存档和其他值维持默认画面", () => {
    expect(parseSettings({ xray: true })).toMatchObject({ xray: true, hideAllUi: false });
    expect(parseSettings({ hideAllUi: true }).hideAllUi).toBe(true);
    expect(parseSettings({ hideAllUi: "true" }).hideAllUi).toBe(false);
    expect(parseSettings({ hideAllUi: 1 }).hideAllUi).toBe(false);
  });

  it("把去掉界面保存到录制选项，并从同一个键读取", async () => {
    storage.get.mockResolvedValueOnce({ hideAllUi: true });
    expect((await cs2Api.loadSettings()).hideAllUi).toBe(true);
    await cs2Api.saveSettings({ ...defaults, hideAllUi: true });
    expect(storage.get).toHaveBeenLastCalledWith("recording-options");
    expect(storage.set).toHaveBeenLastCalledWith(
      "recording-options",
      expect.objectContaining({ xray: false, hideAllUi: true }),
    );
  });
});
