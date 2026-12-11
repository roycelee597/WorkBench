import type { ComponentProps } from "react";
import * as Primitive from "@radix-ui/react-tabs";
import { disabledControl, focusRing } from "./control-styles";
import { cn } from "./utils";

export function Tabs(props: ComponentProps<typeof Primitive.Root>) {
  return <Primitive.Root data-slot="tabs" {...props} />;
}

export function TabsList({ className, ...props }: ComponentProps<typeof Primitive.List>) {
  return (
    <Primitive.List
      data-slot="tabs-list"
      className={cn("inline-flex flex-wrap items-center gap-1 rounded-md bg-muted p-1", className)}
      {...props}
    />
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof Primitive.Trigger>) {
  return (
    <Primitive.Trigger
      data-slot="tabs-trigger"
      className={cn(
        "inline-flex min-h-8 min-w-8 cursor-pointer items-center justify-center rounded-sm px-3 text-compact font-medium text-muted-foreground transition-colors enabled:hover:bg-card enabled:hover:text-foreground enabled:active:bg-primary-subtle data-[state=active]:bg-primary-subtle data-[state=active]:text-primary",
        disabledControl,
        focusRing,
        className,
      )}
      {...props}
    />
  );
}

export function TabsContent({ className, ...props }: ComponentProps<typeof Primitive.Content>) {
  return (
    <Primitive.Content
      data-slot="tabs-content"
      className={cn("rounded-sm", focusRing, className)}
      {...props}
    />
  );
}
