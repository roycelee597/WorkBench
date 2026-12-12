import { useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { disabledControl, focusRing } from "./control-styles";
import { cn } from "./utils";

type ListRowProps = {
  title: ReactNode;
  description?: ReactNode;
  leading?: ReactNode;
  trailing?: ReactNode;
  onClick?: () => void;
  selected?: boolean;
  disabled?: boolean;
  className?: string;
};

export function ListRow({
  title,
  description,
  leading,
  trailing,
  onClick,
  selected,
  disabled,
  className,
}: ListRowProps) {
  const titleId = useId();
  const descriptionId = useId();
  const trailingId = useId();
  const classes = cn(
    "flex min-h-11 w-full min-w-0 items-center gap-3 rounded-sm px-3 py-2 text-left text-sm text-foreground",
    selected && "bg-primary-subtle",
    className,
  );
  const content = (
    <>
      {leading != null && <span className="inline-flex shrink-0 items-center">{leading}</span>}
      <span className="min-w-0 flex-1 wrap-anywhere">
        <span className="block font-medium" id={titleId}>
          {title}
        </span>
        {description != null && (
          <span className="mt-0.5 block text-compact text-muted-foreground" id={descriptionId}>
            {description}
          </span>
        )}
      </span>
      {trailing != null && (
        <span className="flex min-w-0 shrink-0 items-center gap-2" id={trailingId}>
          {trailing}
        </span>
      )}
    </>
  );
  if (!onClick) {
    return (
      <div data-slot="list-row" className={classes}>
        {content}
      </div>
    );
  }
  const details = [description != null ? descriptionId : null, trailing != null ? trailingId : null]
    .filter(Boolean)
    .join(" ");
  return (
    <button
      type="button"
      aria-labelledby={titleId}
      aria-describedby={details || undefined}
      aria-current={selected || undefined}
      data-slot="list-row"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "transition-colors enabled:hover:bg-muted enabled:active:bg-primary-subtle aria-current:enabled:hover:bg-primary-subtle",
        disabledControl,
        focusRing,
        classes,
      )}
    >
      {content}
    </button>
  );
}

export function SettingsRow({ value, trailing, ...props }: ListRowProps & { value?: ReactNode }) {
  const textValue = typeof value === "string" ? value : undefined;
  const end =
    value != null || trailing != null || props.onClick ? (
      <>
        {value != null && (
          <span
            className={cn(
              "min-w-0 text-right text-compact text-muted-foreground tabular-nums",
              textValue === undefined ? "max-w-48 wrap-anywhere" : "max-w-72 truncate",
            )}
            title={textValue}
          >
            {value}
          </span>
        )}
        {trailing}
        {props.onClick && (
          <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-subtle-foreground" />
        )}
      </>
    ) : undefined;
  return <ListRow {...props} trailing={end} />;
}
