import { X } from "lucide-react";
import { Button } from "@workbench/ui";
import type { ProcessDetail, ProcessRow } from "./monitor-data";
import {
  benchmarkTone,
  dateText,
  memorySize,
  numberText,
  percent,
  processKey,
  rate,
} from "./readings";
import type { LiveSample, Parameter, Reading } from "./readings";
import { LiveTrendChart } from "./LiveTrendChart";
import { EmptyView, Parameters } from "./ViewParts";

export type ProcessDetailStatus = "loading" | "missing" | "error" | "ready";

interface ProcessDetailCardProps {
  pid: number | null;
  detail?: ProcessDetail | undefined;
  summary?: ProcessRow | undefined;
  samples?: readonly LiveSample[] | undefined;
  status?: ProcessDetailStatus;
  onClose?: () => void;
  onRetry?: () => void;
}

export function ProcessDetailCard({
  pid,
  detail,
  summary,
  samples,
  status,
  onClose,
  onRetry,
}: ProcessDetailCardProps) {
  const numberOrEmpty = (value: Reading, format = numberText) =>
    value == null ? undefined : format(value);
  const name = detail?.name ?? summary?.name;
  const cpu = detail?.cpuPercent ?? summary?.cpuPercent;
  const memory = detail?.privateMemoryMiB ?? summary?.memoryMiB;
  const key = pid == null ? "" : processKey(pid, detail?.startedAt ?? summary?.startedAt);
  const parameters: Parameter[] = [
    ["PID", pid?.toString()],
    ["启动时间", dateText(detail?.startedAt ?? summary?.startedAt)],
    ["程序路径", detail?.path || "—"],
    ["用户", detail?.user || "—"],
    [
      "父进程",
      detail?.parent
        ? `${detail.parent.name}${detail.parent.pid == null ? "" : ` · ${detail.parent.pid}`}`
        : ((detail?.parentPid ?? summary?.parentPid)?.toString() ?? "—"),
    ],
    [
      "子进程",
      detail?.children?.count == null
        ? undefined
        : `${detail.children.count} 个${detail.children.names?.length ? ` · ${detail.children.names.join("、")}` : ""}`,
    ],
    ["优先级", numberOrEmpty(detail?.basePriority)],
    ["线程数", numberText(detail?.threads)],
    ["句柄数", numberText(detail?.handles)],
    ["I/O 读取（含非磁盘）", numberOrEmpty(detail?.ioReadKiBps, rate)],
    ["I/O 写入（含非磁盘）", numberOrEmpty(detail?.ioWriteKiBps, rate)],
    ["GPU", percent(detail?.gpuPercent ?? summary?.gpuPercent)],
    ["GPU 引擎", detail?.gpuEngine ?? undefined],
    ["专用显存", numberOrEmpty(detail?.gpuDedicatedMiB ?? summary?.gpuMemoryMiB, memorySize)],
    ["共享显存", numberOrEmpty(detail?.gpuSharedMiB, memorySize)],
  ];
  return (
    <aside className="monitor-panel monitor-process-detail" aria-label="进程详情">
      <header className="monitor-panel__header">
        <h2>进程详情</h2>
        {onClose && (
          <Button variant="ghost" size="icon" aria-label="关闭进程详情" onClick={onClose}>
            <X size={15} aria-hidden />
          </Button>
        )}
      </header>
      {pid === null ? (
        <EmptyView>选择一个进程查看详情。</EmptyView>
      ) : status === "loading" ? (
        <div role="status">
          <EmptyView>正在读取进程详情…</EmptyView>
        </div>
      ) : status === "error" ? (
        <div role="alert" className="monitor-process-detail__error">
          <EmptyView>暂时无法读取进程详情。</EmptyView>
          <Button variant="outline" size="sm" onClick={onRetry}>
            重试进程详情
          </Button>
        </div>
      ) : name ? (
        <div className="monitor-process-detail__content">
          <div className="monitor-process-name">
            <strong>{name}</strong>
            {detail?.description && detail.description !== name && (
              <span>{detail.description}</span>
            )}
          </div>
          <div className="monitor-process-detail__charts">
            <div>
              <span>
                CPU <b>{percent(cpu)}</b>
              </span>
              {samples && (
                <LiveTrendChart
                  label="进程 CPU 最近曲线"
                  samples={samples}
                  reading={`${key}/cpu`}
                  tone={benchmarkTone.cpu}
                  maximum={100}
                  mini
                />
              )}
            </div>
            <div>
              <span>
                内存 <b>{memorySize(memory)}</b>
              </span>
              {samples && (
                <LiveTrendChart
                  label="进程内存最近曲线"
                  samples={samples}
                  reading={`${key}/memory`}
                  tone={benchmarkTone.memory}
                  mini
                />
              )}
            </div>
          </div>
          <Parameters items={parameters} />
        </div>
      ) : (
        <EmptyView>所选进程暂无详情，可能已退出。</EmptyView>
      )}
    </aside>
  );
}
