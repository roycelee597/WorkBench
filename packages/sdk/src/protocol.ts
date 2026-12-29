import type {
  FinanceCacheStatus,
  FinanceIndicator,
  FinanceModuleSnapshot,
  FinanceModuleThreshold,
  FinancePoint,
  FinancePreferences,
  FinanceSeries,
  FinanceThresholdInput,
  FinanceUpdateMode,
} from "./finance-protocol";

export type * from "./finance-protocol";
export {
  FINANCE_VALUATION_INDICES,
  isValuationIndex,
  outsideFinanceThreshold,
  parseFinanceValuationSeriesKey,
} from "./finance-protocol";

export const MODULE_PROTOCOL = "workbench-module-v1";
export const MODULE_CHANNEL_PARAM = "wb-channel";

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type ModuleTheme = "light" | "dark";
export interface WorkbenchEventMap {
  "theme-changed": ModuleTheme;
  "data-changed": { domain: "memos" | "reminders" | "calendar" };
  "finance-changed": FinanceModuleSnapshot;
  "cs2-demo-dropped": Cs2DemoHandle;
  "monitor-sample": MonitorSampleEvent;
  "monitor-visibility": boolean;
}

export const MODULE_ERROR_CODES = [
  "INVALID_REQUEST",
  "PERMISSION_DENIED",
  "RATE_LIMITED",
  "NOT_FOUND",
  "CONFLICT",
  "QUOTA_EXCEEDED",
  "INTERNAL_ERROR",
  "UNAVAILABLE",
  "TIMEOUT",
  "DISCONNECTED",
] as const;
export type ModuleErrorCode = (typeof MODULE_ERROR_CODES)[number];
export interface ModuleError {
  code: string;
  message: string;
}

export interface ModuleRequest {
  protocol: typeof MODULE_PROTOCOL;
  kind: "request";
  channel: string;
  id: string;
  method: string;
  params: unknown;
}

export interface ModuleSubscription {
  protocol: typeof MODULE_PROTOCOL;
  kind: "subscribe";
  channel: string;
}

export type ModuleResponse = {
  protocol: typeof MODULE_PROTOCOL;
  kind: "response";
  id: string;
} & ({ ok: true; value: unknown } | { ok: false; error: ModuleError });

export type ModuleEvent = {
  [Name in keyof WorkbenchEventMap]: {
    protocol: typeof MODULE_PROTOCOL;
    kind: "event";
    event: Name;
    value: WorkbenchEventMap[Name];
  };
}[keyof WorkbenchEventMap];

export interface ModuleMemo {
  id: string;
  title: string;
  content: string;
  pinned: boolean;
  tags: string[];
}
export interface ModuleReminder {
  id: string;
  title: string;
  notes: string;
  due_at: number | null;
  completed_at: number | null;
  priority: number;
}
export interface ModuleCalendarEvent {
  id: string;
  title: string;
  notes: string;
  start_at: number;
  end_at: number;
  all_day: boolean;
}

export type MemoInput = Partial<Omit<ModuleMemo, "id">>;
export type ReminderPatch = Partial<Omit<ModuleReminder, "id" | "completed_at">>;
export type ReminderInput = Required<Pick<ReminderPatch, "title">> & ReminderPatch;
export type CalendarPatch = Partial<Omit<ModuleCalendarEvent, "id">>;
export type CalendarInput = Required<Pick<CalendarPatch, "title" | "start_at" | "end_at">> &
  CalendarPatch;

export interface EngineStartInput {
  input: JsonValue;
  paths?: string[];
  execPaths?: string[];
}

export interface EngineTask {
  taskId: string;
}

export interface MonitorSessionOptions {
  processes: boolean;
  pid: number | null;
  connections?: boolean;
}

export type ProgramMetadataTarget =
  { kind: "process"; pid: number; startedAt: string } | { kind: "startup"; id: string };

export interface ProgramMetadataRequest {
  requestId: string;
  targets: readonly ProgramMetadataTarget[];
}

export interface MonitorSampleEvent {
  sessionId: string;
  frame: JsonValue;
}

export interface EngineWarning {
  code: "CS2_BATCH_TAKE";
  highlightId: number;
  perspective: "player" | "victim";
  take: number;
  reason:
    | "seek_timeout"
    | "seek_past_start"
    | "armed_observer"
    | "armed_crosshair"
    | "armed_observer_and_crosshair"
    | "armed_past_start"
    | "view_lost"
    | "rewind_round_end"
    | "encode_failed"
    | "session_failed";
}

export interface EngineProgress {
  status: "running" | "succeeded" | "failed" | "cancelled";
  progress?: {
    done: number | null;
    total: number | null;
    current: string | number | null;
    stage?: string;
    message?: string;
  };
  result?: JsonValue;
  error?: { code: string; message: string };
  warnings?: EngineWarning[];
}
export interface EngineProbe {
  available: boolean;
  error?: string;
  cs2?: {
    selected: Partial<Record<Exclude<Cs2PathRole, "demo">, Cs2PathHandle>> & {
      demo?: Cs2DemoHandle;
    };
    candidates: Partial<Record<Cs2Tool, { name: string; path: string }>>;
  };
}
export interface ModulePathHandle {
  handle: string;
  name: string;
  path?: string;
}

export type Cs2DemoHandle = Pick<ModulePathHandle, "handle" | "name">;

export type Cs2Tool = "cs2" | "hlae" | "ffmpeg";
export type Cs2PathRole = Cs2Tool | "demo" | "output" | "work";
export type Cs2PathHandle = ModulePathHandle & { path: string };
export interface ModuleDialogOptions {
  cs2?: { role: Cs2PathRole; source?: "pick" | "detected" | "default" };
}
export interface EngineProbeOptions {
  cs2?: true;
}

type Rpc<Params, Result> = { params: Params; result: Result };
type Empty = Record<string, never>;
export type FinancePreferenceWrite = {
  [Key in keyof FinancePreferences]: { field: Key; value: FinancePreferences[Key] };
}[keyof FinancePreferences];

export interface WorkbenchMethods {
  "app.getInfo": Rpc<Empty, { name: string; version: string }>;
  "app.getTheme": Rpc<Empty, ModuleTheme>;
  "app.getLocale": Rpc<Empty, string>;
  "storage.get": Rpc<{ key: string }, JsonValue>;
  "storage.set": Rpc<{ key: string; value: JsonValue }, null>;
  "storage.remove": Rpc<{ key: string }, null>;
  "storage.list": Rpc<{ prefix?: string }, { key: string; value: JsonValue }[]>;
  "notifications.send": Rpc<{ title: string; body: string }, null>;
  "reminders.list": Rpc<{ completed?: boolean }, ModuleReminder[]>;
  "reminders.create": Rpc<ReminderInput, ModuleReminder>;
  "reminders.update": Rpc<{ id: string; patch: ReminderPatch }, ModuleReminder>;
  "reminders.complete": Rpc<{ id: string }, null>;
  "calendar.listEvents": Rpc<{ start: number; end: number }, ModuleCalendarEvent[]>;
  "calendar.createEvent": Rpc<CalendarInput, ModuleCalendarEvent>;
  "calendar.updateEvent": Rpc<{ id: string; patch: CalendarPatch }, ModuleCalendarEvent>;
  "memos.list": Rpc<Empty, ModuleMemo[]>;
  "memos.get": Rpc<{ id: string }, ModuleMemo | null>;
  "memos.create": Rpc<MemoInput, ModuleMemo>;
  "memos.update": Rpc<{ id: string; patch: MemoInput }, ModuleMemo>;
  "ui.toast": Rpc<{ message: string }, null>;
  "ui.confirm": Rpc<{ message: string }, boolean>;
  "ui.setTitle": Rpc<{ title: string }, null>;
  "ui.setBadge": Rpc<{ count: number }, null>;
  "dialog.open": Rpc<ModuleDialogOptions, ModulePathHandle | null>;
  "dialog.closeCs2Demo": Rpc<{ handle: string }, null>;
  "engine.start": Rpc<EngineStartInput, EngineTask>;
  "engine.progress": Rpc<EngineTask, EngineProgress>;
  "engine.cancel": Rpc<EngineTask, null>;
  "engine.logs": Rpc<EngineTask, string[]>;
  "engine.probe": Rpc<EngineProbeOptions, EngineProbe>;
  "engine.openOutput": Rpc<EngineTask & { path?: string }, null>;
  "engine.setMonitorSession": Rpc<
    { options: MonitorSessionOptions | null },
    { sessionId: string } | null
  >;
  "engine.requestMonitorPrograms": Rpc<ProgramMetadataRequest, null>;
  "finance.snapshot": Rpc<Empty, FinanceModuleSnapshot>;
  "finance.cacheStatus": Rpc<Empty, FinanceCacheStatus>;
  "finance.listIndicators": Rpc<Empty, FinanceIndicator[]>;
  "finance.getRecent": Rpc<{ keys: string[] }, FinanceSeries[]>;
  "finance.getSeries": Rpc<{ keys: string[] }, FinanceSeries[]>;
  "finance.getOverlay": Rpc<{ index?: string }, FinancePoint[]>;
  "finance.loadThresholds": Rpc<Empty, FinanceModuleThreshold[]>;
  "finance.saveThreshold": Rpc<
    { fields: FinanceThresholdInput; id?: string },
    FinanceModuleThreshold[]
  >;
  "finance.deleteThreshold": Rpc<{ id: string }, FinanceModuleThreshold[]>;
  "finance.loadPreferences": Rpc<Empty, FinancePreferences>;
  "finance.savePreference": Rpc<FinancePreferenceWrite, null>;
  "finance.loadFallback": Rpc<Empty, boolean>;
  "finance.saveFallback": Rpc<{ enabled: boolean }, null>;
  "finance.requestUpdate": Rpc<{ mode: FinanceUpdateMode }, null>;
  "finance.cancelUpdate": Rpc<Empty, null>;
  "finance.saveToken": Rpc<{ token: string }, null>;
  "finance.clearToken": Rpc<Empty, null>;
  "finance.verify": Rpc<Empty, null>;
  "finance.openDirectory": Rpc<Empty, null>;
  "finance.dismissBackfill": Rpc<Empty, null>;
  "finance.approveBackfill": Rpc<Empty, null>;
}
