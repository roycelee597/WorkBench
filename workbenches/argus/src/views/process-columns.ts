import type { ProgramMetadataItem } from "../api";
import type { MonitorOptions, ProcessColumn, ProcessRow } from "./monitor-data";
import { categoryLabels, processCategory } from "./process-list";
import type { ProcessApplication } from "./process-list";
import { dateText, memorySize, numberText, percent, rate } from "./readings";

export type ProcessTableRow = ProcessRow | ProcessApplication;

export function processRepresentative(row: ProcessTableRow): ProcessRow {
  return "representative" in row ? row.representative : row;
}

interface ColumnContext {
  nameOf: (row: ProcessRow) => string;
  infoFor: (row: ProcessRow) => ProgramMetadataItem | undefined;
  sampledAt: number;
}

type CellValue = number | string | null | undefined;

interface ProcessColumnDefinition {
  key: ProcessColumn;
  label: string;
  width: number;
  value: (row: ProcessTableRow, context: ColumnContext) => CellValue;
  format?: (value: number) => string;
  ascending?: boolean;
}

function timestamp(row: ProcessTableRow) {
  const time = Date.parse(processRepresentative(row).startedAt ?? "");
  return Number.isFinite(time) ? time : undefined;
}

function duration(seconds: number) {
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return days > 0
    ? `${days} 天 ${hours} 小时`
    : hours > 0
      ? `${hours} 小时 ${minutes} 分`
      : minutes > 0
        ? `${minutes} 分 ${seconds % 60} 秒`
        : `${seconds} 秒`;
}

const plainNumber = (value: number) => value.toString();

export const processColumns: readonly ProcessColumnDefinition[] = [
  {
    key: "name",
    label: "名称",
    width: 148,
    value: (row, context) => context.nameOf(processRepresentative(row)),
    ascending: true,
  },
  {
    key: "pid",
    label: "PID",
    width: 49,
    value: (row) => row.pid,
    format: plainNumber,
    ascending: true,
  },
  { key: "cpu", label: "CPU", width: 51, value: (row) => row.cpuPercent, format: percent },
  { key: "memory", label: "内存", width: 65, value: (row) => row.memoryMiB, format: memorySize },
  {
    key: "diskRead",
    label: "磁盘读取",
    width: 65,
    value: (row) => row.diskReadKiBps,
    format: rate,
  },
  {
    key: "diskWrite",
    label: "磁盘写入",
    width: 65,
    value: (row) => row.diskWriteKiBps,
    format: rate,
  },
  {
    key: "io",
    label: "I/O",
    width: 59,
    value: (row) => row.ioBytesPerSecond,
    format: (bytes) => (bytes > 0 && bytes < 1024 ? numberText(bytes, " B/s") : rate(bytes / 1024)),
  },
  { key: "gpu", label: "GPU", width: 49, value: (row) => row.gpuPercent, format: percent },
  { key: "network", label: "网络", width: 59, value: (row) => row.networkKiBps, format: rate },
  { key: "threads", label: "线程", width: 49, value: (row) => row.threadCount },
  { key: "handles", label: "句柄", width: 55, value: (row) => row.handleCount },
  {
    key: "type",
    label: "类型",
    width: 110,
    value: (row) => categoryLabels[processCategory(row)],
    ascending: true,
  },
  { key: "imageName", label: "映像名称", width: 152, value: (row) => row.name, ascending: true },
  {
    key: "parentPid",
    label: "父进程 ID",
    width: 92,
    value: (row) => processRepresentative(row).parentPid,
    format: plainNumber,
    ascending: true,
  },
  {
    key: "description",
    label: "描述",
    width: 155,
    value: (row, context) =>
      context.infoFor(processRepresentative(row))?.description ??
      processRepresentative(row).description,
    ascending: true,
  },
  {
    key: "companyName",
    label: "公司名称",
    width: 144,
    value: (row, context) => context.infoFor(processRepresentative(row))?.publisher,
    ascending: true,
  },
  {
    key: "fileVersion",
    label: "文件版本",
    width: 100,
    value: (row, context) => context.infoFor(processRepresentative(row))?.fileVersion,
    ascending: true,
  },
  {
    key: "imagePath",
    label: "映像路径",
    width: 224,
    value: (row, context) => context.infoFor(processRepresentative(row))?.imagePath,
    ascending: true,
  },
  { key: "startedAt", label: "启动时间", width: 128, value: timestamp, format: dateText },
  {
    key: "uptime",
    label: "运行时长",
    width: 114,
    value: (row, { sampledAt }) => {
      const startedAt = timestamp(row);
      return startedAt != null && sampledAt >= startedAt
        ? Math.floor((sampledAt - startedAt) / 1000)
        : undefined;
    },
    format: duration,
  },
  {
    key: "architecture",
    label: "架构",
    width: 72,
    value: (row, context) => context.infoFor(processRepresentative(row))?.architecture,
    ascending: true,
  },
];

const byKey = new Map(processColumns.map((column) => [column.key, column]));
const collator = new Intl.Collator("zh-CN", {
  collation: "pinyin",
  numeric: true,
  sensitivity: "base",
});

function leadingScript(value: string) {
  const prefix = value.trimStart();
  if (/^\p{Script=Han}/u.test(prefix)) return 2;
  return /^\p{Script=Latin}/u.test(prefix) ? 1 : 0;
}

export function compareProcessNames(left: string, right: string) {
  return leadingScript(left) - leadingScript(right) || collator.compare(left, right);
}

export function orderProcessRows<T extends ProcessTableRow>(
  rows: readonly T[],
  key: ProcessColumn,
  direction: MonitorOptions["processDirection"],
  context: ColumnContext,
) {
  const column = byKey.get(key);
  if (!column) return rows;
  const values = rows.map((row) => ({ row, value: column.value(row, context) }));
  values.sort(({ value: a }, { value: b }) => {
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    const order =
      typeof a === "number" && typeof b === "number"
        ? a - b
        : key === "name" || key === "imageName"
          ? compareProcessNames(String(a), String(b))
          : collator.compare(String(a), String(b));
    return direction === "ascending" ? order : -order;
  });
  return values.map(({ row }) => row);
}

export function formatProcessCell(
  column: ProcessColumnDefinition,
  row: ProcessTableRow,
  context: ColumnContext,
) {
  const value = column.value(row, context);
  if (typeof value === "number") return column.format?.(value) ?? numberText(value);
  return value ?? (column.key === "pid" && "representative" in row ? "" : "—");
}
