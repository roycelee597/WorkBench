import type { ProcessRow } from "./monitor-data";
import { processKey } from "./readings";

export const processCategories = [
  { key: "application", label: "应用" },
  { key: "background", label: "后台进程" },
  { key: "windows", label: "Windows 进程" },
] as const;

export type ProcessCategory = (typeof processCategories)[number]["key"];

export const categoryLabels = {
  application: "应用",
  background: "后台进程",
  windows: "Windows 进程",
} satisfies Record<ProcessCategory, string>;

const kernelNames = new Set([
  "[system process]",
  "system",
  "idle",
  "system idle process",
  "system interrupts",
  "secure system",
  "registry",
  "memory compression",
]);

export function isKernelProcess(row: ProcessRow) {
  return row.pid === 0 || row.pid === 4 || kernelNames.has(row.name.toLowerCase());
}

export function processCategory(row: ProcessRow): ProcessCategory {
  if (isKernelProcess(row)) return "windows";
  if (row.processType) return row.processType;
  if (row.windows?.length) return "application";
  return /^(?:svchost(?:\.exe)?)$/iu.test(row.name) ? "windows" : "background";
}

export function processRowKey(row: ProcessRow) {
  return row.pid == null
    ? `image-${row.programKey || row.name.toLowerCase()}`
    : processKey(row.pid, row.startedAt);
}

type ProcessLabel = (row: ProcessRow) => string | undefined;

export function matchesProcess(row: ProcessRow, value: string, label?: ProcessLabel) {
  return (
    !value ||
    row.pid?.toString() === value ||
    row.name.toLowerCase().includes(value) ||
    row.description?.toLowerCase().includes(value) ||
    label?.(row)?.toLowerCase().includes(value) ||
    row.windows?.some(({ title }) => title.toLowerCase().includes(value))
  );
}

export function stabilizeProcessOrder<T>(
  priorKeys: readonly string[],
  sorted: readonly T[],
  keyOf: (row: T) => string,
): readonly T[] {
  const byKey = new Map(sorted.map((row) => [keyOf(row), row]));
  const survivors = priorKeys.filter((key) => byKey.has(key));
  const survivingKeys = new Set(survivors);
  const insertions = new Map<string | null, T[]>();
  let predecessor: string | null = null;

  for (const row of sorted) {
    const key = keyOf(row);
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
  return result.every((row, index) => row === sorted[index]) ? sorted : result;
}

const groupReadings = [
  "cpuPercent",
  "memoryMiB",
  "diskReadKiBps",
  "diskWriteKiBps",
  "ioBytesPerSecond",
  "networkKiBps",
  "gpuPercent",
  "gpuMemoryMiB",
  "threadCount",
  "handleCount",
] as const;

interface ProcessWindow {
  id: string;
  title: string;
}

export type ProcessApplication = ProcessRow & {
  key: string;
  category: ProcessCategory;
  representative: ProcessRow;
  members: ProcessRow[];
  windows: ProcessWindow[];
  processes: number;
};

export function indexProcesses(rows: readonly ProcessRow[]) {
  const result = new Map<number, ProcessRow>();
  for (const row of rows) if (row.pid != null) result.set(row.pid, row);
  return result;
}

export function webViewOwner(row: ProcessRow, byPid: ReadonlyMap<number, ProcessRow>) {
  if (row.webviewOwnerPid != null && row.webviewOwnerPid !== row.pid) {
    return byPid.get(row.webviewOwnerPid);
  }
}

function applicationOwner(row: ProcessRow, byPid: ReadonlyMap<number, ProcessRow>) {
  if (row.applicationPid != null && row.applicationPid !== row.pid) {
    return byPid.get(row.applicationPid);
  }
}

export function groupProcessRows(
  rows: readonly ProcessRow[],
  byPid: ReadonlyMap<number, ProcessRow>,
) {
  const groups = new Map<string, ProcessApplication>();
  for (const row of rows) {
    const kind = processCategory(row);
    const owner = applicationOwner(row, byPid);
    const webview = webViewOwner(row, byPid);
    // WebView2 用最近的非 WebView2 祖先画图标，归组则跟随应用顶层进程。
    const candidate = webview
      ? owner && !webViewOwner(owner, byPid)
        ? owner
        : (applicationOwner(webview, byPid) ?? webview)
      : row.windows?.length
        ? undefined
        : owner;
    const representativeKind = candidate ? processCategory(candidate) : kind;
    const sameSystemGroup = (kind === "windows") === (representativeKind === "windows");
    const representative = sameSystemGroup && candidate ? candidate : row;
    const category = sameSystemGroup ? representativeKind : kind;
    const image = representative.programKey || representative.name.toLowerCase();
    const key = `program-${category === "windows" ? "windows" : "user"}-${image}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        category,
        processType: category,
        name: representative.name,
        description: representative.description,
        programKey: representative.programKey,
        representative,
        members: [],
        windows: [],
        processes: 0,
      };
      groups.set(key, group);
    } else if (
      (!group.representative.windows?.length && representative.windows?.length) ||
      (!group.representative.startedAt && representative.startedAt)
    ) {
      group.representative = representative;
    }
    group.members.push(row);
    if (row.windows?.length) group.windows.push(...row.windows);
    if (category !== "windows" && (kind === "application" || row.windows?.length)) {
      group.category = "application";
      group.processType = "application";
    }
    group.processes += 1;
    for (const reading of groupReadings) {
      const value = row[reading];
      if (value != null) group[reading] = (group[reading] ?? 0) + value;
    }
  }
  return [...groups.values()];
}

interface ProcessNode {
  row: ProcessRow;
  parent?: ProcessNode | undefined;
  children: ProcessNode[];
}

interface ProcessItem {
  kind: "process";
  key: string;
  row: ProcessRow;
  depth: number;
  expandable?: boolean;
  expanded?: boolean;
}

export type ProcessListItem =
  | ProcessItem
  | { kind: "application"; key: string; row: ProcessApplication; depth: 0; expanded: boolean }
  | { kind: "category"; key: string; category: ProcessCategory; count: number; expanded: boolean }
  | { kind: "window"; key: string; title: string };

export function processItem(row: ProcessRow, depth = 0): ProcessItem {
  return { kind: "process", key: processRowKey(row), row, depth };
}

export function filterApplications(
  apps: readonly ProcessApplication[],
  search: string,
  label: ProcessLabel,
  aliases: ProcessLabel,
) {
  if (!search) return apps;
  return apps.filter(
    (app) =>
      matchesProcess(app, search, () => label(app.representative)) ||
      app.members.some(
        (row) => matchesProcess(row, search, label) || aliases(row)?.toLowerCase().includes(search),
      ),
  );
}

export function visibleApplications(
  apps: readonly ProcessApplication[],
  expandedKeys: ReadonlySet<string>,
  collapsedCategories: ReadonlySet<string>,
  search: string,
  hideWindows: boolean,
): ProcessListItem[] {
  const categories: Record<ProcessCategory, ProcessApplication[]> = {
    application: [],
    background: [],
    windows: [],
  };
  for (const app of apps) categories[app.category].push(app);

  const result: ProcessListItem[] = [];
  for (const { key: category } of processCategories) {
    const entries = categories[category];
    if ((hideWindows && category === "windows") || (search && !entries.length)) continue;
    const key = `category-${category}`;
    const expanded = Boolean(search) || !collapsedCategories.has(key);
    result.push({ kind: "category", key, category, count: entries.length, expanded });
    if (!expanded) continue;
    for (const row of entries) {
      const expanded = Boolean(search) || expandedKeys.has(row.key);
      result.push({ kind: "application", key: row.key, row, depth: 0, expanded });
      if (!expanded) continue;
      for (const { id, title } of row.windows) {
        result.push({ kind: "window", key: `${row.key}/window/${id}`, title });
      }
      for (const child of row.members) result.push(processItem(child, 1));
    }
  }
  return result;
}

function buildTree(rows: readonly ProcessRow[]) {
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
  rows: readonly ProcessRow[],
  search: string,
  expandedKeys: ReadonlySet<string>,
  label?: ProcessLabel,
  aliases?: ProcessLabel,
): ProcessListItem[] {
  const { roots, nodes } = buildTree(rows);
  const matches = new Set<ProcessNode>();
  if (search) {
    for (const node of nodes) {
      if (
        !matchesProcess(node.row, search, label) &&
        !aliases?.(node.row)?.toLowerCase().includes(search)
      )
        continue;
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
    result.push({ ...processItem(node.row, depth), expandable, expanded });
    if (expanded) {
      for (const child of children.reverse()) stack.push({ node: child, depth: depth + 1 });
    }
  }
  return result;
}
