import type { ComponentProps } from "react";
import * as Primitive from "@radix-ui/react-select";
import { fieldStyles } from "./control-styles";
import { usePopupLayer } from "./popup-layer";
import { cn } from "./utils";

type SelectOption = { value: string; label: string; disabled?: boolean };
type SelectProps = Omit<ComponentProps<typeof Primitive.Trigger>, "children"> &
  Pick<
    ComponentProps<typeof Primitive.Root>,
    "value" | "defaultValue" | "onValueChange" | "name" | "required"
  > & { options: readonly SelectOption[]; placeholder?: string };

export function Select({
  options,
  placeholder,
  value,
  defaultValue,
  onValueChange,
  disabled,
  name,
  required,
  className,
  ...triggerProps
}: SelectProps) {
  const layer = usePopupLayer();
  return (
    <Primitive.Root {...{ value, defaultValue, onValueChange, disabled, name, required }}>
      <Primitive.Trigger
        data-slot="select"
        className={cn(
          fieldStyles,
          "flex h-9 items-center justify-between gap-2 text-left enabled:cursor-pointer [&>span:first-child]:truncate",
          className,
        )}
        {...triggerProps}
      >
        <Primitive.Value placeholder={placeholder} />
        <Primitive.Icon asChild>
          <svg
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <path d="m4.5 6 3.5 3.5L11.5 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Primitive.Icon>
      </Primitive.Trigger>
      <Primitive.Portal>
        <Primitive.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className={cn(
            "max-h-[var(--radix-select-content-available-height)] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-border bg-card text-sm text-foreground shadow-md",
            layer,
          )}
        >
          <Primitive.Viewport className="p-1">
            {options.map((option) => (
              <Primitive.Item
                key={option.value}
                value={option.value}
                disabled={option.disabled ?? false}
                className="relative flex min-h-8 cursor-pointer items-center rounded-sm px-2 pr-8 font-medium outline-none data-highlighted:bg-muted data-[state=checked]:text-primary data-disabled:cursor-not-allowed data-disabled:opacity-50 active:bg-primary-subtle"
              >
                <Primitive.ItemText>{option.label}</Primitive.ItemText>
                <Primitive.ItemIndicator
                  aria-hidden="true"
                  className="absolute right-2 inline-flex text-primary"
                >
                  <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor">
                    <path d="m3.5 8.5 3 3 6-6" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </Primitive.ItemIndicator>
              </Primitive.Item>
            ))}
          </Primitive.Viewport>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
