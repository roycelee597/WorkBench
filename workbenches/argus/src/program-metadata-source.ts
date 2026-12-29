import { z } from "zod";
import type {
  ArgusRealtimeApi,
  ProgramMetadataItem,
  ProgramMetadataSource,
  ProgramMetadataTarget,
} from "./api";

const sessionLimit = 12;
const singleQueryLimit = 6;
const streamTimeoutMs = 1_800;
const fallbackIntervalMs = 2_000;
const target = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("process"), pid: z.number().int().positive(), startedAt: z.string() }),
  z.object({ kind: z.literal("startup"), id: z.string() }),
]);
const items = z
  .array(
    z.object({
      target,
      programKey: z
        .string()
        .regex(/^exe-[0-9a-f]{16}$/u)
        .optional(),
      description: z.string().max(512).optional(),
      publisher: z.string().max(512).optional(),
      png: z
        .string()
        .max(32_768)
        .regex(/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/u)
        .optional(),
    }),
  )
  .max(sessionLimit);
const frame = z.object({
  type: z.literal("programs"),
  requestId: z.string(),
  index: z
    .number()
    .int()
    .min(0)
    .max(sessionLimit - 1),
  last: z.boolean(),
  items,
});
let nextRequestId = 0;

function programTargetKey(value: ProgramMetadataTarget) {
  return value.kind === "process"
    ? `process:${value.pid}:${value.startedAt}`
    : `startup:${value.id}`;
}

function selectTargets(targets: readonly ProgramMetadataTarget[], received: ProgramMetadataItem[]) {
  const wanted = new Set(targets.map(programTargetKey));
  return received.filter((item) => wanted.delete(programTargetKey(item.target)));
}

function waitForFallback(delay: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (delay <= 0) return;
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      window.clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function readStream(
  api: ArgusRealtimeApi,
  sessionId: string,
  targets: readonly ProgramMetadataTarget[],
  signal: AbortSignal,
) {
  const requestPrograms = api.requestPrograms;
  if (!requestPrograms) throw new Error("当前实时采样不支持程序信息");
  signal.throwIfAborted();
  const requestId = `program-${++nextRequestId}`;
  return new Promise<ProgramMetadataItem[]>((resolve, reject) => {
    const parts = new Map<number, ProgramMetadataItem[]>();
    let last: number | undefined;
    let unsubscribe: () => void = () => undefined;
    let settled = false;
    const timer = window.setTimeout(unavailable, streamTimeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    const detach = api.subscribe((event) => {
      if (settled) return;
      if (event.sessionId !== sessionId) return;
      if (
        typeof event.frame === "object" &&
        event.frame !== null &&
        "type" in event.frame &&
        event.frame.type === "ended"
      ) {
        unavailable();
        return;
      }
      const data = frame.safeParse(event.frame);
      if (!data.success || data.data.requestId !== requestId) return;
      const part = data.data;
      if (!parts.has(part.index)) parts.set(part.index, part.items);
      if (part.last) last = part.index;
      if (last === undefined) return;
      const ordered = Array.from({ length: last + 1 }, (_, index) => parts.get(index));
      if (ordered.some((chunk) => chunk === undefined)) return;
      cleanup();
      resolve(
        selectTargets(
          targets,
          ordered.flatMap((chunk) => chunk ?? []),
        ),
      );
    });
    unsubscribe = detach;
    if (settled) detach();

    function cleanup() {
      settled = true;
      unsubscribe();
      window.clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }

    function unavailable() {
      if (settled) return;
      cleanup();
      reject(new Error("实时程序信息暂不可用"));
    }

    function abort() {
      if (settled) return;
      cleanup();
      reject(signal.reason);
    }

    void Promise.resolve()
      .then(() => (settled ? null : requestPrograms({ requestId, targets })))
      .catch(unavailable);
  });
}

export function createProgramMetadataSource(
  realtime: ArgusRealtimeApi | undefined,
  currentSession: () => string | undefined,
  requestOnce: (targets: readonly ProgramMetadataTarget[], signal: AbortSignal) => Promise<unknown>,
): ProgramMetadataSource {
  let nextFallback = 0;
  return {
    async read(targets, signal) {
      const result: ProgramMetadataItem[] = [];
      for (let index = 0; index < targets.length; index += sessionLimit) {
        signal.throwIfAborted();
        const batch = targets.slice(index, index + sessionLimit);
        const sessionId = currentSession();
        if (realtime?.requestPrograms && sessionId) {
          try {
            result.push(...(await readStream(realtime, sessionId, batch, signal)));
            continue;
          } catch {
            signal.throwIfAborted();
          }
        }
        for (let offset = 0; offset < batch.length; offset += singleQueryLimit) {
          signal.throwIfAborted();
          const single = batch.slice(offset, offset + singleQueryLimit);
          // 在任务队列外等候，为当前页面的分页和进程详情留出桥接额度。
          while (nextFallback > Date.now()) {
            await waitForFallback(nextFallback - Date.now(), signal);
          }
          signal.throwIfAborted();
          nextFallback = Date.now() + fallbackIntervalMs;
          try {
            result.push(...selectTargets(single, items.parse(await requestOnce(single, signal))));
          } catch {
            signal.throwIfAborted();
            // 某一批超时或失败时，保留其它批次已取到的程序信息。
          }
        }
      }
      return result;
    },
  };
}
