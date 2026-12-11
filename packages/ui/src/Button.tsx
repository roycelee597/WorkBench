import type { ComponentProps } from "react";
import { Slot, Slottable } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { disabledControl, focusRing } from "./control-styles";
import { Spinner } from "./Spinner";
import { cn } from "./utils";

// 基于 shadcn/ui 的按钮变体，在共享包中保留组件源码。
const variants = cva(
  cn(
    "inline-flex min-w-8 shrink-0 cursor-pointer items-center justify-center gap-2 rounded-md text-sm font-medium whitespace-nowrap transition-colors [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
    disabledControl,
    focusRing,
  ),
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground data-interactive:hover:bg-primary-hover data-interactive:active:bg-primary-active",
        outline:
          "border border-input bg-card text-foreground data-interactive:hover:bg-muted data-interactive:active:bg-primary-subtle",
        ghost:
          "text-muted-foreground data-interactive:hover:bg-muted data-interactive:hover:text-foreground data-interactive:active:bg-primary-subtle",
        destructive:
          "border border-destructive/30 bg-destructive-subtle text-destructive data-interactive:hover:border-destructive data-interactive:active:border-destructive data-interactive:active:shadow-sm",
      },
      size: { default: "h-9 px-4", sm: "h-8 px-3 text-compact", icon: "size-9 p-0" },
    },
    defaultVariants: { variant: "default", size: "default" },
  },
);

type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof variants> & { asChild?: boolean; loading?: boolean };

export function Button({
  className,
  variant,
  size,
  asChild = false,
  type = "button",
  loading = false,
  disabled,
  children,
  onClickCapture,
  ...props
}: ButtonProps) {
  const unavailable = disabled || loading;
  const styles = cn(variants({ variant, size, className }));
  const progress = loading ? <Spinner /> : null;
  if (asChild) {
    return (
      <Slot
        {...props}
        data-slot="button"
        data-interactive={unavailable ? undefined : ""}
        aria-busy={loading || props["aria-busy"]}
        aria-disabled={unavailable || props["aria-disabled"]}
        className={styles}
        tabIndex={unavailable ? -1 : props.tabIndex}
        onClickCapture={
          unavailable
            ? (event) => {
                event.preventDefault();
                event.stopPropagation();
              }
            : onClickCapture
        }
      >
        {progress}
        <Slottable>{children}</Slottable>
      </Slot>
    );
  }
  return (
    <button
      {...props}
      type={type}
      data-slot="button"
      data-interactive={unavailable ? undefined : ""}
      className={styles}
      onClickCapture={onClickCapture}
      disabled={unavailable}
      aria-busy={loading || props["aria-busy"]}
    >
      {progress}
      {!(loading && size === "icon") && children}
    </button>
  );
}
