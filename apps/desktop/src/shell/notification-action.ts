import type { NotificationAction } from "../core/scheduler/notification-port";
import type { ReminderTarget } from "../core/scheduler/reminder-service";

export async function dispatchNotification(
  action: NotificationAction,
  port: {
    resolve: (occurrenceId: string) => Promise<ReminderTarget>;
    complete: (target: ReminderTarget) => Promise<void>;
    snooze: (target: ReminderTarget) => Promise<void>;
    openReminder: (target: ReminderTarget) => Promise<void>;
    openMissed: (count: number) => Promise<void>;
  },
) {
  if (action.kind === "missed") return port.openMissed(action.count);
  const occurrenceId = action.occurrenceId;
  const target = await port.resolve(occurrenceId);
  if (action.kind === "complete") return port.complete(target);
  if (action.kind === "snooze") return port.snooze(target);
  return port.openReminder(target);
}
