import { createRoot } from "react-dom/client";
import { ArgusWorkbench } from "./ArgusWorkbench";
import { connectArgusTheme } from "./api";
import "./argus.css";

const container = document.getElementById("root");
if (container) {
  const disconnect = connectArgusTheme();
  const root = createRoot(container);
  root.render(<ArgusWorkbench />);
  window.addEventListener(
    "pagehide",
    () => {
      root.unmount();
      disconnect();
    },
    { once: true },
  );
}
