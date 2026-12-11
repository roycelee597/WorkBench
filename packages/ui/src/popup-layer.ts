import { createContext, useContext } from "react";

export const DialogLayer = createContext(false);

export function usePopupLayer() {
  // 同一模态层的弹出内容在对话框之后挂载，保证菜单可见且不会被内部滚动区裁切。
  return useContext(DialogLayer) ? "z-[var(--z-modal)]" : "z-[var(--z-dropdown)]";
}
