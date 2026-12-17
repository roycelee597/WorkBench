// 此入口仅由浏览器验收配置加载。宿主 IPC 在内存中应答，页面与导航使用实际组件。
const scenario = new URLSearchParams(globalThis.location.search);
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const now = Date.now();
const time = (hour, minute = 0, offset = 0) => {
  const date = new Date(now);
  date.setDate(date.getDate() + offset);
  date.setHours(hour, minute, 0, 0);
  return date.valueOf();
};
const uuid = (number) => `0199d456-0000-7000-8000-${String(number).padStart(12, "0")}`;
const record = (number, stamp = now) => ({
  id: uuid(number),
  created_at: stamp,
  updated_at: stamp,
  deleted_at: null,
  device_id: uuid(1),
  deletion_group_id: null,
  purged_at: null,
});

const events = [
  ["设计评审", "会议室 · 核对侧栏和页头", 9, 30, 10, 15, "#4f709a"],
  ["整理本周计划", "预留一段专注时间", 12, 0, 13, 0, "#8059a2"],
  ["项目回顾", "整理反馈和下一步", 15, 30, 16, 0, "#b88447"],
].map(([title, notes, beginHour, beginMinute, endHour, endMinute, color], index) => ({
  ...record(20 + index),
  title,
  notes,
  start_at: time(beginHour, beginMinute),
  end_at: time(endHour, endMinute),
  all_day: 0,
  timezone,
  rrule: null,
  color,
  exdates: "[]",
  recurrence_id: null,
  original_start_at: null,
  remind_before_minutes: null,
  source_workbench: null,
}));
const reminders = [
  ["汇总试用反馈", "先整理优先处理的三项", time(16, 0, -1), 3],
  ["核对文档与截图", "发布前检查浅色和深色", time(17), 2],
  ["查看下周安排", "留出评审时间", time(10, 0, 1), 1],
].map(([title, notes, due_at, priority], index) => ({
  ...record(30 + index),
  title,
  notes,
  due_at,
  priority,
  rrule: null,
  completed_at: null,
  notified_at: due_at < now ? now : null,
  snooze_until: null,
  event_id: null,
  source_workbench: null,
  source: "manual",
  timezone,
  recurrence_start_at: null,
  schedule_version: uuid(130 + index),
}));
const memos = [
  [
    "发布检查清单",
    "## 发布前\n\n- [x] 确认工作台入口\n- [ ] 校对浅色和深色\n- [ ] 整理评审说明\n\n核对工作台页签和侧栏。",
    1,
    ["发布", "评审"],
  ],
  ["下一轮草稿", "汇总高频操作和测试记录。", 1, ["设计"]],
  ["本周复盘", "记录剩下的待办。", 0, ["计划"]],
].map(([title, content, pinned, tags], index) => ({
  ...record(40 + index, time(9, 15, -index)),
  title,
  content,
  pinned,
  tags: JSON.stringify(tags),
  source_workbench: null,
}));

const sidebarKey = "core.sidebar.collapsed";
const savedSidebar = sessionStorage.getItem(sidebarKey);
const preferences = new Map([
  ["device_id", uuid(1)],
  ["theme", scenario.get("theme") === "dark" ? "dark" : "light"],
  ["last_trash_purge_at", now],
  ["global_shortcut", "Ctrl+Alt+N"],
  ["ai.global_shortcut", "Ctrl+Alt+Space"],
  ["ai.model", "deepseek-flash"],
  [sidebarKey, savedSidebar === "true"],
]);
const rows = { events, reminders, memos };
const modules = [
  ["cs2", "CS2 高光", "0.1.12", "crosshair", "orange"],
  ["finance", "金融指标", "0.1.4", "line-chart", "green"],
].map(([key, name, version, icon, accent]) => ({
  manifest: {
    id: `com.royce.workbench.${key}`,
    name,
    version,
    icon,
    accent,
    entry: "index.html",
    minHostVersion: "0.1.0",
    permissions: [],
  },
  grants: [],
  url: `http://wbpkg.localhost/com.royce.workbench.${key}/review/index.html`,
}));

let callback = 0;
globalThis.isTauri = true;
globalThis.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
globalThis.__TAURI_INTERNALS__ = {
  metadata: {
    currentWindow: { label: "main" },
    currentWebview: { label: "main", windowLabel: "main" },
  },
  transformCallback: () => ++callback,
  unregisterCallback() {},
  async invoke(command, args = {}) {
    if (command === "plugin:sql|select") {
      const query = args.query ?? "";
      const [key] = args.values ?? [];
      const table = /\bFROM\s+"?([a-z_]+)"?/i.exec(query)?.[1];
      if (table === "settings") {
        return preferences.has(key)
          ? [{ ...record(90), key, value: JSON.stringify(preferences.get(key)) }]
          : [];
      }
      if (!table || !(table in rows) || /deleted_at\s+IS\s+NOT\s+NULL/i.test(query)) return [];
      if (/\bid"?\s*=\s*\?/i.test(query)) return rows[table].filter((item) => item.id === key);
      return rows[table];
    }
    if (command === "execute_batch") {
      return args.statements.map(({ query, values }) => {
        if (/INSERT INTO "settings"/i.test(query) && values.length >= 9) {
          const key = values[7];
          preferences.set(key, JSON.parse(values[8]));
          if (key === sidebarKey) sessionStorage.setItem(key, values[8]);
        }
        return 1;
      });
    }
    if (command === "module_list") return { modules, pending: [], officialErrors: {} };
    if (command === "plugin:window|title") return "WorkBench";
    if (command === "plugin:window|is_focused") return true;
    if (command === "plugin:window|is_maximized") return false;
    if (command === "plugin:event|listen") return ++callback;
    if (command === "take_quick_requests" || command === "take_shell_requests") return [];
    if (command === "plugin:autostart|is_enabled") return false;
    if (command === "ai_key_status") {
      return {
        configured: false,
        tail: "",
        usage: {
          date: new Date(now).toISOString().slice(0, 10),
          calls: 0,
          minute: 0,
          minute_calls: 0,
          prompt_tokens: 0,
          completion_tokens: 0,
        },
      };
    }
    return null;
  },
};
