import { useCallback, useRef, useState } from "react";
import { financeApi } from "./api";
import { FinanceBackfillDialog } from "./FinanceBackfillDialog";
import { FinanceSettings } from "./FinanceSettings";
import { FinanceWorkbench } from "./FinanceWorkbench";

export function FinanceModule({ api = financeApi }: { api?: typeof financeApi }) {
  const [settings, setSettings] = useState<false | "general" | "token">(() =>
    new URLSearchParams(window.location.hash.slice(1)).get("view") === "settings"
      ? "general"
      : false,
  );
  const focusOnReturn = useRef(false);
  const returnToDashboard = useCallback(() => {
    focusOnReturn.current = true;
    setSettings(false);
  }, []);
  const bindSettingsButton = useCallback((button: HTMLButtonElement | null) => {
    if (button && focusOnReturn.current) {
      focusOnReturn.current = false;
      button.focus({ preventScroll: true });
    }
  }, []);

  return (
    <>
      {settings ? (
        <FinanceSettings api={api} focusToken={settings === "token"} onBack={returnToDashboard} />
      ) : (
        <FinanceWorkbench
          api={api}
          settingsButton={bindSettingsButton}
          openSettings={(target) => setSettings(target ?? "general")}
        />
      )}
      <FinanceBackfillDialog />
    </>
  );
}
