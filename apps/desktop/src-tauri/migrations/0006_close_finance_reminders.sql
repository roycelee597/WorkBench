-- 使用提醒已有的完成状态，保留提醒记录、阈值和评估状态。
-- 回收站中的旧提醒也标记为完成，之后恢复记录不会重新产生通知。
-- 先处理引用和提醒实例，再完成父提醒，重复执行时不会匹配已处理的行。
UPDATE finance_alert_states
SET last_reminder_id = NULL,
    updated_at = max(updated_at + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))
WHERE last_reminder_id IN (
  SELECT id FROM reminders
  WHERE source_workbench = 'com.royce.workbench.finance'
    AND completed_at IS NULL AND purged_at IS NULL
);

UPDATE reminder_occurrences
SET completed_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    snooze_until = NULL,
    updated_at = max(updated_at + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))
WHERE completed_at IS NULL AND purged_at IS NULL
  AND reminder_id IN (
    SELECT id FROM reminders
    WHERE source_workbench = 'com.royce.workbench.finance'
      AND completed_at IS NULL AND purged_at IS NULL
  );

UPDATE reminders
SET completed_at = CAST(unixepoch('subsec') * 1000 AS INTEGER),
    snooze_until = NULL,
    updated_at = max(updated_at + 1, CAST(unixepoch('subsec') * 1000 AS INTEGER))
WHERE source_workbench = 'com.royce.workbench.finance'
  AND completed_at IS NULL AND purged_at IS NULL;
