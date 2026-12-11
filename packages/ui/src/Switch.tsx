import type { ComponentProps } from "react";
import * as Primitive from "@radix-ui/react-switch";
import { disabledControl, focusRing } from "./control-styles";
import { cn } from "./utils";

export function Switch({ className, ...props }: ComponentProps<typeof Primitive.Root>) {
  return (
    <Primitive.Root
      data-slot="switch"
      className={cn(
        "inline-flex h-8 w-12 shrink-0 cursor-pointer items-center rounded-full border border-input bg-card px-1 transition-colors enabled:hover:bg-muted enabled:active:bg-primary-subtle data-[state=checked]:border-transparent data-[state=checked]:bg-primary data-[state=checked]:enabled:hover:bg-primary-hover data-[state=checked]:enabled:active:bg-primary-active",
        disabledControl,
        focusRing,
        className,
      )}
      {...props}
    >
      <Primitive.Thumb className="size-5 shrink-0 rounded-full bg-muted-foreground transition-transform data-[state=checked]:translate-x-4 data-[state=checked]:bg-primary-foreground" />
    </Primitive.Root>
  );
}
