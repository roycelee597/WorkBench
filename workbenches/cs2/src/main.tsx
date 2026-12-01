import { createRoot } from "react-dom/client";
import { Cs2Workbench } from "./Cs2Workbench";
import { connectCs2Module } from "./api";
import "./cs2.css";

const unsubscribe = connectCs2Module();
window.addEventListener("pagehide", unsubscribe, { once: true });
createRoot(document.getElementById("root")!).render(<Cs2Workbench />);
