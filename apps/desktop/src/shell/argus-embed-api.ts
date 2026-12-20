import { invoke } from "@tauri-apps/api/core";

export type ArgusEmbedState =
  "unavailable" | "idle" | "starting" | "embedded" | "hidden" | "recovery-required";

export type ArgusEmbedStatus = { state: ArgusEmbedState; message?: string };

export type ArgusEmbedBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  scale: number;
};

function command(
  action: "status" | "start" | "update" | "stop",
  args?: { bounds: ArgusEmbedBounds | null },
) {
  return invoke<ArgusEmbedStatus>(`plugin:argus-embed|argus_embed_${action}`, args);
}

export const argusEmbedApi = {
  status: () => command("status"),
  start: (bounds: ArgusEmbedBounds) => command("start", { bounds }),
  update: (bounds: ArgusEmbedBounds | null) => command("update", { bounds }),
  stop: () => command("stop"),
};
