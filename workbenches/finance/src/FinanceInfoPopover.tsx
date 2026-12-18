import { IconButton } from "@workbench/ui";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./finance-info-popover.css";

const viewportEdge = 8;
const triggerGap = 6;
const hoverLeaveDelay = 180;

function positionPanel(button: HTMLButtonElement, panel: HTMLSpanElement) {
  const width = document.documentElement.clientWidth || window.innerWidth;
  const height = document.documentElement.clientHeight || window.innerHeight;
  const anchor = button.getBoundingClientRect();
  const bottomStart = Math.max(viewportEdge, anchor.bottom + triggerGap);
  const topEnd = Math.min(height - viewportEdge, anchor.top - triggerGap);
  const spaceBelow = height - viewportEdge - bottomStart;
  const spaceAbove = topEnd - viewportEdge;
  panel.style.maxWidth = `${Math.max(0, width - viewportEdge * 2)}px`;
  const naturalHeight = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
  const above = naturalHeight > spaceBelow && spaceAbove > spaceBelow;
  const maxHeight = Math.max(0, above ? spaceAbove : spaceBelow);
  const left = Math.max(
    viewportEdge,
    Math.min(anchor.left, width - panel.offsetWidth - viewportEdge),
  );
  panel.style.maxHeight = `${maxHeight}px`;
  panel.style.left = `${left}px`;
  panel.style.top = `${above ? topEnd - Math.min(naturalHeight, maxHeight) : bottomStart}px`;
}

export function FinanceInfoPopover({
  label,
  panelLabel,
  triggerClassName,
  triggerContent,
  children,
}: {
  label: string;
  panelLabel: string;
  triggerClassName: string;
  triggerContent: ReactNode;
  children: ReactNode;
}) {
  const panelId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLSpanElement>(null);
  const leaveTimer = useRef<number | null>(null);
  const [mode, setMode] = useState<"closed" | "hover" | "pinned">("closed");
  const open = mode !== "closed";

  function stopTimer() {
    if (leaveTimer.current !== null) {
      window.clearTimeout(leaveTimer.current);
      leaveTimer.current = null;
    }
  }

  function leave() {
    stopTimer();
    leaveTimer.current = window.setTimeout(() => {
      leaveTimer.current = null;
      setMode((current) => (current === "hover" ? "closed" : current));
    }, hoverLeaveDelay);
  }

  useEffect(() => stopTimer, []);

  useLayoutEffect(() => {
    const button = trigger.current;
    const content = panel.current;
    if (!open || !button || !content) return;
    const place = () => positionPanel(button, content);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    const resize = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined;
    resize?.observe(content);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, children]);

  useEffect(() => {
    if (!open) return;
    function outside(event: MouseEvent) {
      const target = event.target;
      if (
        !(target instanceof Node) ||
        trigger.current?.contains(target) ||
        panel.current?.contains(target)
      )
        return;
      stopTimer();
      setMode("closed");
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (panel.current?.contains(document.activeElement))
        trigger.current?.focus({ preventScroll: true });
      stopTimer();
      setMode("closed");
    }
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  return (
    <span className="finance-info-popover">
      <IconButton
        ref={trigger}
        className={triggerClassName}
        label={label}
        aria-controls={panelId}
        aria-expanded={open}
        onMouseEnter={() => {
          stopTimer();
          setMode((current) => (current === "pinned" ? current : "hover"));
        }}
        onMouseLeave={leave}
        onClick={() => {
          stopTimer();
          setMode((current) => (current === "pinned" ? "closed" : "pinned"));
        }}
      >
        {triggerContent}
      </IconButton>
      {open && (
        <span
          ref={panel}
          id={panelId}
          className="finance-info-popover-panel"
          role="region"
          aria-label={panelLabel}
          tabIndex={0}
          onMouseEnter={stopTimer}
          onMouseLeave={leave}
        >
          {children}
        </span>
      )}
    </span>
  );
}
