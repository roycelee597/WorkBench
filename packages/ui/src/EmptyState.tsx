import type { ReactNode } from "react";
import { cn } from "./utils";

export function EmptyState({
  icon,
  message,
  action,
  className,
}: {
  icon: ReactNode;
  message: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="empty-state"
      className={cn(
        "grid min-w-0 justify-items-center gap-3 p-4 text-center text-sm text-muted-foreground",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"
      >
        {icon}
      </span>
      <div className="min-w-0 wrap-anywhere">{message}</div>
      {action}
    </div>
  );
}
