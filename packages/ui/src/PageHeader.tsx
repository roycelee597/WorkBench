import type { ComponentProps, ReactNode } from "react";
import { cn } from "./utils";

export function PageHeader({
  title,
  titleIcon,
  breadcrumb,
  subtitle,
  actions,
  className,
  ...props
}: Omit<ComponentProps<"header">, "title"> & {
  title: ReactNode;
  titleIcon?: ReactNode;
  breadcrumb?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <header
      data-slot="page-header"
      className={cn(
        "flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-border px-6 py-2",
        className,
      )}
      {...props}
    >
      <div className="flex min-w-0 items-center gap-3">
        {titleIcon}
        <div className="min-w-0 space-y-1">
          {breadcrumb && <div className="text-xs text-muted-foreground">{breadcrumb}</div>}
          <h1 className="wrap-anywhere text-xl leading-tight font-semibold text-foreground">
            {title}
          </h1>
          {subtitle && <div className="text-compact text-muted-foreground">{subtitle}</div>}
        </div>
      </div>
      {actions && <div className="ml-auto flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}
