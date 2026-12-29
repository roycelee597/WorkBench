import { useEffect, useState, type ReactNode } from "react";
import type { ProgramMetadataItem, ProgramMetadataSource } from "./api";
import { ProgramCache, ProgramCacheContext } from "./program-cache";

export function ProgramMetadataProvider({
  source,
  active = true,
  children,
}: {
  source: ProgramMetadataSource;
  active?: boolean;
  children: ReactNode;
}) {
  const [cache] = useState(() => new ProgramCache(source));
  useEffect(() => {
    cache.configure(source, active);
    return () => cache.configure(source, false);
  }, [cache, source, active]);
  return <ProgramCacheContext.Provider value={cache}>{children}</ProgramCacheContext.Provider>;
}

const pngData = /^[a-z\d+/]+={0,2}$/i;

export function ProgramIcon({
  info,
  fallback = "application",
}: {
  info?: ProgramMetadataItem | undefined;
  fallback?: "service" | "kernel" | "application";
}) {
  const png = info?.png;
  if (png && png.length <= 10000 && png.startsWith("iVBORw0KGgo") && pngData.test(png)) {
    return (
      <img
        alt=""
        draggable={false}
        className="monitor-program-icon"
        src={`data:image/png;base64,${png}`}
      />
    );
  }
  return (
    <svg
      className="monitor-program-icon monitor-program-icon--fallback"
      data-kind={fallback}
      viewBox="0 0 20 20"
      aria-hidden="true"
      fill="none"
    >
      {fallback === "service" ? (
        <path
          d="M10 2.8 16.5 6v8L10 17.2 3.5 14V6L10 2.8Zm0 5.2v4m-2-2h4"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      ) : fallback === "kernel" ? (
        <path
          d="m10 3 7 7-7 7-7-7 7-7Zm0 4.5 2.5 2.5-2.5 2.5L7.5 10 10 7.5Z"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <rect
            x="3.2"
            y="4"
            width="13.6"
            height="12"
            rx="2"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <path
            d="M3.8 8h12.4m-9.6 3.4h3.1"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}
