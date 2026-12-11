import { useRef, type ReactNode } from "react";
import * as Primitive from "@radix-ui/react-dialog";
import { Button } from "./Button";
import { IconButton } from "./IconButton";
import { DialogLayer } from "./popup-layer";
import { cn } from "./utils";

const widths = { sm: "max-w-sm", md: "max-w-md", lg: "max-w-2xl" } as const;

// shadcn/ui 的 Radix 对话框结构：焦点圈定、Esc 关闭、关闭后还原焦点。
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  className,
  size = "md",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  size?: keyof typeof widths;
}) {
  const previousFocus = useRef<HTMLElement | null>(null);
  return (
    <Primitive.Root open={open} onOpenChange={onOpenChange}>
      <Primitive.Portal>
        <Primitive.Overlay className="fixed inset-0 z-[var(--z-overlay)] bg-overlay" />
        <Primitive.Content
          onOpenAutoFocus={() => {
            previousFocus.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            previousFocus.current?.focus();
          }}
          className={cn(
            "fixed top-1/2 left-1/2 z-[var(--z-modal)] flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] -translate-1/2 flex-col rounded-lg border border-border bg-card text-foreground shadow-lg focus:outline-none",
            widths[size],
            className,
          )}
        >
          <DialogLayer.Provider value>
            <div className="flex shrink-0 items-start justify-between gap-3 px-6 pt-5">
              <Primitive.Title className="wrap-anywhere pt-1 text-lg font-semibold">
                {title}
              </Primitive.Title>
              <Primitive.Close asChild>
                <IconButton label="关闭对话框">
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                  >
                    <path d="m4 4 8 8m0-8-8 8" strokeLinecap="round" />
                  </svg>
                </IconButton>
              </Primitive.Close>
            </div>
            <div data-slot="dialog-body" className="min-h-0 overflow-y-auto px-6 pt-1 pb-4">
              <Primitive.Description className="mb-3 text-sm leading-relaxed text-muted-foreground">
                {description}
              </Primitive.Description>
              {children}
            </div>
            <div className="flex shrink-0 flex-wrap justify-end gap-2 border-t border-border px-6 py-4">
              {footer ?? (
                <Primitive.Close asChild>
                  <Button variant="outline">关闭</Button>
                </Primitive.Close>
              )}
            </div>
          </DialogLayer.Provider>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
