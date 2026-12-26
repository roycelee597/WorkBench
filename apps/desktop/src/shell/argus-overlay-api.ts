import { invoke } from "@tauri-apps/api/core";

export type ArgusOverlayState =
  "unavailable" | "idle" | "starting" | "overlaid" | "hidden" | "recovery-required";

export type ArgusOverlayStatus = {
  state: ArgusOverlayState;
  message?: string;
  cropHeight?: number;
};

export type ArgusOverlayBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
};

function command(
  action: "status" | "start" | "update" | "stop" | "crop",
  args?: { bounds: ArgusOverlayBounds | null } | { height: number | null },
) {
  return invoke<ArgusOverlayStatus>(`plugin:argus-overlay|argus_overlay_${action}`, args);
}

export const argusOverlayApi = {
  status: () => command("status"),
  start: (bounds: ArgusOverlayBounds) => command("start", { bounds }),
  update: (bounds: ArgusOverlayBounds | null) => command("update", { bounds }),
  stop: () => command("stop"),
  crop: (height: number | null) => command("crop", { height }),
};
