import { Button, Select, SettingsRow, Switch, Spinner } from "@workbench/ui";
import type { SelectedPath, Settings, SpaceCheck } from "./api";
import { hideShareCodes } from "./cs2-display";
import { WizardIcon } from "./WizardIcon";

const aspectChoices = [
  { value: "16:9", label: "16:9" },
  { value: "4:3-stretched", label: "4:3 拉伸" },
] as const;
const switches = [
  { key: "xray", label: "显示 X 光轮廓" },
  { key: "hideAllUi", label: "去掉所有界面（只保留准星）" },
  { key: "victimCompilation", label: "录制受害者视角与合集" },
] as const;

export type RecordingBlocker = {
  message: string;
  destination: "select" | "environment" | "output" | "advanced";
};

export function RecordingOptions({
  settings,
  output,
  busy,
  preflighting,
  blocked,
  onChange,
  onResolve,
}: {
  settings: Settings;
  output: SelectedPath | undefined;
  busy: boolean;
  preflighting: boolean;
  blocked: RecordingBlocker | null;
  onChange: (patch: Partial<Settings>) => void;
  onResolve: (destination: RecordingBlocker["destination"]) => void;
}) {
  return (
    <section className="cs2-record-step" aria-labelledby="cs2-record-title">
      <h2 id="cs2-record-title">录制选项</h2>
      <div className="cs2-record-options">
        <SettingsRow
          title="画面比例"
          trailing={
            <Select
              aria-label="画面比例"
              options={aspectChoices}
              value={settings.aspect}
              disabled={busy}
              onValueChange={(value) =>
                onChange({ aspect: value === "16:9" ? "16:9" : "4:3-stretched" })
              }
            />
          }
        />
        {switches.map(({ key, label }) => (
          <SettingsRow
            key={key}
            title={label}
            trailing={
              <Switch
                aria-label={label}
                checked={settings[key]}
                disabled={busy}
                onCheckedChange={(checked) => onChange({ [key]: checked })}
              />
            }
          />
        ))}
      </div>
      <p className="cs2-record-output cs2-quiet">
        输出位置：{hideShareCodes(output?.path ?? output?.name ?? "未设置")} · 1080p · 60fps
      </p>
      {preflighting && (
        <p className="cs2-import-status" role="status">
          <Spinner aria-hidden="true" />
          正在检查磁盘空间…
        </p>
      )}
      {blocked && (
        <div className="cs2-inline-alert">
          <WizardIcon name="alert" />
          <p>{blocked.message}</p>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onResolve(blocked.destination)}
          >
            {blocked.destination === "select" ? "返回选择" : "去设置"}
          </Button>
        </div>
      )}
    </section>
  );
}

function diskSize(bytes: number) {
  return (bytes / 1_000_000_000).toFixed(2) + " GB";
}

export function DiskSpaceDetails({ volumes }: SpaceCheck) {
  return (
    <ul className="cs2-disk-volumes">
      {volumes.map(({ label, requiredBytes, availableBytes, missingBytes }) => (
        <li key={label}>
          <strong>{hideShareCodes(label)}</strong>
          <span>
            需要 {diskSize(requiredBytes)} · 可用 {diskSize(availableBytes)}
          </span>
          {missingBytes > 0 && <span>还差 {diskSize(missingBytes)}</span>}
        </li>
      ))}
    </ul>
  );
}
