import { useEffect, useState } from "react";
import type { TaskState } from "./api";
import { conciseDuration, hideShareCodes } from "./cs2-display";
import { WizardIcon } from "./WizardIcon";

export function RecordingProgress({
  progress,
  stage,
  startedAt,
}: {
  progress: TaskState["progress"];
  stage: string | undefined;
  startedAt: number | null;
}) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (startedAt === null) return;
    const timer = window.setInterval(() => setElapsed((Date.now() - startedAt) / 1000), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  const done = Math.max(0, progress?.done ?? 0);
  const total = progress?.total ?? 0;
  const rawText = progress?.message ?? progress?.current;
  const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : null;
  const count =
    total > 1 && progress?.stage !== "batch-compose"
      ? "第 " + Math.min(done + 1, total) + " / " + total + " 段"
      : done + " / " + total;
  return (
    <section className="cs2-record-progress" aria-labelledby="cs2-progress-title">
      <span className="cs2-dropzone-icon">
        <WizardIcon name="video" size={22} />
      </span>
      <div className="cs2-progress-copy">
        <h2 id="cs2-progress-title">正在录制</h2>
        <p className="cs2-quiet">{stage ?? "正在准备，请稍候。"}</p>
      </div>
      <div className="cs2-progress-metrics">
        <span>{total > 0 ? count : "等待引擎返回进度"}</span>
        {percent !== null && <strong>{percent}%</strong>}
      </div>
      <progress
        className="cs2-progress-bar"
        aria-label="任务完成进度"
        max={total > 0 ? total : 1}
        {...(total > 0 ? { value: Math.min(done, total) } : {})}
      />
      <div className="cs2-progress-metrics" aria-live="polite">
        {typeof rawText === "string" && <span>{hideShareCodes(rawText)}</span>}
        {startedAt !== null && <span>已用 {conciseDuration(elapsed)}</span>}
      </div>
    </section>
  );
}
