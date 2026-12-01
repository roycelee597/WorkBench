import { WorkbenchError } from "@workbench/sdk";
import { describe, expect, it } from "vitest";
import { displayError } from "./api";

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
