import { Button, EmptyState } from "@workbench/ui";
import type {
  BatchResult,
  ClipIdentity,
  OutputClip,
  OutputFile,
  RecordingBookmark,
  TaskState,
} from "./api";
import { hideShareCodes } from "./cs2-display";
import { WizardIcon } from "./WizardIcon";

const baseName = (path: string) => hideShareCodes(path.split(/[\\/]/).at(-1) || path);

function clipLabel(clip: ClipIdentity) {
  const view = clip.perspective === "victim" ? "受害者" : "玩家";
  const kill = clip.kill_index ? ` · 击杀 ${clip.kill_index}` : "";
  return clip.id
    ? `${view}高光 ${clip.id}${clip.round === undefined ? "" : ` · 回合 ${clip.round}`}${kill}`
    : `${view}合集`;
}

const crosshairSources = new Map([
  ["demo", "录像"],
  ["personal", "我的"],
  ["default", "默认"],
]);

function crosshairLabel(clip: OutputClip) {
  const source = crosshairSources.get(clip.crosshair_source ?? "");
  if (!source) return undefined;
  return `准星 ${source} · ${clip.crosshair_confirmed === true ? "已确认应用" : "未确认应用分享码"}`;
}

interface RecordingOutputsProps {
  recording: RecordingBookmark;
  status: TaskState["status"];
  result: BatchResult | null;
  busy: boolean;
  onOpen: (path?: string) => void;
}

export function RecordingOutputs({
  recording,
  status,
  result,
  busy,
  onOpen,
}: RecordingOutputsProps) {
  const output = (file: OutputFile, label: string, crosshair?: string) => (
    <li key={file.output} className="cs2-output-row">
      <div>
        <span className="cs2-output-label">{label}</span>
        <span className="cs2-path" title={baseName(file.output)}>
          {baseName(file.output)}
        </span>
        {crosshair && <span className="cs2-quiet">{crosshair}</span>}
      </div>
      <Button
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={() => onOpen(file.output)}
        aria-label={`用系统播放器打开 ${baseName(file.output)}`}
      >
        打开
      </Button>
    </li>
  );
  const failures = result?.failures ?? [];
  const uncompleted = result?.uncompleted ?? [];
  const published =
    result?.segments.filter(
      (clip) => recording.victimCompilation || clip.perspective !== "victim",
    ) ?? [];
  const player = result?.compilations.player;
  const victim = recording.victimCompilation ? result?.compilations.victim : undefined;
  return (
    <section className="cs2-result-step" aria-labelledby="recording-output">
      <header className="cs2-result-summary">
        <div>
          <h2 id="recording-output">
            {status === "succeeded"
              ? "录制成品"
              : status === "cancelled"
                ? "已取消录制"
                : "录制中断"}
          </h2>
          {result && (
            <p className="cs2-quiet">
              已发布 {result.segments.length} 个单段，失败 {failures.length} 项，未完成{" "}
              {uncompleted.length} 段。
            </p>
          )}
        </div>
        {result?.output_dir && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onOpen()}>
            打开输出文件夹
          </Button>
        )}
      </header>
      {result ? (
        <>
          {result.summary && (
            <p className="cs2-path cs2-quiet">汇总文件 {baseName(result.summary)}</p>
          )}
          {player || victim || published.length ? (
            <ul className="cs2-output-list" aria-label="成品列表">
              {player && output(player, "玩家高光合集")}
              {victim && output(victim, "受害者合集")}
              {published.map((clip) => output(clip, clipLabel(clip), crosshairLabel(clip)))}
            </ul>
          ) : (
            <EmptyState icon={<WizardIcon name="video" />} message="本次没有已发布的成品。" />
          )}
          {failures.length > 0 && (
            <section className="cs2-result-group" aria-labelledby="cs2-result-failures">
              <h3 id="cs2-result-failures">失败明细</h3>
              <ul>
                {failures.map((item, index) => (
                  <li key={index}>
                    {clipLabel(item)} · {hideShareCodes(item.message)}
                  </li>
                ))}
              </ul>
            </section>
          )}
          {uncompleted.length > 0 && (
            <section className="cs2-result-group" aria-labelledby="cs2-result-uncompleted">
              <h3 id="cs2-result-uncompleted">未完成的片段</h3>
              <p className="cs2-quiet">
                {status === "cancelled"
                  ? "录制被取消，以下片段尚未完成。"
                  : status === "failed"
                    ? "录制中断，以下片段尚未完成。"
                    : "引擎未返回这些片段的完成记录。"}
              </p>
              <ul>
                {uncompleted.map((clip, index) => (
                  <li key={index}>{clipLabel(clip)}</li>
                ))}
              </ul>
            </section>
          )}
        </>
      ) : (
        <EmptyState icon={<WizardIcon name="video" />} message="本次没有可用的中断汇总。" />
      )}
    </section>
  );
}
