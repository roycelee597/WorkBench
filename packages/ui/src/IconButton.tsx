import type { ComponentProps } from "react";
import { Button } from "./Button";

export function IconButton({
  label,
  variant = "ghost",
  ...props
}: Omit<ComponentProps<typeof Button>, "aria-label" | "size" | "asChild"> & { label: string }) {
  return <Button {...props} variant={variant} size="icon" aria-label={label} />;
}
