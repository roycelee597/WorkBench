import type { ReactNode } from "react";
import { createPortal } from "react-dom";

export function WorkspacePageActions({
  target,
  children,
}: {
  target?: HTMLElement | null | undefined;
  children: ReactNode;
}) {
  const actions = <div className="workspace-page-actions">{children}</div>;
  return target === undefined ? actions : target ? createPortal(actions, target) : null;
}
