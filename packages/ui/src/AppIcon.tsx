import { useEffect } from "react";
import { appIconAccents, appIconGlyphs } from "./app-icon-options";

type AppearanceField = "icon" | "accent";
type AppIconProps = {
  icon?: string | undefined;
  accent?: string | undefined;
};

const warnedFields = new Set<AppearanceField>();

function warnUnknown(field: AppearanceField) {
  if (warnedFields.has(field)) return;
  warnedFields.add(field);
  console.warn(`模块清单中的 ${field} 不在宿主白名单内，已使用默认值。`);
}

export function AppIcon({ icon, accent }: AppIconProps) {
  const iconName =
    icon !== undefined && Object.hasOwn(appIconGlyphs, icon)
      ? (icon as keyof typeof appIconGlyphs)
      : "layout-grid";
  const accentName = appIconAccents.find((allowed) => accent === allowed) ?? "blue";
  const unknownIcon = icon !== undefined && icon !== iconName;
  const unknownAccent = accent !== undefined && accent !== accentName;

  useEffect(() => {
    if (!(import.meta as { env?: { DEV?: boolean } }).env?.DEV) return;
    if (unknownIcon) warnUnknown("icon");
    if (unknownAccent) warnUnknown("accent");
  }, [unknownAccent, unknownIcon]);

  const Glyph = appIconGlyphs[iconName];
  return (
    <span
      className="app-icon"
      data-slot="app-icon"
      data-icon={iconName}
      data-accent={accentName}
      aria-hidden="true"
      style={{
        color: `var(--app-icon-${accentName}-foreground)`,
        backgroundColor: `var(--app-icon-${accentName}-subtle)`,
      }}
    >
      <Glyph size={16} focusable="false" aria-hidden="true" />
    </span>
  );
}
