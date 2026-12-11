import type { ComponentProps } from "react";
import { cn } from "./utils";

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("h-4 animate-pulse rounded-sm bg-muted motion-reduce:animate-none", className)}
      {...props}
      aria-hidden="true"
    />
  );
}
