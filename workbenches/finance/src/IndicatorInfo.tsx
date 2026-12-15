import { IconButton } from "@workbench/ui";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./indicator-info.css";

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

export function IndicatorInfo({ text }: { text: string }) {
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
  }, [open, text]);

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
    <span className="finance-indicator-info">
      <IconButton
        ref={trigger}
        className="finance-indicator-info-trigger"
        label="指标说明"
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
        <span aria-hidden="true">ⓘ</span>
      </IconButton>
      {open && (
        <span
          ref={panel}
          id={panelId}
          className="finance-indicator-info-panel"
          role="region"
          aria-label="指标说明全文"
          tabIndex={0}
          onMouseEnter={stopTimer}
          onMouseLeave={leave}
        >
          {text
            .split("\n")
            .filter((line) => line.trim())
            .map((line, index) => (
              <span key={index} className="finance-indicator-info-line">
                {line
                  .split(/(\*\*[^*]+\*\*)/)
                  .map((part, offset) =>
                    part.startsWith("**") && part.endsWith("**") ? (
                      <strong key={offset}>{part.slice(2, -2)}</strong>
                    ) : (
                      part
                    ),
                  )}
              </span>
            ))}
        </span>
      )}
    </span>
  );
}
