import type { ReactNode } from "react";
import { Badge, IconButton, Tooltip, cn } from "@workbench/ui";

const icons = {
  workspace: <path d="M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z" />,
  ai: <path d="M12 2.5 14.6 9.4 21.5 12 14.6 14.6 12 21.5 9.4 14.6 2.5 12 9.4 9.4z" />,
  settings: (
    <>
      <path d="m9.5 3-.7 2.2-2 .9-2.1-.5-2 3.5 1.5 1.7v2.4l-1.5 1.7 2 3.5 2.1-.5 2 .9.7 2.2h4.1l.7-2.2 2-.9 2.1.5 2-3.5-1.5-1.7v-2.4l1.5-1.7-2-3.5-2.1.5-2-.9-.7-2.2z" />
      <circle cx="11.5" cy="12" r="3" />
    </>
  ),
  trash: <path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7" />,
  collapse: <path d="M9 4H4v16h16V4H9Zm0 0v16m7-11-3 3 3 3" />,
  expand: <path d="M9 4H4v16h16V4H9Zm0 0v16m4-11 3 3-3 3" />,
};

export type NavIconName = keyof typeof icons;

function NavIcon({ name }: { name: NavIconName }) {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {icons[name]}
    </svg>
  );
}

export interface SidebarItem {
  id: string;
  label: string;
  icon: NavIconName;
  selected: boolean;
  disabled: boolean;
  onClick: () => void;
  count?: number;
}

function SidebarLink({ item, collapsed }: { item: SidebarItem; collapsed: boolean }) {
  const control = (
    <button
      type="button"
      className={cn("sidebar-link", item.selected && "selected")}
      aria-label={item.label}
      aria-current={item.selected ? "page" : undefined}
      disabled={item.disabled}
      onClick={item.onClick}
    >
      <NavIcon name={item.icon} />
      {!collapsed && <span className="sidebar-label">{item.label}</span>}
      {!collapsed && Boolean(item.count) && (
        <Badge variant="muted" aria-hidden="true">
          {item.count}
        </Badge>
      )}
    </button>
  );
  if (!collapsed) return control;
  return (
    <Tooltip content={item.label} side="right">
      {item.disabled ? <span className="sidebar-tip-anchor">{control}</span> : control}
    </Tooltip>
  );
}

export function Sidebar({
  collapsed,
  toggleDisabled,
  onToggle,
  workspaces,
  utilities,
}: {
  collapsed: boolean;
  toggleDisabled: boolean;
  onToggle: () => void;
  workspaces: SidebarItem[];
  utilities: SidebarItem[];
}) {
  const label = collapsed ? "展开侧栏" : "收起侧栏";
  const renderItems = (items: SidebarItem[]): ReactNode =>
    items.map((item) => <SidebarLink key={item.id} item={item} collapsed={collapsed} />);
  return (
    <aside className="app-sidebar" aria-label="工作台切换栏" data-collapsed={collapsed}>
      <div className="brand">
        <span className="brand-mark" aria-label={collapsed ? "WorkBench" : undefined}>
          W
        </span>
        {!collapsed && <strong>WorkBench</strong>}
      </div>
      {!collapsed && <p className="sidebar-section-title">工作空间</p>}
      <nav className="sidebar-workspaces" aria-label="工作台">
        {renderItems(workspaces)}
      </nav>
      <div className="sidebar-bottom">
        <nav aria-label="工作台工具">{renderItems(utilities)}</nav>
        <div className="sidebar-footer">
          {!collapsed && <p>专注当下，慢慢来。</p>}
          <Tooltip content={label} side="right">
            <IconButton
              label={label}
              variant="ghost"
              disabled={toggleDisabled}
              aria-expanded={!collapsed}
              onClick={onToggle}
            >
              <NavIcon name={collapsed ? "expand" : "collapse"} />
            </IconButton>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
}
