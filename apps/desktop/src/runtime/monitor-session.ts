import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { MonitorSampleEvent } from "@workbench/sdk";
import { z } from "zod";
import { BridgeError, method } from "./bridge";
import { argusModuleId } from "./module-api";

const input = z.strictObject({
  options: z
    .strictObject({
      processes: z.boolean(),
      pid: z.number().int().min(0).max(0xffff_ffff).nullable(),
      connections: z.boolean().optional(),
    })
    .nullable(),
});
const result = z.strictObject({ sessionId: z.uuidv4() }).nullable();
const diagnostic = z.object({
  code: z.string().regex(/^[A-Z_]{1,40}$/u),
  message: z.string().max(512),
});
const windowVisibility = z.strictObject({ visible: z.boolean(), epoch: z.number().int().min(0) });
const programRequest = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u),
  targets: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          kind: z.literal("process"),
          pid: z.number().int().min(1).max(0xffff_ffff),
          startedAt: z.iso.datetime({ offset: true }).max(35),
        }),
        z.strictObject({
          kind: z.literal("startup"),
          id: z.string().regex(/^startup-[a-f0-9]{16}$/u),
        }),
      ]),
    )
    .min(1)
    .max(12),
});

// 同一主窗口先回收已离开的页面，再允许新页面打开引擎。
let pending = Promise.resolve();
let lastVisibilityEpoch = -1;
function sequence<T>(operation: () => Promise<T>) {
  const task = pending.then(operation);
  pending = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

export function createMonitorSession({
  allowed,
  publish,
  visibility,
}: {
  allowed: () => boolean;
  publish: (sample: MonitorSampleEvent) => void;
  visibility: (visible: boolean) => void;
}) {
  const owner = crypto.randomUUID();
  let closed = false;
  let attempted = false;
  let active = false;
  let stopListening: (() => void) | undefined;

  async function call<T>(command: string, args: Record<string, unknown>) {
    try {
      return await invoke<T>(command, { ...args, id: argusModuleId, owner });
    } catch (error) {
      const response = diagnostic.safeParse(error);
      if (response.success) throw new BridgeError(response.data.code, response.data.message);
      throw error;
    }
  }

  async function configure(selection: z.infer<typeof input>["options"]) {
    const events = new Channel<MonitorSampleEvent>((sample) => {
      if (!closed && allowed()) publish(sample);
    });
    const session = result.parse(await call("module_monitor_set_session", { selection, events }));
    active = session !== null;
    return session;
  }

  return {
    methods: {
      "engine.setMonitorSession": method(
        input,
        "engine",
        ({ options }) =>
          sequence(async () => {
            if (closed || !allowed()) throw new BridgeError("DISCONNECTED", "实时采样页面已关闭");
            if (options === null && !attempted) return null;
            attempted = options !== null || attempted;
            const response = await configure(options);
            if (options === null) attempted = false;
            return response;
          }),
        "engine",
      ),
      "engine.requestMonitorPrograms": method(
        programRequest,
        "engine",
        (request) =>
          sequence(async () => {
            if (closed || !allowed()) throw new BridgeError("DISCONNECTED", "实时采样页面已关闭");
            if (!active) throw new BridgeError("ENGINE_BUSY", "实时采样尚未启动");
            await call("module_monitor_request_programs", { request });
            return null;
          }),
        "engine",
      ),
    },
    observeVisibility() {
      void listen<unknown>("module-monitor-visibility", ({ payload }) => {
        if (closed || !allowed()) return;
        const state = windowVisibility.safeParse(payload);
        // Win32 的显示和隐藏事件异步转发，已切换页面时也不能收到更旧的状态。
        if (!state.success || state.data.epoch <= lastVisibilityEpoch) return;
        lastVisibilityEpoch = state.data.epoch;
        visibility(state.data.visible);
      }).then(
        (stop) => {
          if (closed) stop();
          else stopListening = stop;
        },
        () => undefined,
      );
    },
    close() {
      closed = true;
      stopListening?.();
      if (attempted) void sequence(() => configure(null)).catch(() => undefined);
    },
  };
}
