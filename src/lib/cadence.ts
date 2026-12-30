/**
 * Keep-in-touch cadences: the rule that decides who shows up on the
 * "reach out" list. Pure functions so the dashboard, the nightly reminder job,
 * and the contact page all agree on what "overdue" means.
 */
import { addPlainDays, calendarDateInTz, diffPlainDays, MS_PER_DAY, zonedStartOfDay } from "./dates";
import { formatPartialDate } from "./date-precision";

export type CadenceStatus = "none" | "ok" | "due-soon" | "overdue";

/** Anything due within this many days is surfaced as "due soon". */
export const DUE_SOON_DAYS = 3;

export interface CadenceInput {
  cadenceDays: number | null | undefined;
  lastInteractionAt: Date | null | undefined;
  snoozedUntil: Date | null | undefined;
  /** Falls back to the contact's creation time when they've never been logged. */
  createdAt: Date;
}

/**
 * When the next check-in is due.
 *
 * The cadence runs from the last interaction, and a snooze holds the result
 * back until the day it ends — no further. Counting the cadence again from the
 * end of the snooze, as this once did, turned "7 days" on a quarterly contact
 * into 97: the person vanished for a season after being put off for a week. A
 * snooze shorter than the time left changes nothing, so it can never bring
 * someone forward either.
 */
export function computeNextTouchAt(input: CadenceInput): Date | null {
  const cadence = input.cadenceDays;
  if (!cadence || cadence <= 0) return null;

  const last = input.lastInteractionAt ?? input.createdAt;
  const due = last.getTime() + cadence * MS_PER_DAY;
  return new Date(Math.max(due, input.snoozedUntil?.getTime() ?? 0));
}

/**
 * Whole days until the next check-in, compared by calendar day in the user's
 * timezone — so something due at 11pm tonight reads as "today", not "in 0.04 days".
 */
export function daysUntilTouch(
  nextTouchAt: Date | null | undefined,
  timeZone: string,
  now: Date = new Date(),
): number | null {
  if (!nextTouchAt) return null;
  return diffPlainDays(calendarDateInTz(now, timeZone), calendarDateInTz(nextTouchAt, timeZone));
}

/**
 * How a due date reads in a list: "3d overdue", "today", "in 4 days".
 *
 * Shared by the dashboard widget and the follow-up hub, which list the same
 * people and must not disagree about how a due date reads.
 */
export function dueLabel(daysUntilDue: number): string {
  if (daysUntilDue < 0) return `${-daysUntilDue}d overdue`;
  if (daysUntilDue === 0) return "today";
  if (daysUntilDue === 1) return "tomorrow";
  return `in ${daysUntilDue} days`;
}

export function cadenceStatus(
  nextTouchAt: Date | null | undefined,
  timeZone: string,
  now: Date = new Date(),
): CadenceStatus {
  const days = daysUntilTouch(nextTouchAt, timeZone, now);
  if (days === null) return "none";
  if (days <= 0) return "overdue";
  if (days <= DUE_SOON_DAYS) return "due-soon";
  return "ok";
}

/** Days since the last logged interaction, or null if there's never been one. */
export function daysSinceLastInteraction(
  lastInteractionAt: Date | null | undefined,
  timeZone: string,
  now: Date = new Date(),
): number | null {
  if (!lastInteractionAt) return null;
  return diffPlainDays(
    calendarDateInTz(lastInteractionAt, timeZone),
    calendarDateInTz(now, timeZone),
  );
}

/**
 * How the last contact reads: "today", "yesterday", "12 days ago" — or
 * "until Dec 10" while something with an end date is still under way.
 *
 * The last case is why this is one function rather than arithmetic at each
 * call site. An interaction with an end date counts from that end as soon as
 * it has started, so for the length of a trip the last contact is a day that
 * has not come yet; subtracting it from now gives a negative number of days,
 * which every label that did its own sum would have printed. `together` says
 * which case it is, so a caller can word the sentence around it.
 *
 * `hideEnd` is for a view behind a closed privacy lock. The stored last
 * contact is worked out over every interaction, private ones included, so the
 * end day it names may belong to a trip the lock is hiding. With `hideEnd`,
 * something under way reads as "today" — true, and no more than any private
 * interaction logged today already shows — and the end day is never returned,
 * so it cannot reach the page's payload either.
 */
export function lastContactLabel(
  lastInteractionAt: Date | null | undefined,
  timeZone: string,
  now: Date = new Date(),
  options: { hideEnd?: boolean } = {},
): { days: number; together: boolean; text: string } | null {
  if (!lastInteractionAt) return null;
  const today = calendarDateInTz(now, timeZone);
  const last = calendarDateInTz(lastInteractionAt, timeZone);
  const days = diffPlainDays(last, today);
  if (days < 0 && options.hideEnd) return { days: 0, together: false, text: "today" };
  if (days < 0) {
    const precision = last.year === today.year ? "MONTH_DAY" : "DAY";
    return {
      days,
      together: true,
      text: `until ${formatPartialDate(last, precision, { short: true })}`,
    };
  }
  const text = days === 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
  return { days, together: false, text };
}

/**
 * Snooze until the start of the day `days` out in the user's timezone.
 *
 * The arithmetic runs in calendar-date space rather than on milliseconds:
 * adding `days * MS_PER_DAY` across a DST fall-back gains an hour and lands on
 * the previous day.
 */
export function snoozeUntil(days: number, timeZone: string, now: Date = new Date()): Date {
  const target = addPlainDays(calendarDateInTz(now, timeZone), days);
  return zonedStartOfDay(target, timeZone);
}

export const CADENCE_PRESETS: ReadonlyArray<{ label: string; days: number | null }> = [
  { label: "No cadence", days: null },
  { label: "Weekly", days: 7 },
  { label: "Every 2 weeks", days: 14 },
  { label: "Monthly", days: 30 },
  { label: "Every 2 months", days: 60 },
  { label: "Quarterly", days: 90 },
  { label: "Twice a year", days: 182 },
  { label: "Yearly", days: 365 },
];

export function cadenceLabel(days: number | null | undefined): string {
  if (!days) return "No cadence";
  const preset = CADENCE_PRESETS.find((p) => p.days === days);
  return preset ? preset.label : `Every ${days} days`;
}
