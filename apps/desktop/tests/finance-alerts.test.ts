import { readFileSync } from "node:fs";
import { URL as NodeURL } from "node:url";
import { outsideFinanceThreshold } from "@workbench/sdk";
import { expect, it, vi } from "vitest";
import { FINANCE_WORKBENCH } from "../src/core/finance/finance-target";
import { dispatchNotification } from "../src/shell/notification-action";
import { fixture } from "./memory-database";

const cleanupSql = readFileSync(
  new NodeURL("../src-tauri/migrations/0006_close_finance_reminders.sql", import.meta.url),
  "utf8",
);
const removeLegacyTargetsSql = readFileSync(
  new NodeURL("../src-tauri/migrations/0007_remove_finance_reminder_targets.sql", import.meta.url),
  "utf8",
);

it("升级只完成未完成的金融提醒和实例，并断开其遗留评估引用", async () => {
  const { data, db, clock } = await fixture();
  try {
    const due = clock.now - 1_000;
    const snoozed = clock.now + 30_000;
    const finance = await data.reminders.create({
      title: "旧金融提醒",
      source_workbench: FINANCE_WORKBENCH,
      due_at: due,
      snooze_until: snoozed,
    });
    const occurrence = await data.occurrences.ensure(finance, due);
    const withoutOccurrence = await data.reminders.create({
      title: "还没有实例的金融提醒",
      source_workbench: FINANCE_WORKBENCH,
    });
    const discarded = await data.reminders.create({
      title: "回收站中的旧金融提醒",
      source_workbench: FINANCE_WORKBENCH,
    });
    await data.reminders.softDelete(discarded.id);

    const historical = await data.reminders.create({
      title: "已完成的金融提醒",
      source_workbench: FINANCE_WORKBENCH,
      completed_at: clock.now,
    });
    const historicalOccurrence = await data.occurrences.ensure(historical, null);
    const general = await data.reminders.create({
      title: "综合提醒",
      due_at: due,
      snooze_until: snoozed,
    });
    const generalOccurrence = await data.occurrences.ensure(general, due);
    const other = await data.reminders.create({
      title: "其他模块提醒",
      source_workbench: "com.example.module",
      due_at: due,
    });
    const otherOccurrence = await data.occurrences.ensure(other, due);
    const threshold = await data.financeThresholds.create({
      indicator_id: "top5",
      series_key: "top5",
      direction: "above",
      level: 45,
      hysteresis: 1.5,
      enabled: true,
      label: "遗留阈值",
    });
    await db.batch([
      {
        query: `INSERT INTO finance_alert_states
          (id, created_at, updated_at, device_id, threshold_id, threshold_version, breached,
           evaluated_through, last_crossed_date, last_reminder_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        values: [
          "synthetic-state",
          clock.now,
          clock.now,
          data.deviceId,
          threshold.id,
          threshold.updated_at,
          1,
          20261102,
          20261102,
          finance.id,
        ],
      },
    ]);

    db.connection.exec(cleanupSql);

    const closed = await data.reminders.get(finance.id);
    const closedOccurrence = await data.occurrences.get(occurrence.id);
    expect(closed).toMatchObject({
      id: finance.id,
      source_workbench: FINANCE_WORKBENCH,
      completed_at: expect.any(Number),
      snooze_until: null,
    });
    expect(closedOccurrence).toMatchObject({
      id: occurrence.id,
      completed_at: expect.any(Number),
      snooze_until: null,
    });
    expect((await data.reminders.get(withoutOccurrence.id))?.completed_at).not.toBeNull();
    expect(
      (await data.reminders.listDeleted()).find(({ id }) => id === discarded.id),
    ).toMatchObject({
      completed_at: expect.any(Number),
      deleted_at: expect.any(Number),
    });
    for (const item of [historical, general, other])
      expect(await data.reminders.get(item.id)).toEqual(item);
    for (const item of [historicalOccurrence, generalOccurrence, otherOccurrence])
      expect(await data.occurrences.get(item.id)).toEqual(item);
    expect(await data.financeThresholds.get(threshold.id)).toEqual(threshold);

    const readStates = () => db.select("SELECT * FROM finance_alert_states");
    const states = await readStates();
    expect(states).toMatchObject([
      {
        id: "synthetic-state",
        threshold_id: threshold.id,
        last_reminder_id: null,
        breached: 1,
        evaluated_through: 20261102,
        last_crossed_date: 20261102,
      },
    ]);
    expect(await db.select("PRAGMA foreign_key_check")).toEqual([]);

    db.connection.exec(cleanupSql);
    expect(await data.reminders.get(finance.id)).toEqual(closed);
    expect(await data.occurrences.get(occurrence.id)).toEqual(closedOccurrence);
    expect(await readStates()).toEqual(states);
  } finally {
    db.close();
  }
});

it("清理已完成金融提醒的旧跳转索引，保留未完成与其他来源的记录，重复执行无副作用", async () => {
  const { data, db, clock } = await fixture();
  try {
    const autoClosed = await data.reminders.create({
      title: "迁移后关闭",
      source_workbench: FINANCE_WORKBENCH,
    });
    const archived = await data.reminders.create({
      title: "早已完成",
      source_workbench: FINANCE_WORKBENCH,
      completed_at: clock.now,
    });
    // 模拟已应用第 6 号迁移但尚未应用第 7 号迁移的升级库。
    db.connection.exec(cleanupSql);
    const open = await data.reminders.create({
      title: "未完成",
      source_workbench: FINANCE_WORKBENCH,
    });
    const general = await data.reminders.create({ title: "综合提醒", completed_at: clock.now });
    const other = await data.reminders.create({
      title: "其他模块",
      source_workbench: "com.example.module",
      completed_at: clock.now,
    });
    const removedKeys = [
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${autoClosed.id}` },
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${archived.id}` },
    ];
    const keptKeys = [
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${open.id}` },
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${general.id}` },
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${other.id}` },
      { workbench_id: FINANCE_WORKBENCH, key: `reminder:${autoClosed.id}:extra` },
      { workbench_id: FINANCE_WORKBENCH, key: "reminder:orphan" },
      { workbench_id: FINANCE_WORKBENCH, key: "preference" },
      { workbench_id: "com.example.module", key: `reminder:${autoClosed.id}` },
      { workbench_id: "com.example.module", key: `reminder:${other.id}` },
    ];
    await db.batch(
      [...removedKeys, ...keptKeys].map(({ workbench_id, key }, index) => ({
        query: `INSERT INTO workbench_kv (id, created_at, updated_at, device_id, workbench_id, key, value)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
        values: [
          `synthetic-kv-${index}`,
          clock.now,
          clock.now,
          data.deviceId,
          workbench_id,
          key,
          "{}",
        ],
      })),
    );
    const reminders = await db.select("SELECT * FROM reminders ORDER BY id");

    for (let run = 0; run < 2; run++) {
      db.connection.exec(removeLegacyTargetsSql);
      expect(await db.select("SELECT workbench_id,key FROM workbench_kv ORDER BY rowid")).toEqual(
        keptKeys,
      );
      expect(await db.select("SELECT * FROM reminders ORDER BY id")).toEqual(reminders);
      expect(await db.select("PRAGMA foreign_key_check")).toEqual([]);
    }
  } finally {
    db.close();
  }
});

it("金融越线只比较当前值，对相等和回差内的旧状态使用同一边界", () => {
  const upper = { direction: "above", level: 80, hysteresis: 5 } as const;
  const lower = { direction: "below", level: 20, hysteresis: 5 } as const;
  expect(outsideFinanceThreshold(80, upper)).toBe(false);
  expect(outsideFinanceThreshold(80.1, upper)).toBe(true);
  expect(outsideFinanceThreshold(79.9, upper)).toBe(false);
  expect(outsideFinanceThreshold(20, lower)).toBe(false);
  expect(outsideFinanceThreshold(19.9, lower)).toBe(true);
  expect(outsideFinanceThreshold(20.1, lower)).toBe(false);
});

it("已有通知按普通提醒入口打开，完成、稍后和漏报动作沿用原入口", async () => {
  const target = { reminderId: "r", occurrenceId: "o", sourceWorkbench: FINANCE_WORKBENCH };
  const port = {
    resolve: vi.fn(async () => target),
    openReminder: vi.fn(),
    openMissed: vi.fn(),
    complete: vi.fn(),
    snooze: vi.fn(),
  };
  await dispatchNotification({ kind: "open", occurrenceId: "o" }, port);
  await dispatchNotification({ kind: "complete", occurrenceId: "o" }, port);
  await dispatchNotification({ kind: "snooze", occurrenceId: "o" }, port);
  await dispatchNotification({ kind: "missed", count: 2 }, port);
  expect(port.resolve).toHaveBeenNthCalledWith(1, "o");
  expect(port.openReminder).toHaveBeenCalledExactlyOnceWith(target);
  expect(port.complete).toHaveBeenCalledExactlyOnceWith(target);
  expect(port.snooze).toHaveBeenCalledExactlyOnceWith(target);
  expect(port.openMissed).toHaveBeenCalledExactlyOnceWith(2);
});
