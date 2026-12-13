import { IconButton, Tooltip } from "@workbench/ui";
import { WizardIcon } from "./WizardIcon";

export const wizardSteps = ["导入", "选择", "录制", "结果"] as const;
export type WizardStep = 0 | 1 | 2 | 3;

export function WizardStepper({
  step,
  reached,
  locked,
  onStep,
  onSettings,
}: {
  step: WizardStep;
  reached: WizardStep;
  locked: boolean;
  onStep: (step: WizardStep) => void;
  onSettings: () => void;
}) {
  return (
    <header className="cs2-toolbar">
      <nav className="cs2-stepper" aria-label="录制步骤">
        <ol>
          {wizardSteps.map((name, index) => (
            <li key={name}>
              <button
                type="button"
                aria-current={index === step ? "step" : undefined}
                data-complete={index < reached ? "" : undefined}
                disabled={locked || index > reached}
                onClick={() => onStep(index as WizardStep)}
              >
                <span className="cs2-step-number" aria-hidden="true">
                  {index + 1}
                </span>
                {name}
              </button>
            </li>
          ))}
        </ol>
      </nav>
      <Tooltip content="设置" side="bottom">
        <IconButton label="设置" disabled={locked} onClick={onSettings}>
          <WizardIcon name="settings" />
        </IconButton>
      </Tooltip>
    </header>
  );
}
