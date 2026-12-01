// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { subscribeCs2Drop } from "../src/runtime/cs2-drop";

const { invoke, listen, unlisten } = vi.hoisted(() => ({
  invoke: vi.fn<(command: string, args: unknown) => Promise<unknown>>(),
  listen:
    vi.fn<
      (
        event: string,
        callback: (event: { payload: unknown }) => void,
        options: unknown,
      ) => Promise<() => void>
    >(),
  unlisten: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));

const dropId = "83e97d4f-4272-4c6a-bdbf-54de2df713bb";
const demo = { handle: "5fc43d41-a0a9-4f94-9845-71d48a85d6ac", name: "合成录像.dem" };

beforeEach(() => {
  invoke.mockReset().mockResolvedValue(demo);
  listen.mockReset().mockResolvedValue(unlisten);
  unlisten.mockClear();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => vi.restoreAllMocks());

function fixture() {
  const allowed = vi.fn(() => true);
  const ready = vi.fn(() => true);
  const deliver = vi.fn();
  const notify = vi.fn();
  const stop = subscribeCs2Drop(allowed, ready, deliver, notify);
  const send = async (payload: unknown) => {
    listen.mock.calls[0]![1]({ payload });
    await Promise.resolve();
    await Promise.resolve();
  };
  return { allowed, ready, deliver, notify, stop, send };
}

it("只订阅主窗口的凭证事件，只向 Rust 发送 UUID", async () => {
  const { send, deliver, stop } = fixture();
  expect(listen).toHaveBeenCalledExactlyOnceWith(
    "workbench://cs2-demo-drop",
    expect.any(Function),
    { target: "main" },
  );
  await send({ dropId, paths: ["synthetic.dem"] });
  expect(invoke).not.toHaveBeenCalled();
  await send(dropId);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("module_accept_cs2_drop", { dropId });
  expect(deliver).toHaveBeenCalledExactlyOnceWith(demo);
  stop();
  expect(unlisten).toHaveBeenCalledOnce();
});

it("模块停用或切页后不会接收，离开页面时丢弃尚未返回的句柄", async () => {
  const { allowed, send, deliver, stop } = fixture();
  allowed.mockReturnValue(false);
  await send(dropId);
  expect(invoke).not.toHaveBeenCalled();
  allowed.mockReturnValue(true);
  let resolve!: (value: unknown) => void;
  invoke.mockReturnValueOnce(new Promise((done) => (resolve = done)));
  await send(dropId);
  stop();
  resolve(demo);
  await Promise.resolve();
  expect(deliver).not.toHaveBeenCalled();
});

it("提示引擎拒绝的原因，并拒绝带原始路径的结果", async () => {
  const { send, notify, deliver, stop } = fixture();
  invoke.mockRejectedValueOnce({ code: "INVALID_REQUEST", message: "一次只能拖入一个 demo" });
  await send(dropId);
  expect(notify).toHaveBeenCalledWith("一次只能拖入一个 demo");
  invoke.mockResolvedValueOnce({ ...demo, path: "synthetic.dem" });
  await send(dropId);
  expect(notify).toHaveBeenCalledWith("无法接收 demo，请重新拖入。");
  expect(deliver).not.toHaveBeenCalled();
  stop();
});
