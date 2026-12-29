import type { ProcessRow } from "./monitor-data";
import { processKey } from "./readings";

export function processRowKey(row: ProcessRow) {
  return row.pid == null
    ? `program-${row.programKey || row.name.toLocaleLowerCase()}`
    : processKey(row.pid, row.startedAt);
}

type ProcessLabel = (row: ProcessRow) => string | undefined;

export function matchesProcess(row: ProcessRow, value: string, label?: ProcessLabel) {
  if (/^\d+$/.test(value) && row.pid === Number(value)) return true;
  return (
    !value ||
    row.name.toLocaleLowerCase().includes(value) ||
    row.description?.toLocaleLowerCase().includes(value) ||
    label?.(row)?.toLocaleLowerCase().includes(value)
  );
}

export function stabilizeProcessOrder<T extends ProcessRow>(priorKeys: string[], sorted: T[]) {
  const byKey = new Map(sorted.map((row) => [processRowKey(row), row]));
  const survivors = priorKeys.filter((key) => byKey.has(key));
  const survivingKeys = new Set(survivors);
  const insertions = new Map<string | null, T[]>();
  let predecessor: string | null = null;

  for (const row of sorted) {
    const key = processRowKey(row);
    if (survivingKeys.has(key)) {
      predecessor = key;
    } else {
      let batch = insertions.get(predecessor);
      if (!batch) insertions.set(predecessor, (batch = []));
      batch.push(row);
    }
  }

  const result = [...(insertions.get(null) ?? [])];
  for (const key of survivors) {
    const row = byKey.get(key);
    if (row) result.push(row, ...(insertions.get(key) ?? []));
  }
  return result;
}

const groupReadings = [
  "cpuPercent",
  "memoryMiB",
  "diskReadKiBps",
  "diskWriteKiBps",
  "networkKiBps",
  "gpuPercent",
  "gpuMemoryMiB",
] as const;

export type ProcessDisplayRow = ProcessRow & { representative?: ProcessRow };

export function groupProcessRows(rows: ProcessRow[]) {
  const groups = new Map<string, ProcessDisplayRow>();
  for (const row of rows) {
    const key = row.programKey || row.name.toLocaleLowerCase();
    const existing = groups.get(key);
    const group = existing ?? {
      name: row.name,
      description: row.description,
      programKey: row.programKey,
      processes: 0,
      representative: row,
    };
    if (!group.representative?.startedAt && row.startedAt) group.representative = row;
    group.processes = (group.processes ?? 0) + 1;
    for (const reading of groupReadings) {
      const value = row[reading];
      if (value != null) group[reading] = (group[reading] ?? 0) + value;
    }
    if (!existing) groups.set(key, group);
  }
  return [...groups.values()];
}

interface ProcessNode {
  row: ProcessDisplayRow;
  parent?: ProcessNode | undefined;
  children: ProcessNode[];
}

export interface ProcessListItem {
  row: ProcessDisplayRow;
  depth: number;
  expandable?: boolean;
  expanded?: boolean;
}

function buildTree(rows: ProcessDisplayRow[]) {
  const nodes = rows.map<ProcessNode>((row) => ({ row, children: [] }));
  const byPid = new Map(nodes.map((node) => [node.row.pid, node]));
  for (const node of nodes) {
    const pid = node.row.parentPid;
    if (pid != null && pid !== node.row.pid) node.parent = byPid.get(pid);
  }

  // 选中某进程时可沿父链上溯。先把环内的每个进程放回顶层，避免伪造层级。
  const checked = new Set<ProcessNode>();
  for (const node of nodes) {
    const chain = new Set<ProcessNode>();
    let ancestor: ProcessNode | undefined = node;
    while (ancestor && !checked.has(ancestor) && !chain.has(ancestor)) {
      chain.add(ancestor);
      ancestor = ancestor.parent;
    }
    if (ancestor && chain.has(ancestor)) {
      let member = ancestor;
      do {
        const parent = member.parent;
        member.parent = undefined;
        if (!parent) break;
        member = parent;
      } while (member !== ancestor);
    }
    for (const visited of chain) checked.add(visited);
  }

  const roots: ProcessNode[] = [];
  for (const node of nodes) {
    if (node.parent) node.parent.children.push(node);
    else roots.push(node);
  }
  return { roots, nodes };
}

export function visibleProcessTree(
  rows: ProcessDisplayRow[],
  search: string,
  expandedKeys: ReadonlySet<string>,
  label?: ProcessLabel,
): ProcessListItem[] {
  const { roots, nodes } = buildTree(rows);
  const matches = new Set<ProcessNode>();
  if (search) {
    for (const node of nodes) {
      if (!matchesProcess(node.row, search, label)) continue;
      let ancestor: ProcessNode | undefined = node;
      while (ancestor && !matches.has(ancestor)) {
        matches.add(ancestor);
        ancestor = ancestor.parent;
      }
    }
  }

  const result: ProcessListItem[] = [];
  const included = (node: ProcessNode) => !search || matches.has(node);
  const stack = roots
    .filter(included)
    .reverse()
    .map((node) => ({ node, depth: 0 }));
  while (stack.length) {
    const next = stack.pop();
    if (!next) break;
    const { node, depth } = next;
    const children = node.children.filter(included);
    const expandable = children.length > 0;
    const expanded = expandable && (Boolean(search) || expandedKeys.has(processRowKey(node.row)));
    result.push({ row: node.row, depth, expandable, expanded });
    if (expanded) {
      for (const child of children.reverse()) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return result;
}
