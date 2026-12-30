/**
 * Timezone-aware calendar math, implemented on Intl so we don't need a tz
 * database dependency. Everything here is pure and unit-tested.
 *
 * Two kinds of value show up in this app and they are NOT interchangeable:
 *
 *  * Instants  — `Interaction.occurredAt`, `Contact.nextTouchAt`. Real points in
 *    time; converting them to a calendar day requires the user's timezone.
 *  * Plain dates — anything stored as MySQL DATE (`ImportantDate.date`,
 *    `Task.dueDate`). Prisma hands these back as UTC midnight, and they must be
 *    read with the UTC getters so a birthday never drifts a day.
 */

export const MS_PER_DAY = 86_400_000;

export interface PlainDate {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
}

const partsCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  let fmt = partsCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Milliseconds that `timeZone` is ahead of UTC at the given instant. */
export function tzOffsetMs(instant: Date, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const v: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = Number(p.value);
  const asIfUtc = Date.UTC(v.year, v.month - 1, v.day, v.hour, v.minute, v.second);
  // Drop sub-second precision on both sides so the difference is a clean offset.
  return asIfUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/**
 * The wall-clock minute past midnight an instant reads as, in `timeZone`.
 *
 * Read off the clock, not measured from midnight. Subtracting the day's start
 * gives *elapsed* minutes, and on the two days a year that are not 24 hours
 * long those are different numbers: after New York's fall-back, 7:30 PM is
 * 20½ hours after local midnight and would read as 8:30 PM; after
 * spring-forward it would read an hour early. Invariant 2 is about anchoring
 * to the account's zone, and this is the half of it that a duration cannot do.
 */
export function zonedMinuteOfDay(instant: Date, timeZone: string): number {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const v: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = Number(p.value);
  return v.hour * 60 + v.minute;
}

/** The calendar date an instant falls on, as seen in `timeZone`. */
export function calendarDateInTz(instant: Date, timeZone: string): PlainDate {
  const parts = formatterFor(timeZone).formatToParts(instant);
  const v: Record<string, number> = {};
  for (const p of parts) if (p.type !== "literal") v[p.type] = Number(p.value);
  return { year: v.year, month: v.month, day: v.day };
}

/**
 * The instant at which the given calendar day begins in `timeZone`.
 *
 * The offset depends on the answer, so the answer has to be searched for.
 * Guessing from the offset at the target instant and correcting once is not
 * enough, because a transition near midnight breaks it in two opposite ways:
 *
 *  * The clocks jump over midnight, so 00:00 never happens and the day starts
 *    at the transition — Santiago on 2026-09-06 begins at 01:00.
 *  * The clocks roll back through midnight, so 00:00 happens twice and the day
 *    starts at the first — Casey on 2019-03-17 begins three hours before the
 *    guesses find it, and Amman on 2000-09-29 an hour before.
 *
 * So take the offsets in play a day either side as well, and keep the earliest
 * candidate that actually lands on the day asked for. Earliest is safe: any
 * instant whose local date is `date` is at or after the true start, because an
 * earlier one would read as the previous day.
 */
export function zonedStartOfDay(date: PlainDate, timeZone: string): Date {
  const naive = Date.UTC(date.year, date.month - 1, date.day, 0, 0, 0, 0);
  const offsets = [
    tzOffsetMs(new Date(naive - MS_PER_DAY), timeZone),
    tzOffsetMs(new Date(naive), timeZone),
    tzOffsetMs(new Date(naive + MS_PER_DAY), timeZone),
  ];
  // The correction pass the naive guess needs when the offset changes between
  // the two, which the day-either-side probes can miss on a short transition.
  offsets.push(tzOffsetMs(new Date(naive - offsets[1]), timeZone));

  let start: number | null = null;
  for (const offset of offsets) {
    const candidate = naive - offset;
    if (start !== null && candidate >= start) continue;
    const landed = calendarDateInTz(new Date(candidate), timeZone);
    if (landed.year === date.year && landed.month === date.month && landed.day === date.day) {
      start = candidate;
    }
  }
  // Unreachable for any real zone: one of the offsets in play produces it.
  return new Date(start ?? naive - offsets[1]);
}

/**
 * The instant at which a local wall-clock minute of `date` occurs in `timeZone`.
 *
 * The wall clock is searched for, not counted to. Adding the minute count to
 * the day's start is only the same answer when the day is 24 hours long: on a
 * fall-back day it is an hour early for everything after the transition, so
 * asking for 19:30 on 2026-11-01 in New York returned 18:30 — a reminder an
 * hour out, one day a year. The search is `zonedStartOfDay`'s, with the same
 * earliest-candidate rule, applied to the whole wall clock rather than to
 * midnight: keep only an instant whose *actual* offset is the one that produced
 * it, because that is what makes its local reading the time asked for.
 *
 * The two transitions then fall out of the search rather than out of
 * arithmetic:
 *
 *  * Clocks roll back, so a local time in the repeated hour happens twice —
 *    two offsets satisfy it and 01:30 takes the first.
 *  * Clocks jump forward, so a local time in the skipped hour never happens —
 *    no offset satisfies it, and the elapsed-time answer stands in, putting
 *    02:30 at 03:30 the way calendar apps do.
 *
 * A minute outside 0-1439 is not rejected: it names no wall clock, so it falls
 * to the elapsed-time answer, and a caller meaning "the end of the day" can say
 * 1440. Storage validates the range instead.
 */
export function zonedTimeOfDay(date: PlainDate, minute: number, timeZone: string): Date {
  const elapsed = new Date(zonedStartOfDay(date, timeZone).getTime() + minute * 60_000);

  const naive = Date.UTC(date.year, date.month - 1, date.day, 0, 0, 0, 0) + minute * 60_000;
  const offsets = [
    tzOffsetMs(new Date(naive - MS_PER_DAY), timeZone),
    tzOffsetMs(new Date(naive), timeZone),
    tzOffsetMs(new Date(naive + MS_PER_DAY), timeZone),
    tzOffsetMs(elapsed, timeZone),
  ];

  let best: number | null = null;
  for (const offset of offsets) {
    const candidate = naive - offset;
    if (best !== null && candidate >= best) continue;
    if (tzOffsetMs(new Date(candidate), timeZone) === offset) best = candidate;
  }
  return best === null ? elapsed : new Date(best);
}

export function startOfDayInTz(instant: Date, timeZone: string): Date {
  return zonedStartOfDay(calendarDateInTz(instant, timeZone), timeZone);
}

/** The final instant of the calendar day containing `instant` in `timeZone`. */
export function endOfDayInTz(instant: Date, timeZone: string): Date {
  const tomorrow = addPlainDays(calendarDateInTz(instant, timeZone), 1);
  return new Date(zonedStartOfDay(tomorrow, timeZone).getTime() - 1);
}

/** Read a MySQL DATE column (Prisma gives UTC midnight) as a plain calendar date. */
export function plainDateFromDb(value: Date): PlainDate {
  return {
    year: value.getUTCFullYear(),
    month: value.getUTCMonth() + 1,
    day: value.getUTCDate(),
  };
}

/** Build a value suitable for writing back into a MySQL DATE column. */
export function plainDateToDb(date: PlainDate): Date {
  return new Date(Date.UTC(date.year, date.month - 1, date.day));
}

export function plainDateKey(date: PlainDate): string {
  const m = String(date.month).padStart(2, "0");
  const d = String(date.day).padStart(2, "0");
  return `${date.year}-${m}-${d}`;
}

export function parsePlainDate(key: string): PlainDate | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  // Reject dates like 2025-02-30 that would silently roll over.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCMonth() + 1 !== month || probe.getUTCDate() !== day) return null;
  return { year, month, day };
}

export function addPlainDays(date: PlainDate, days: number): PlainDate {
  const t = Date.UTC(date.year, date.month - 1, date.day) + days * MS_PER_DAY;
  return plainDateFromDb(new Date(t));
}

/**
 * The range MariaDB's `DATE` can hold.
 *
 * A bound outside it is not a wide query — the server rejects the statement,
 * so a page that reaches past either end fails rather than returning
 * everything. Any query that widens a window on its own account has to clamp
 * the result: the caller cannot be expected to know how far a prefilter
 * reaches back, and asking it to is how the calendar's month parser came to be
 * guarding a number it could not see.
 */
export const MIN_DB_DATE: PlainDate = { year: 1000, month: 1, day: 1 };
export const MAX_DB_DATE: PlainDate = { year: 9999, month: 12, day: 31 };

/** Pull a bound back inside what the database can store. */
export function clampToDbDate(date: PlainDate): PlainDate {
  if (diffPlainDays(MIN_DB_DATE, date) < 0) return MIN_DB_DATE;
  if (diffPlainDays(date, MAX_DB_DATE) < 0) return MAX_DB_DATE;
  return date;
}

/** Whole calendar days from `from` to `to`; negative when `to` is earlier. */
export function diffPlainDays(from: PlainDate, to: PlainDate): number {
  const a = Date.UTC(from.year, from.month - 1, from.day);
  const b = Date.UTC(to.year, to.month - 1, to.day);
  return Math.round((b - a) / MS_PER_DAY);
}

export function comparePlainDates(a: PlainDate, b: PlainDate): number {
  return diffPlainDays(b, a) === 0 ? 0 : diffPlainDays(a, b) > 0 ? -1 : 1;
}

export function todayInTz(timeZone: string, now: Date = new Date()): PlainDate {
  return calendarDateInTz(now, timeZone);
}

/**
 * The moment to store for something that carries a day and no time: noon, which
 * no timezone or clock change can push onto another date.
 *
 * Except on the morning of that very day, when noon has not come yet. A future
 * interaction is not contact, so "coffee with Sarah" typed at nine left her
 * overdue until lunchtime. Then it is now, which is still the right day.
 */
export function instantForDay(date: PlainDate, timeZone: string, now: Date = new Date()): Date {
  const noon = new Date(zonedStartOfDay(date, timeZone).getTime() + 12 * 3_600_000);
  const isToday = comparePlainDates(date, calendarDateInTz(now, timeZone)) === 0;
  return isToday && noon > now ? now : noon;
}

export type Recurrence = "NONE" | "ANNUAL" | "MONTHLY";
export type OccurrencePrecision = "DAY" | "MONTH" | "YEAR" | "MONTH_DAY";

export interface OccurrenceWindow {
  from: PlainDate;
  to: PlainDate;
}

/**
 * Project a stored important date into an inclusive calendar window.
 *
 * This is the single recurrence policy used by every surface. Only dates with
 * a known month and day can recur: projecting a month- or year-only value
 * would invent precision. `today` is deliberately separate from the display
 * window so callers cannot accidentally turn a past one-time date into an
 * upcoming item by asking for a historical range.
 */
export function projectDateOccurrences(
  anchor: PlainDate,
  precision: OccurrencePrecision,
  recurrence: Recurrence,
  today: PlainDate,
  window: OccurrenceWindow,
): PlainDate[] {
  if (diffPlainDays(window.from, window.to) < 0) return [];

  const from = diffPlainDays(today, window.from) >= 0 ? window.from : today;
  if (diffPlainDays(from, window.to) < 0) return [];

  if (recurrence === "NONE") {
    const end =
      precision === "YEAR"
        ? { year: anchor.year, month: 12, day: 31 }
        : precision === "MONTH"
          ? { ...anchor, day: daysInMonth(anchor.year, anchor.month) }
          : anchor;
    if (diffPlainDays(from, end) < 0 || diffPlainDays(anchor, window.to) < 0) return [];
    // A partial one-time date has no honest exact day. Use the first possible
    // day still inside the requested window as its sort/distance key; callers
    // retain the stored anchor and precision for display.
    return [diffPlainDays(from, anchor) >= 0 ? anchor : from];
  }

  if (precision === "YEAR" || precision === "MONTH") return [];

  const occurrences: PlainDate[] = [];
  if (recurrence === "ANNUAL") {
    for (let year = from.year; year <= window.to.year; year++) {
      const candidate = clampToMonth(year, anchor.month, anchor.day);
      if (diffPlainDays(from, candidate) >= 0 && diffPlainDays(candidate, window.to) >= 0) {
        occurrences.push(candidate);
      }
    }
    return occurrences;
  }

  let year = from.year;
  let month = from.month;
  while (year < window.to.year || (year === window.to.year && month <= window.to.month)) {
    const candidate = clampToMonth(year, month, anchor.day);
    if (diffPlainDays(from, candidate) >= 0 && diffPlainDays(candidate, window.to) >= 0) {
      occurrences.push(candidate);
    }
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return occurrences;
}

/**
 * The next time a recurring date lands on or after `from`.
 *
 * Feb 29 on a common year is observed on Feb 28, and monthly recurrences that
 * name a day the month doesn't have clamp to that month's last day — the same
 * convention calendar apps use.
 */
export function nextOccurrence(
  anchor: PlainDate,
  from: PlainDate,
  recurrence: Recurrence = "ANNUAL",
): PlainDate | null {
  if (recurrence === "NONE") {
    return diffPlainDays(from, anchor) >= 0 ? anchor : null;
  }
  return projectDateOccurrences(anchor, "DAY", recurrence, from, {
    from,
    to: { year: from.year + 8, month: 12, day: 31 },
  })[0] ?? null;
}

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function clampToMonth(year: number, month: number, day: number): PlainDate {
  return { year, month, day: Math.min(day, daysInMonth(year, month)) };
}

/**
 * Pull a day back into its month: February 31st becomes the 28th, or the 29th
 * on a leap year. Anything that assembles a date field by field needs this,
 * because month and day are chosen separately and nothing stops the pair from
 * naming a day that does not exist.
 */
export function clampPlainDate(date: PlainDate): PlainDate {
  return clampToMonth(date.year, date.month, date.day);
}

/** Age (or years elapsed) on the given date, or null when the year is unknown. */
export function yearsBetween(anchor: PlainDate, on: PlainDate): number {
  let years = on.year - anchor.year;
  if (on.month < anchor.month || (on.month === anchor.month && on.day < anchor.day)) {
    years -= 1;
  }
  return years;
}
