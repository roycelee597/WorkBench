export const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export const disabledControl =
  "disabled:cursor-not-allowed disabled:opacity-50 aria-disabled:cursor-not-allowed aria-disabled:opacity-50";

export const fieldStyles = [
  "w-full min-w-0 rounded-md border border-input bg-card px-3 text-sm text-foreground",
  "transition-colors placeholder:text-muted-foreground placeholder:opacity-100",
  "enabled:hover:border-ring enabled:active:border-primary aria-invalid:border-destructive",
  focusRing,
  disabledControl,
].join(" ");
