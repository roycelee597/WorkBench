import { createRoot } from "react-dom/client";
import { connectFinanceModule } from "./api";
import { FinanceModule } from "./FinanceModule";
import "./finance.css";

const stop = connectFinanceModule();
window.addEventListener("pagehide", stop, { once: true });
createRoot(document.getElementById("root")!).render(<FinanceModule />);
