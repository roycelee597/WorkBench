import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Cs2DemoHandle } from "@workbench/sdk";
import { z } from "zod";

const dropId = z.uuidv4();
const choice = z.strictObject({ handle: z.uuidv4(), name: z.string().min(1) });
const diagnosticMessage = z.object({
  code: z.string().regex(/^[A-Z_]{1,40}$/u),
  message: z.string().trim().min(1).max(300),
});
const dropFailure = "无法接收 demo，请重新拖入。";

export function subscribeCs2Drop(
  allowed: () => boolean,
  ready: () => boolean,
  deliver: (selection: Cs2DemoHandle) => void,
  notify: (message: string) => void,
) {
  let active = true;
  let stop: UnlistenFn | undefined;
  const visible = () => active && allowed() && document.visibilityState === "visible";

  // 只监听宿主生成的凭证事件。系统拖放的路径不经过 WebView 事件监听器。
  void listen<unknown>(
    "workbench://cs2-demo-drop",
    ({ payload }) => {
      if (!visible()) return;
      const parsed = dropId.safeParse(payload);
      if (!parsed.success) return;
      if (!ready()) {
        notify("CS2 页面正在加载，请稍后再拖入 demo。");
        return;
      }
      void invoke("module_accept_cs2_drop", { dropId: parsed.data })
        .then((result) => {
          if (!visible()) return;
          const selection = choice.safeParse(result);
          if (selection.success) deliver(selection.data);
          else notify(dropFailure);
        })
        .catch((error: unknown) => {
          if (!visible()) return;
          const diagnostic = diagnosticMessage.safeParse(error);
          notify(diagnostic.success ? diagnostic.data.message : dropFailure);
        });
    },
    { target: "main" },
  )
    .then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    })
    .catch(() => {
      if (visible()) notify("拖放暂不可用，请使用文件选择按钮。");
    });

  return () => {
    active = false;
    stop?.();
  };
}
