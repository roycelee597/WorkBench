import { Button } from "@workbench/ui";
import type {
  BatchResult,
  ClipIdentity,
  OutputClip,
  OutputFile,
  RecordingBookmark,
  TaskState,
} from "./api";

const baseName = (path: string) => path.split(/[\\/]/).at(-1) || path;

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
        <span className="cs2-path" title={file.output}>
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
  return (
    <section className="cs2-panel" aria-labelledby="recording-output">
      <div className="cs2-section-heading">
        <h2 id="recording-output">
          {status === "succeeded" ? "录制成品" : status === "cancelled" ? "已取消录制" : "录制中断"}
        </h2>
        {result?.output_dir && (
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onOpen()}>
            打开输出文件夹
          </Button>
        )}
      </div>
      {result ? (
        <>
          <p className="cs2-quiet">
            已发布 {result.segments.length} 个单段，失败 {failures.length} 项，未完成{" "}
            {uncompleted.length} 段。
          </p>
          {result.summary && (
            <p className="cs2-path" title={result.summary}>
              汇总文件 {result.summary}
            </p>
          )}
          <ul className="cs2-output-list">
            {result.compilations.player && output(result.compilations.player, "玩家高光合集")}
            {recording.victimCompilation &&
              result.compilations.victim &&
              output(result.compilations.victim, "受害者合集")}
            {result.segments
              .filter((clip) => recording.victimCompilation || clip.perspective !== "victim")
              .map((clip) => output(clip, clipLabel(clip), crosshairLabel(clip)))}
          </ul>
          {failures.length > 0 && (
            <details className="cs2-output-details" open={status !== "succeeded"}>
              <summary>失败明细</summary>
              <ul>
                {failures.map((item, index) => (
                  <li key={index}>
                    {clipLabel(item)} · {item.message}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {uncompleted.length > 0 && (
            <details className="cs2-output-details" open>
              <summary>未完成的片段</summary>
              <ul>
                {uncompleted.map((clip, index) => (
                  <li key={index}>{clipLabel(clip)}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p className="cs2-quiet">本次没有可用的中断汇总。</p>
      )}
    </section>
  );
}
