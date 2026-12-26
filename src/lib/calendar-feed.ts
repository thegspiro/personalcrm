/**
 * Turning calendar entries into subscribable events.
 *
 * The grid and the feed answer to different shapes. A grid has squares, so a
 * fortnight away is a chip on each of fourteen of them; a calendar client
 * understands a span, so the days are folded back into one event here. A grid
 * has no length, so a plan at seven is just a chip in Friday's square; a client
 * wants a start and possibly an end.
 *
 * Deliberately structural rather than importing `CalendarEntry` from the query
 * layer: `src/lib` stays free of anything that reaches a database, and
 * `CalendarEntry` satisfies this interface by shape.
 */
import { plainDateKey, zonedTimeOfDay, type PlainDate } from "@/lib/dates";
import type { IcsEvent } from "@/lib/export/ics";

export type FeedKind = "plan" | "date" | "task" | "happening" | "interaction";

export interface FeedEntry {
  id: string;
  kind: FeedKind;
  day: PlainDate;
  title: string;
  contact: { firstName: string; lastName: string | null } | null;
  minute: number | null;
  durationMinutes: number | null;
  note: string | null;
}

/**
 * What a subscription carries.
 *
 * An interaction is carried only when it ran past its first day — a trip, a
 * visit — which is decided per entry by `isInteractionSpan` below rather than
 * by kind. A single conversation is left out: it has already happened, a
 * calendar you subscribe to is for what is coming and what is under way, and
 * it is the one kind that would otherwise fill the window with history.
 */
const FEED_KINDS: ReadonlySet<FeedKind> = new Set<FeedKind>([
  "plan",
  "date",
  "task",
  "happening",
]);

function displayName(contact: FeedEntry["contact"]): string | null {
  if (!contact) return null;
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim();
  return name === "" ? null : name;
}

/**
 * The line a calendar shows.
 *
 * A date's title is its bare label — "Birthday", "Anniversary" — which is
 * useless in a calendar that is not otherwise about this app. The person is
 * what makes it meaningful, so the name is folded in wherever the entry has
 * one and the title does not already carry it.
 */
function summaryFor(entry: FeedEntry): string {
  const name = displayName(entry.contact);
  if (!name) return entry.title;
  if (entry.title.includes(name)) return entry.title;
  return `${entry.title} — ${name}`;
}

/**
 * The stable half of an expanded entry's id.
 *
 * `getCalendarEntries` suffixes `@<day>` onto the kinds it expands — a
 * recurring date, a happening covering several days. Everything before it
 * identifies the row, which is what a UID has to be stable against so a
 * refetch updates the event rather than duplicating it.
 */
export function entryRowKey(id: string): string {
  const at = id.lastIndexOf("@");
  return at === -1 ? id : id.slice(0, at);
}

/**
 * Whether an interaction entry is one day of something that ran for several.
 *
 * `getCalendarEntries` gives an interaction the `@<day>` suffix only when it
 * expands it across the days it covers, so the suffix is the mark of a span.
 * One with an end on the day it started arrives unsuffixed, as a moment, and
 * is left out with the rest of them.
 */
function isInteractionSpan(entry: FeedEntry): boolean {
  return entry.kind === "interaction" && entry.id !== entryRowKey(entry.id);
}

/** The kinds that arrive as a chip per day and leave as one event. */
function isFolded(entry: FeedEntry): boolean {
  return entry.kind === "happening" || entry.kind === "interaction";
}

/**
 * Fold per-day entries back into the span they came from: a happening, or an
 * interaction that ran past its first day.
 *
 * Keyed on the row rather than the title: two people can be away under the
 * same words, and merging those would put one person's trip on the other's
 * dates. The days are already clamped to the window by the query, so the span
 * this recovers is the visible part of the trip, not necessarily the whole of
 * it — which is the right answer for a bounded feed.
 *
 * An interaction's span is made all-day here. Its first day arrives carrying
 * the minute it started and the days after carry a qualifier, both of which
 * suit a grid and neither of which suits one event: an end is a day, not a
 * time, so a start time with no end time would draw a trip as an instant, and
 * the qualifier would come and go depending on whether the window happened to
 * clip the first day.
 */
function foldSpans(entries: readonly FeedEntry[]): FeedEntry[] {
  const spans = new Map<string, { entry: FeedEntry; last: PlainDate }>();
  const out: FeedEntry[] = [];

  for (const entry of entries) {
    if (!isFolded(entry)) {
      out.push(entry);
      continue;
    }
    const key = entryRowKey(entry.id);
    const seen = spans.get(key);
    if (!seen) {
      const folded: FeedEntry =
        entry.kind === "interaction"
          ? { ...entry, id: key, minute: null, durationMinutes: null, note: null }
          : { ...entry, id: key };
      const span = { entry: folded, last: entry.day };
      spans.set(key, span);
      out.push(span.entry);
      continue;
    }
    // Entries arrive sorted by day, but the comparison is done rather than
    // assumed: a fold that trusts the order silently shortens a trip if the
    // caller ever sorts differently.
    if (plainDateKey(entry.day) > plainDateKey(seen.last)) seen.last = entry.day;
    if (plainDateKey(entry.day) < plainDateKey(seen.entry.day)) seen.entry.day = entry.day;
  }

  return out.map((entry) => {
    if (!isFolded(entry)) return entry;
    const span = spans.get(entry.id);
    return span && plainDateKey(span.last) !== plainDateKey(entry.day)
      ? { ...entry, lastDay: span.last }
      : entry;
  }) as FeedEntry[];
}

/** Internal: a folded span carries the last day it covers. */
type Folded = FeedEntry & { lastDay?: PlainDate };

/**
 * Every entry a calendar client should see, as iCalendar events.
 *
 * `timezone` resolves a plan's local wall-clock minute into an instant. The
 * account's zone is the only correct one: the minute was recorded as a reading
 * off a clock in that zone, and resolving it anywhere else moves the
 * appointment.
 */
export function toFeedEvents(
  entries: readonly FeedEntry[],
  timezone: string,
): IcsEvent[] {
  const wanted = entries.filter(
    (entry) => FEED_KINDS.has(entry.kind) || isInteractionSpan(entry),
  );

  return foldSpans(wanted).map((raw): IcsEvent => {
    const entry = raw as Folded;
    const base: IcsEvent = {
      uid: `personalcrm-${entry.id}`,
      summary: summaryFor(entry),
      description: entry.note,
      date: entry.day,
      // Every entry reaching here has already been placed on a real day by the
      // query, which drops anything too vague to put on a calendar. Saying DAY
      // is therefore a statement about this event, not an assumption about the
      // record behind it.
      precision: "DAY",
      // One-off. A recurring important date arrives already expanded into an
      // occurrence per year in the window, so emitting an RRULE as well would
      // put a second, endless copy of every birthday on top of the first.
      recurrence: "NONE",
    };

    if (entry.minute !== null) {
      const start = zonedTimeOfDay(entry.day, entry.minute, timezone);
      return {
        ...base,
        timed: {
          start,
          end:
            entry.durationMinutes && entry.durationMinutes > 0
              ? new Date(start.getTime() + entry.durationMinutes * 60_000)
              : undefined,
        },
      };
    }

    return entry.lastDay ? { ...base, lastDate: entry.lastDay } : base;
  });
}
