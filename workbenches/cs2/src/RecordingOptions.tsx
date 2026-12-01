import { Button } from "@workbench/ui";
import {
  demoPlatforms,
  type DemoNaming,
  type PathRole,
  type SelectedPaths,
  type Settings,
  type SpaceCheck,
} from "./api";

function size(bytes: number) {
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

interface RecordingOptionsProps {
  paths: SelectedPaths;
  settings: Settings;
  naming: DemoNaming | null;
  busy: boolean;
  pickedCount: number;
  blocked: string | null;
  space: SpaceCheck | null;
  onPick: (role: PathRole, source?: "default") => void;
  onChange: (values: Partial<Settings>) => void;
  onNamingChange: (values: Partial<DemoNaming>) => void;
  onCheck: () => void;
  onRecord: () => void;
}

export function RecordingOptions({
  paths,
  settings,
  naming,
  busy,
  pickedCount,
  blocked,
  space,
  onPick,
  onChange,
  onNamingChange,
  onCheck,
  onRecord,
}: RecordingOptionsProps) {
  return (
    <section className="cs2-panel cs2-options" aria-labelledby="recording-options">
      <div className="cs2-section-heading">
        <h2 id="recording-options">录制选项</h2>
        <span className="cs2-quiet">1080p · 60 fps</span>
      </div>
      <fieldset disabled={busy} className="cs2-fields">
        <legend className="sr-only">画面与输出设置</legend>
        <label className="cs2-field">
          <span>画面比例</span>
          <select
            value={settings.aspect}
            onChange={(event) =>
              onChange({ aspect: event.currentTarget.value === "16:9" ? "16:9" : "4:3-stretched" })
            }
          >
            <option value="16:9">16:9</option>
            <option value="4:3-stretched">4:3 拉伸</option>
          </select>
        </label>
        <label className="cs2-check-row">
          <input
            type="checkbox"
            checked={settings.xray}
            onChange={(event) => onChange({ xray: event.currentTarget.checked })}
          />
          <span>显示 X 光轮廓</span>
        </label>
        <label className="cs2-check-row">
          <input
            type="checkbox"
            checked={settings.victimCompilation}
            onChange={(event) => onChange({ victimCompilation: event.currentTarget.checked })}
          />
          <span>录制受害者视角与合集</span>
        </label>
        {naming && (
          <>
            <label className="cs2-field">
              <span>平台</span>
              <select
                value={naming.platform}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  const platform = demoPlatforms.find((option) => option === value);
                  if (platform) onNamingChange({ platform });
                }}
              >
                {demoPlatforms.map((platform) => (
                  <option key={platform}>{platform}</option>
                ))}
              </select>
              <small className="cs2-quiet">自动识别，可修改</small>
            </label>
            <label className="cs2-field">
              <span>用于命名的时间</span>
              <input
                type="datetime-local"
                min="0001-01-01T00:00"
                max="9999-12-31T23:59"
                value={naming.matchTime.replace(/_(\d{2})(\d{2})$/u, "T$1:$2")}
                onChange={(event) =>
                  onNamingChange({
                    matchTime: event.currentTarget.value.replace("T", "_").replace(":", ""),
                    timeSource: null,
                  })
                }
              />
              <small className="cs2-quiet">
                {naming.timeSource === "match"
                  ? "比赛时间，可修改"
                  : naming.timeSource === "file"
                    ? "文件时间，可修改"
                    : "手动填写"}
              </small>
            </label>
          </>
        )}
        <div className="cs2-field">
          <div className="cs2-action-row">
            <span>成品目录</span>
            <Button size="sm" variant="outline" onClick={() => onPick("output")}>
              选择成品目录
            </Button>
          </div>
          <span className="cs2-path" title={paths.output?.path}>
            {paths.output?.path ?? paths.output?.name ?? "请选择视频保存位置"}
          </span>
        </div>
        <div className="cs2-field">
          <div className="cs2-action-row">
            <span>工作目录</span>
            <Button size="sm" variant="outline" onClick={() => onPick("work")}>
              选择工作目录
            </Button>
          </div>
          <span className="cs2-path" title={paths.work?.path}>
            {paths.work?.path ??
              paths.work?.name ??
              (paths.output ? "默认使用成品目录下的 .cs2-work" : "也可选用其他磁盘")}
          </span>
          {paths.output && (
            <Button
              size="sm"
              className="justify-self-start"
              variant="ghost"
              onClick={() => onPick("work", "default")}
            >
              确认默认工作目录
            </Button>
          )}
        </div>
        <details className="cs2-advanced">
          <summary>高级选项</summary>
          <label className="cs2-field">
            <span>受害者死亡后的秒数</span>
            <input
              type="number"
              min={0}
              step="any"
              value={settings.victimAfter}
              disabled={!settings.victimCompilation}
              onChange={(event) => onChange({ victimAfter: event.currentTarget.value })}
            />
            <small className="cs2-quiet">死亡前固定为 3 秒。</small>
          </label>
          <label className="cs2-check-row">
            <input
              type="checkbox"
              checked={settings.keepRaw}
              onChange={(event) => onChange({ keepRaw: event.currentTarget.checked })}
            />
            <span>保留原始 TGA / WAV</span>
          </label>
        </details>
      </fieldset>
      <div className="cs2-record-controls">
        <div className="cs2-action-row">
          <span className="cs2-quiet">已选 {pickedCount} 个高光</span>
          <Button variant="outline" size="sm" disabled={busy || !!blocked} onClick={onCheck}>
            检查磁盘空间
          </Button>
        </div>
        {space && (
          <div
            className={space.sufficient ? "cs2-space cs2-space-ready" : "cs2-space cs2-space-low"}
            role={space.sufficient ? "status" : "alert"}
          >
            <strong>{space.sufficient ? "磁盘空间充足" : "磁盘空间不足"}</strong>
            <ul>
              {space.volumes.map((volume) => (
                <li key={volume.label}>
                  <span className="cs2-volume">{volume.label}</span>
                  需要 {size(volume.requiredBytes)} · 可用 {size(volume.availableBytes)}
                  {volume.missingBytes > 0 && ` · 还差 ${size(volume.missingBytes)}`}
                </li>
              ))}
            </ul>
          </div>
        )}
        <Button disabled={busy || !!blocked || !space?.sufficient} onClick={onRecord}>
          开始录制
        </Button>
        {!busy && blocked && <p className="cs2-quiet">{blocked}</p>}
      </div>
    </section>
  );
}
