import { MS_PER_DAY, type PlainDate } from "./dates";

/**
 * The rules behind the partner card and the partner lines in the digest.
 *
 * Pure: no Prisma and no clock. Callers pass the account's local day.
 */

/** Thursday: late enough to know the weekend is empty, early enough to book. */
const OUTING_WEEKDAY = 4;

/** An outing is only suggested when nothing is arranged this many days ahead. */
export const OUTING_LOOKAHEAD_DAYS = 7;

/** Whole days since the epoch, for a day that already has its timezone applied. */
function dayNumber(day: PlainDate): number {
  return Math.floor(Date.UTC(day.year, day.month - 1, day.day) / MS_PER_DAY);
}

/** Whether today is the one day a week the digest may suggest an outing. */
export function isOutingDay(today: PlainDate): boolean {
  return new Date(dayNumber(today) * MS_PER_DAY).getUTCDay() === OUTING_WEEKDAY;
}

/** Ideas saved for this person first, then the ones saved for anyone. */
export function ideasForPartner<T extends { contactId: string | null }>(
  ideas: T[],
  partnerId: string,
): T[] {
  return [
    ...ideas.filter((idea) => idea.contactId === partnerId),
    ...ideas.filter((idea) => idea.contactId === null),
  ];
}

/**
 * This week's idea: the list in order, one a week, then round again.
 *
 * Worked out from the week rather than remembered, so a retried digest names
 * the same idea it named the first time and nothing has to be stored. Ideas
 * saved for this person are used before the ones saved for anyone.
 */
export function pickOuting<T extends { contactId: string | null }>(
  ideas: T[],
  partnerId: string,
  today: PlainDate,
): T | null {
  const own = ideas.filter((idea) => idea.contactId === partnerId);
  const pool = own.length > 0 ? own : ideas.filter((idea) => idea.contactId === null);
  if (pool.length === 0) return null;
  return pool[Math.floor(dayNumber(today) / 7) % pool.length] ?? null;
}

/**
 * What a yearly date comes to this time: "turns 36", "5 years", or nothing
 * when the year was never given.
 */
export function yearsLabel(turning: number | null, isBirthday: boolean): string | null {
  if (turning === null || turning <= 0) return null;
  if (isBirthday) return `turns ${turning}`;
  return `${turning} ${turning === 1 ? "year" : "years"}`;
}

/** "today", "tomorrow", "in 12 days". */
export function daysAwayLabel(days: number): string {
  if (days <= 0) return "today";
  if (days === 1) return "tomorrow";
  return `in ${days} days`;
}
