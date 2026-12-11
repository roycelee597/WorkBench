import { useId, type ComponentProps, type ReactNode } from "react";
import { cn } from "./utils";

const surface = "min-w-0 rounded-lg border border-border bg-card text-foreground";

export function Card({ className, ...props }: ComponentProps<"div">) {
  return <div data-slot="card" className={cn(surface, className)} {...props} />;
}

export function Section({
  id,
  title,
  description,
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  const generatedId = useId();
  const headingId = id ? `${id}-heading` : generatedId;
  return (
    <section
      id={id}
      aria-labelledby={headingId}
      data-slot="section"
      className={cn(surface, "grid gap-4 p-5", className)}
      {...props}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 id={headingId} className="text-base font-semibold">
            {title}
          </h2>
          {description && <p className="mt-1 text-compact text-muted-foreground">{description}</p>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </section>
  );
}
