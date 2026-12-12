import type { ComponentProps } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./Tabs";
import { cn } from "./utils";

export { Tabs as SegmentedControl, TabsContent as SegmentedPanel };

export function SegmentedList({ className, ...props }: ComponentProps<typeof TabsList>) {
  return <TabsList {...props} className={cn("gap-0.5 p-0.5", className)} />;
}

export function SegmentedTrigger({ className, ...props }: ComponentProps<typeof TabsTrigger>) {
  return (
    <TabsTrigger
      {...props}
      className={cn(
        "px-2.5 data-[state=active]:bg-card data-[state=active]:font-semibold data-[state=active]:text-foreground data-[state=active]:shadow-sm",
        className,
      )}
    />
  );
}
