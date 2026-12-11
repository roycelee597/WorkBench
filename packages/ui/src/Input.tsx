import type { ComponentProps } from "react";
import { fieldStyles } from "./control-styles";
import { cn } from "./utils";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input data-slot="input" className={cn(fieldStyles, "h-9", className)} {...props} />;
}
