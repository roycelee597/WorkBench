import type { ProcessRow } from "./monitor-data";
import { processKey } from "./readings";

export function processRowKey(row: ProcessRow) {
  return row.pid == null
    ? `program-${row.name.toLocaleLowerCase()}`
    : processKey(row.pid, row.startedAt);
}

export function matchesProcess(row: ProcessRow, value: string) {
  if (/^\d+$/.test(value)) return row.pid === Number(value);
  return (
    !value ||
    row.name.toLocaleLowerCase().includes(value) ||
    row.description?.toLocaleLowerCase().includes(value)
  );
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

export function groupProcessRows(rows: ProcessRow[]) {
  const groups = new Map<string, ProcessRow>();
  for (const row of rows) {
    const key = row.name.toLocaleLowerCase();
    const existing = groups.get(key);
    const group = existing ?? { name: row.name, description: row.description, processes: 0 };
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
  row: ProcessRow;
  parent?: ProcessNode | undefined;
  children: ProcessNode[];
}

export interface ProcessListItem {
  row: ProcessRow;
  depth: number;
  expandable?: boolean;
  expanded?: boolean;
}

function buildTree(rows: ProcessRow[]) {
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
  rows: ProcessRow[],
  search: string,
  expandedKeys: ReadonlySet<string>,
): ProcessListItem[] {
  const { roots, nodes } = buildTree(rows);
  const matches = new Set<ProcessNode>();
  if (search) {
    for (const node of nodes) {
      if (!matchesProcess(node.row, search)) continue;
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
