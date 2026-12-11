import type { ComponentProps } from "react";
import { cn } from "./utils";

const tones = {
  muted: "bg-muted text-muted-foreground",
  primary: "bg-primary-subtle text-primary",
  success: "bg-success-subtle text-success",
  warning: "bg-warning-subtle text-warning",
  destructive: "bg-destructive-subtle text-destructive",
};

export function Badge({
  className,
  variant = "muted",
  ...props
}: ComponentProps<"span"> & { variant?: keyof typeof tones }) {
  return (
    <span
      data-slot="badge"
      className={cn(
        "inline-flex max-w-full shrink-0 items-center rounded-full px-2 py-1 text-xs font-medium leading-none",
        tones[variant],
        className,
      )}
      {...props}
    />
  );
}
