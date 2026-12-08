import { parseCalendarDate } from "@/lib/format-date";
import { daysUntilUae } from "@/lib/uae-calendar";
import { uaeToday } from "@shared/uae-date";

export interface DeadlineTask {
  status?: string | null;
  dueDate?: string | Date | null;
  title?: string | null;
}

/**
 * The next open compliance deadline: the earliest open task due today or earlier-than-today
 * (overdue) first, otherwise the soonest future one. Days are Dubai calendar days, so a task
 * due today is "0 days", not skipped; a past-due open task has negative `days`.
 */
export function pickNextDeadline<T extends DeadlineTask>(
  tasks: T[],
  today: string = uaeToday()
): { task: T; days: number; overdue: boolean } | null {
  let best: { task: T; days: number } | null = null;
  for (const task of tasks) {
    if (task.status === "completed" || task.status === "cancelled" || !task.dueDate) continue;
    const date = parseCalendarDate(task.dueDate);
    if (Number.isNaN(date.getTime())) continue;
    const days = daysUntilUae(date, today);
    if (!best || days < best.days) best = { task, days };
  }
  return best ? { ...best, overdue: best.days < 0 } : null;
}
