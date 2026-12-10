import { Button } from "@workbench/ui";
import { useState } from "react";
import {
  demoPlatforms,
  normalizeCrosshairCode,
  type DemoNaming,
  type PathRole,
  type RecordingContent,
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
  content: RecordingContent;
  naming: DemoNaming | null;
  busy: boolean;
  pickedCount: number;
  blocked: string | null;
  space: SpaceCheck | null;
  crosshairSaved: boolean;
  onPick: (role: PathRole, source?: "default") => void;
  onChange: (values: Partial<Settings>) => void;
  onContentChange: (value: RecordingContent) => void;
  onCrosshairSave: (code: string | null) => Promise<void>;
  onNamingChange: (values: Partial<DemoNaming>) => void;
  onCheck: () => void;
  onRecord: () => void;
}

const recordingOptions = [
  { key: "highlights", label: "录制高光" },
  { key: "snipers", label: "全部狙杀" },
  { key: "kills", label: "全部击杀" },
] as const;

export function RecordingOptions({
  paths,
  settings,
  content,
  naming,
  busy,
  pickedCount,
  blocked,
  space,
  crosshairSaved,
  onPick,
  onChange,
  onContentChange,
  onCrosshairSave,
  onNamingChange,
  onCheck,
  onRecord,
}: RecordingOptionsProps) {
  const [crosshairDraft, setCrosshairDraft] = useState("");
  const [savingCrosshair, setSavingCrosshair] = useState(false);
  const [crosshairSaveFailed, setCrosshairSaveFailed] = useState(false);
  const validCrosshair = normalizeCrosshairCode(crosshairDraft);
  const invalidCrosshair = crosshairDraft.trim() !== "" && validCrosshair === null;
  const pickedNoun = content.highlights && !content.snipers && !content.kills ? "高光" : "片段";

  async function saveCrosshair(code: string | null) {
    setSavingCrosshair(true);
    setCrosshairSaveFailed(false);
    try {
      await onCrosshairSave(code);
      setCrosshairDraft("");
    } catch {
      setCrosshairSaveFailed(true);
    } finally {
      setSavingCrosshair(false);
    }
  }

  return (
    <section className="cs2-panel cs2-options" aria-labelledby="recording-options">
      <div className="cs2-section-heading">
        <h2 id="recording-options">录制选项</h2>
        <span className="cs2-quiet">1080p · 60 fps</span>
      </div>
      <fieldset disabled={busy} className="cs2-fields">
        <legend className="sr-only">画面与输出设置</legend>
        <div className="cs2-field" role="group" aria-label="录制内容">
          {recordingOptions.map(({ key, label }) => (
            <label className="cs2-check-row" key={key}>
              <input
                type="checkbox"
                checked={content[key]}
                onChange={(event) =>
                  onContentChange({ ...content, [key]: event.currentTarget.checked })
                }
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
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
            checked={settings.hideAllUi}
            onChange={(event) => onChange({ hideAllUi: event.currentTarget.checked })}
          />
          <span>去掉所有界面（只保留准星）</span>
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
                  : naming.timeSource === "archive"
                    ? "压缩包时间，可修改"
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
          <div className="cs2-field">
            <label className="cs2-field">
              <span>我的准星分享码</span>
              <input
                type="password"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                maxLength={64}
                value={crosshairDraft}
                disabled={savingCrosshair}
                aria-describedby="cs2-crosshair-help"
                aria-invalid={invalidCrosshair || undefined}
                onChange={(event) => {
                  setCrosshairDraft(event.currentTarget.value);
                  setCrosshairSaveFailed(false);
                }}
              />
            </label>
            <small
              id="cs2-crosshair-help"
              className={invalidCrosshair ? "cs2-problem" : "cs2-quiet"}
            >
              {invalidCrosshair
                ? "分享码格式不正确。请检查 CSGO- 开头的旧格式，或 CS 开头的新格式。"
                : "保存后，仅在录像准星缺失或应用失败时使用。"}
            </small>
            <div className="cs2-button-group">
              <Button
                size="sm"
                variant="outline"
                disabled={!validCrosshair || savingCrosshair}
                onClick={() => {
                  if (validCrosshair) void saveCrosshair(validCrosshair);
                }}
              >
                保存分享码
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={savingCrosshair || (!crosshairSaved && !crosshairDraft)}
                onClick={() => void saveCrosshair(null)}
              >
                清除分享码
              </Button>
            </div>
            <small className="cs2-quiet" role="status">
              {crosshairSaved ? "已保存我的准星" : "未设置备用准星"}
            </small>
            {crosshairSaveFailed && (
              <small className="cs2-problem" role="alert">
                未能保存准星设置，请重试。
              </small>
            )}
          </div>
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
          <span className="cs2-quiet">
            已选 {pickedCount} 个{pickedNoun}
          </span>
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
        <Button
          disabled={busy || savingCrosshair || !!blocked || !space?.sufficient}
          onClick={onRecord}
        >
          开始录制
        </Button>
        {!busy && blocked && <p className="cs2-quiet">{blocked}</p>}
      </div>
    </section>
  );
}
