-- 旧通知跳转键是可丢弃的派生索引，不是提醒或同步记录。
DELETE FROM workbench_kv
WHERE workbench_id = 'com.royce.workbench.finance'
  AND key IN (
    SELECT 'reminder:' || id FROM reminders
    WHERE source_workbench = 'com.royce.workbench.finance'
      AND completed_at IS NOT NULL
  );
