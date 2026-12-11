import type { ComponentProps, ReactElement, ReactNode } from "react";
import * as Primitive from "@radix-ui/react-tooltip";
import { usePopupLayer } from "./popup-layer";
import { cn } from "./utils";

export function Tooltip({
  content,
  children,
  side = "right",
  align = "center",
  delayDuration = 250,
}: Pick<ComponentProps<typeof Primitive.Content>, "side" | "align"> & {
  content: ReactNode;
  children: ReactElement;
  delayDuration?: number;
}) {
  const layer = usePopupLayer();
  return (
    <Primitive.Provider delayDuration={delayDuration}>
      <Primitive.Root>
        <Primitive.Trigger asChild>{children}</Primitive.Trigger>
        <Primitive.Portal>
          <Primitive.Content
            side={side}
            align={align}
            sideOffset={8}
            collisionPadding={8}
            className={cn(
              "max-w-64 rounded-sm bg-foreground px-3 py-2 text-xs leading-normal text-background shadow-md",
              layer,
            )}
          >
            {content}
          </Primitive.Content>
        </Primitive.Portal>
      </Primitive.Root>
    </Primitive.Provider>
  );
}
