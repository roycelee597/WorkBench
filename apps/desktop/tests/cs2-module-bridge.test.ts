import { invoke } from "@tauri-apps/api/core";
import { MODULE_PROTOCOL } from "@workbench/sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModuleBridge, ModuleRateLimiter } from "../src/runtime/bridge";
import { moduleMethods, type ModuleSurface } from "../src/runtime/methods";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const official = "com.royce.workbench.cs2";
const channel = "83e97d4f-4272-4c6a-bdbf-54de2df713bb";
const taskId = "5fc43d41-a0a9-4f94-9845-71d48a85d6ac";

function harness(moduleId = official) {
  const grants = ["dialog.open", "engine", "engine.exec_paths"];
  const frame = {} as Window;
  const surface: ModuleSurface = {
    active: () => true,
    permissions: () => grants,
    theme: () => "light",
    confirm: async () => true,
    notify: vi.fn(),
    setTitle: vi.fn(),
    setBadge: vi.fn(),
  };
  const bridge = new ModuleBridge({
    source: () => frame,
    channel,
    permissions: () => grants,
    limiter: new ModuleRateLimiter(),
    methods: moduleMethods(moduleId, surface),
  });
  return {
    grants,
    async call(method: string, params: unknown) {
      const port = { postMessage: vi.fn(), close: vi.fn() };
      await bridge.receive({
        origin: "null",
        source: frame,
        ports: [port as unknown as MessagePort],
        data: {
          protocol: MODULE_PROTOCOL,
          kind: "request",
          id: "test-request",
          channel,
          method,
          params,
        },
      });
      expect(port.postMessage).toHaveBeenCalledOnce();
      return port.postMessage.mock.calls[0]?.[0] as unknown;
    },
  };
}

function denied(code: string) {
  return expect.objectContaining({ ok: false, error: expect.objectContaining({ code }) });
}

describe("CS2 模块消息桥", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it("拒绝其他模块使用 CS2 专用路径和成品接口", async () => {
    const { call } = harness("com.example.module");
    expect(await call("dialog.open", { cs2: { role: "demo" } })).toEqual(
      denied("PERMISSION_DENIED"),
    );
    expect(await call("engine.probe", { cs2: true })).toEqual(denied("PERMISSION_DENIED"));
    expect(await call("engine.openOutput", { taskId })).toEqual(denied("PERMISSION_DENIED"));
    expect(await call("dialog.closeCs2Demo", { handle: taskId })).toEqual(
      denied("PERMISSION_DENIED"),
    );
    expect(invoke).not.toHaveBeenCalled();
  });

  it("路径选择只接受角色和来源，撤销权限后同一页面不能再使用接口", async () => {
    const { call, grants } = harness();
    expect(await call("dialog.open", { cs2: { role: "demo", path: "chosen.dem" } })).toEqual(
      denied("INVALID_REQUEST"),
    );
    expect(await call("dialog.open", { cs2: { role: "demo" } })).toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith("module_dialog_open", {
      id: official,
      cs2: { role: "demo" },
    });
    grants.splice(0, 2);
    expect(await call("dialog.open", { cs2: { role: "demo" } })).toEqual(
      denied("PERMISSION_DENIED"),
    );
    expect(await call("engine.openOutput", { taskId })).toEqual(denied("PERMISSION_DENIED"));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("保留原生宿主返回的权限诊断", async () => {
    const { call } = harness();
    vi.mocked(invoke).mockRejectedValue({ code: "PERMISSION_DENIED", message: "路径授权已失效" });
    expect(await call("engine.openOutput", { taskId })).toEqual(denied("PERMISSION_DENIED"));
  });

  it("仅允许官方 CS2 页面通过 UUID 关闭 Demo", async () => {
    const { call, grants } = harness();
    expect(await call("dialog.closeCs2Demo", { handle: taskId, path: "fixture.dem" })).toEqual(
      denied("INVALID_REQUEST"),
    );
    expect(await call("dialog.closeCs2Demo", { handle: taskId })).toEqual(
      expect.objectContaining({ ok: true }),
    );
    expect(invoke).toHaveBeenCalledExactlyOnceWith("module_close_cs2_demo", {
      id: official,
      handle: taskId,
    });
    grants.splice(0, 1);
    expect(await call("dialog.closeCs2Demo", { handle: taskId })).toEqual(
      denied("PERMISSION_DENIED"),
    );
  });
});
