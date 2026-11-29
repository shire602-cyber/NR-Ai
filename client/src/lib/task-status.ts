import { parseCalendarDate } from "@/lib/format-date";
import { daysUntilUae } from "@/lib/uae-calendar";
import { uaeToday } from "@shared/uae-date";

export type TaskDueStatus = "completed" | "overdue" | "due_soon" | "pending";

/**
 * Calendar days from the Dubai day to a task's due date (negative once the day has passed).
 * `dueDate` is a `YYYY-MM-DD` string or a stored day-boundary instant; both resolve to the
 * business day they stand for, so the result matches the Compliance Calendar and the server
 * obligation rule ("overdue only when due < Dubai today").
 */
export function taskDaysLeft(dueDate: string | Date, today: string = uaeToday()): number {
  return daysUntilUae(parseCalendarDate(dueDate), today);
}

/** Task badge status: a task due today is not overdue; due soon means within 3 calendar days. */
export function taskDueStatus(
  task: { status?: string | null; dueDate: string | Date },
  today: string = uaeToday()
): TaskDueStatus {
  if (task.status === "completed") return "completed";
  const days = taskDaysLeft(task.dueDate, today);
  if (days < 0) return "overdue";
  if (days <= 3) return "due_soon";
  return "pending";
}
