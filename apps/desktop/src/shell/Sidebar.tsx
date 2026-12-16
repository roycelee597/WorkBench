import type { ReactNode } from "react";
import { AppIcon, Badge, IconButton, Tooltip, cn } from "@workbench/ui";

const toggleIcons = {
  collapse: <path d="M9 4H4v16h16V4H9Zm0 0v16m7-11-3 3 3 3" />,
  expand: <path d="M9 4H4v16h16V4H9Zm0 0v16m4-11 3 3-3 3" />,
};

function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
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
      {collapsed ? toggleIcons.expand : toggleIcons.collapse}
    </svg>
  );
}

export interface SidebarItem {
  id: string;
  label: string;
  icon?: string | undefined;
  accent?: string | undefined;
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
      <AppIcon icon={item.icon} accent={item.accent} />
      <span className="sidebar-copy sidebar-link-copy" aria-hidden={collapsed}>
        <span className="sidebar-label">{item.label}</span>
        {Boolean(item.count) && (
          <Badge variant="muted" aria-hidden="true">
            {item.count}
          </Badge>
        )}
      </span>
    </button>
  );
  return (
    <Tooltip
      content={collapsed ? item.label : <span className="sidebar-tooltip-placeholder" />}
      side="right"
    >
      {item.disabled ? <span className="sidebar-tip-anchor">{control}</span> : control}
    </Tooltip>
  );
}

export function Sidebar({
  collapsed,
  ready = true,
  motion = true,
  toggleDisabled,
  onToggle,
  workspaces,
  utilities,
}: {
  collapsed: boolean;
  ready?: boolean;
  motion?: boolean;
  toggleDisabled: boolean;
  onToggle: () => void;
  workspaces: SidebarItem[];
  utilities: SidebarItem[];
}) {
  const label = collapsed ? "展开侧栏" : "收起侧栏";
  const renderItems = (items: SidebarItem[]): ReactNode =>
    items.map((item) => <SidebarLink key={item.id} item={item} collapsed={collapsed} />);
  return (
    <aside
      className="app-sidebar"
      aria-label="工作台切换栏"
      data-collapsed={collapsed}
      data-ready={ready}
      data-motion={motion}
    >
      <div className="brand">
        <span className="brand-mark" aria-label={collapsed ? "WorkBench" : undefined}>
          W
        </span>
        <strong className="sidebar-copy" aria-hidden={collapsed}>
          WorkBench
        </strong>
      </div>
      <p className="sidebar-copy sidebar-section-title" aria-hidden={collapsed}>
        工作空间
      </p>
      <nav className="sidebar-workspaces" aria-label="工作台">
        {renderItems(workspaces)}
      </nav>
      <div className="sidebar-bottom">
        <nav aria-label="工作台工具">{renderItems(utilities)}</nav>
        <div className="sidebar-footer">
          <Tooltip content={label} side="right">
            <IconButton
              label={label}
              variant="ghost"
              disabled={toggleDisabled}
              data-sidebar-toggle=""
              aria-expanded={!collapsed}
              onClick={onToggle}
            >
              <SidebarToggleIcon collapsed={collapsed} />
            </IconButton>
          </Tooltip>
          <p className="sidebar-copy" aria-hidden={collapsed}>
            专注当下，慢慢来。
          </p>
        </div>
      </div>
    </aside>
  );
}
