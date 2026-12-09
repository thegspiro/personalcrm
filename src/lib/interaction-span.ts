/**
 * Interactions that run past the day they start: a trip, a weekend away.
 *
 * Nearly every interaction is a single moment and carries no end. One that does
 * keeps `occurredAt` as its start — that is what sorts it, sequences it and
 * decides whether it has happened yet — and adds `endsOn`, the last calendar
 * day it covers in the account's timezone.
 *
 * The end is what the keep-in-touch clock counts from: a week away with someone
 * is contact on every day of it, so the cadence runs from when you parted, not
 * from when you set off. It counts as soon as the interaction has *started*,
 * which puts the last-contact instant in the future until the trip's last day;
 * `lastContactLabel` in `cadence.ts` is what words that honestly.
 *
 * Pure: no Prisma, no request context, and every conversion takes a timezone.
 */
import {
  type PlainDate,
  addPlainDays,
  calendarDateInTz,
  diffPlainDays,
  parsePlainDate,
  zonedTimeOfDay,
} from "./dates";
import { formatPartialDate } from "./date-precision";

/**
 * The longest an interaction may run, in days after the one it starts on.
 *
 * A bound because the end date moves a reminder: a mistyped year would
 * otherwise push someone's next check-in out by decades without a word, which
 * is the failure the overdue list exists to prevent. A year is far longer than
 * anything logged as one interaction — a posting abroad is a life event.
 */
export const MAX_SPAN_DAYS = 366;

export type EndsOnInput =
  | { ok: true; endsOn: PlainDate | null }
  | { ok: false; error: string };

/**
 * Read a submitted end day against the moment the interaction starts.
 *
 * Blank is no end. An end on the start day is no end either: it says nothing
 * the start does not, and storing it would make a single evening read as a
 * span everywhere a span is drawn. Anything unreadable, earlier than the start
 * or implausibly far out is refused rather than dropped, because a silently
 * ignored end date is a reminder that fires from the wrong day.
 */
export function resolveEndsOn(
  raw: string | null | undefined,
  occurredAt: Date,
  timeZone: string,
): EndsOnInput {
  const text = raw?.trim();
  if (!text) return { ok: true, endsOn: null };

  const end = parsePlainDate(text);
  if (!end) return { ok: false, error: "That end date is not a date." };

  const start = calendarDateInTz(occurredAt, timeZone);
  const days = diffPlainDays(start, end);
  if (days < 0) return { ok: false, error: "It can't end before it starts." };
  if (days === 0) return { ok: true, endsOn: null };
  if (days > MAX_SPAN_DAYS) {
    return { ok: false, error: "That end date is more than a year after the start." };
  }
  return { ok: true, endsOn: end };
}

/**
 * The instant an interaction ending on `endsOn` counts as the last contact:
 * local noon of that day in `timeZone`.
 *
 * Noon, not the last moment of the day, because of what is done with it next.
 * `computeNextTouchAt` adds the cadence as whole 24-hour blocks, and a day is
 * not always 24 hours long: from 23:59 on 1 March, seven blocks across New
 * York's spring-forward land at 00:59 on the 9th, so a weekly reminder came due
 * a calendar day late. An hour either way from noon stays on the same day.
 * Quick add files a day-only entry at noon for the same reason.
 *
 * Nothing reads the hour. Every consumer compares calendar days in the
 * account's zone, and on those this is simply "the end day".
 */
export function spanContactInstant(endsOn: PlainDate, timeZone: string): Date {
  return zonedTimeOfDay(endsOn, 12 * 60, timeZone);
}

/**
 * The last contact a history amounts to.
 *
 * `latestStart` is the newest start among interactions that have begun, and
 * `latestEnd` the newest end day among those same interactions. Taking the two
 * maxima separately is exact, not an approximation: an end day is always after
 * the day its own interaction starts, so the latest of every row's later
 * instant is the later of the two maxima.
 */
export function lastContactInstant(
  latestStart: Date | null,
  latestEnd: PlainDate | null,
  timeZone: string,
): Date | null {
  if (!latestEnd) return latestStart;
  const end = spanContactInstant(latestEnd, timeZone);
  return latestStart && latestStart.getTime() > end.getTime() ? latestStart : end;
}

/**
 * An end day as it reads beside its start: "Dec 10", or "Jan 3, 2027" when the
 * interaction crosses into another year.
 */
export function formatSpanEnd(start: PlainDate, end: PlainDate): string {
  return formatPartialDate(end, start.year === end.year ? "MONTH_DAY" : "DAY", { short: true });
}
