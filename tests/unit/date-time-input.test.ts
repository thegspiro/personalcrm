import * as chrono from "chrono-node";
import { describe, expect, it } from "vitest";
import {
  formatLocalDateTime,
  formatLocalDateTimeLabel,
  instantInTz,
  localDateTimeFromDate,
  localDateTimeInTz,
  localTimeValue,
  parseLocalDateTime,
  parsingReference,
  shiftLocalDays,
  withLocalDate,
  withLocalTime,
} from "@/lib/date-time-input";

/**
 * The wall clock a `datetime-local` carries, taken apart and put back.
 *
 * The reason this is arithmetic on plain dates rather than on `Date` is in the
 * DST cases at the bottom: a shift that goes through a real instant lands an
 * hour out twice a year, and "when did this happen" is exactly the field
 * nobody re-reads afterwards.
 */
const NOON = { date: { year: 2026, month: 9, day: 11 }, hour: 12, minute: 0 };

describe("reading an input value", () => {
  it("round-trips a value through parse and format", () => {
    const parsed = parseLocalDateTime("2026-09-11T18:00");
    expect(parsed).toEqual({ date: { year: 2026, month: 9, day: 11 }, hour: 18, minute: 0 });
    expect(formatLocalDateTime(parsed!)).toBe("2026-09-11T18:00");
  });

  it("accepts the seconds a browser adds and drops them", () => {
    expect(parseLocalDateTime("2026-09-11T18:00:30")).toEqual({
      date: { year: 2026, month: 9, day: 11 },
      hour: 18,
      minute: 0,
    });
  });

  it("answers null for empty, half-typed and impossible values", () => {
    // A field being cleared passes through every one of these, and treating a
    // prefix as a date is how a picker commits a year nobody meant to type.
    for (const raw of ["", "   ", "2026-09-11", "2026-09-11T", "2026-09-11T1", "not a date"]) {
      expect(parseLocalDateTime(raw)).toBeNull();
    }
    // The day does not exist, so neither does the reading.
    expect(parseLocalDateTime("2026-02-31T10:00")).toBeNull();
    expect(parseLocalDateTime("2026-09-11T24:00")).toBeNull();
    expect(parseLocalDateTime("2026-09-11T10:60")).toBeNull();
  });

  it("pads every part on the way out", () => {
    expect(formatLocalDateTime({ date: { year: 2026, month: 1, day: 5 }, hour: 9, minute: 5 })).toBe(
      "2026-01-05T09:05",
    );
    expect(localTimeValue({ date: { year: 2026, month: 1, day: 5 }, hour: 9, minute: 5 })).toBe(
      "09:05",
    );
  });

  it("clamps a day its month does not have rather than emitting a blank field", () => {
    // An input shows nothing at all for 2026-02-31, which reads as the date
    // having been lost. The 28th is a visible answer.
    expect(
      formatLocalDateTime({ date: { year: 2026, month: 2, day: 31 }, hour: 8, minute: 0 }),
    ).toBe("2026-02-28T08:00");
  });

  it("answers null for an instant that is not one", () => {
    expect(localDateTimeFromDate(new Date("nonsense"))).toBeNull();
  });
});

describe("the value in words", () => {
  it("reads as a person would say it", () => {
    expect(formatLocalDateTimeLabel(NOON)).toBe("September 11, 2026 at 12:00 PM");
    expect(
      formatLocalDateTimeLabel({ date: { year: 2026, month: 1, day: 5 }, hour: 9, minute: 5 }),
    ).toBe("January 5, 2026 at 9:05 AM");
    expect(
      formatLocalDateTimeLabel({ date: { year: 2026, month: 3, day: 1 }, hour: 0, minute: 0 }),
    ).toBe("March 1, 2026 at 12:00 AM");
  });

  it("names the day it holds, not the renderer's day", () => {
    // A local `Date` here would read midnight as the previous evening for
    // anyone west of Greenwich, putting the label a day out.
    const previous = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(
        formatLocalDateTimeLabel({ date: { year: 2026, month: 3, day: 1 }, hour: 0, minute: 0 }),
      ).toBe("March 1, 2026 at 12:00 AM");
    } finally {
      process.env.TZ = previous;
    }
  });
});

describe("moving a day without moving the clock", () => {
  it("keeps the time of day", () => {
    expect(shiftLocalDays(NOON, -1)).toEqual({ ...NOON, date: { year: 2026, month: 9, day: 10 } });
    expect(shiftLocalDays(NOON, -7)).toEqual({ ...NOON, date: { year: 2026, month: 9, day: 4 } });
    expect(shiftLocalDays(NOON, -30)).toEqual({ ...NOON, date: { year: 2026, month: 8, day: 12 } });
  });

  it("crosses a year end", () => {
    const newYear = { date: { year: 2027, month: 1, day: 1 }, hour: 0, minute: 30 };
    expect(shiftLocalDays(newYear, -1).date).toEqual({ year: 2026, month: 12, day: 31 });
  });

  it("keeps the wall clock across a spring-forward, whatever zone the browser is in", () => {
    // 2026-03-08 is the US spring-forward. Measured as elapsed time, "one day
    // earlier" from Sunday 01:30 lands at 00:30 or 02:30 depending on the zone
    // and the direction. As calendar arithmetic there is one answer.
    const afterTransition = { date: { year: 2026, month: 3, day: 8 }, hour: 1, minute: 30 };
    const back = shiftLocalDays(afterTransition, -1);
    expect(back).toEqual({ date: { year: 2026, month: 3, day: 7 }, hour: 1, minute: 30 });
    expect(formatLocalDateTime(back)).toBe("2026-03-07T01:30");
  });
});

describe("replacing one half of the value", () => {
  it("puts a new day on the time already chosen", () => {
    expect(withLocalDate(NOON, { year: 1999, month: 12, day: 31 })).toEqual({
      date: { year: 1999, month: 12, day: 31 },
      hour: 12,
      minute: 0,
    });
  });

  it("puts a new time on the day already chosen", () => {
    expect(withLocalTime(NOON, "18:45")).toEqual({ ...NOON, hour: 18, minute: 45 });
    expect(withLocalTime(NOON, "18:45:00")).toEqual({ ...NOON, hour: 18, minute: 45 });
  });

  it("refuses a time it cannot read, so a field being cleared commits nothing", () => {
    for (const raw of ["", "18", "18:", "1845", "25:00", "18:61"]) {
      expect(withLocalTime(NOON, raw)).toBeNull();
    }
  });
});

describe("a wall clock in the account's zone", () => {
  const NY = "America/New_York";

  it("reads an instant on the account's clock, whatever zone the code runs in", () => {
    // 00:30 UTC on the 4th is 7:30 the evening before in New York.
    expect(localDateTimeInTz(new Date("2026-12-04T00:30:00.000Z"), NY)).toEqual({
      date: { year: 2026, month: 12, day: 3 },
      hour: 19,
      minute: 30,
    });
    expect(localDateTimeInTz(new Date("nonsense"), NY)).toBeNull();
  });

  it("turns the wall clock back into the same instant", () => {
    const evening = { date: { year: 2026, month: 12, day: 3 }, hour: 19, minute: 30 };
    expect(instantInTz(evening, NY).toISOString()).toBe("2026-12-04T00:30:00.000Z");
    // And in a zone the other side of the date line from it.
    expect(instantInTz(evening, "Pacific/Auckland").toISOString()).toBe(
      "2026-12-03T06:30:00.000Z",
    );
  });

  it("round-trips, so saving an edit form untouched moves nothing", () => {
    for (const iso of [
      "2026-07-01T03:15:00.000Z",
      "2026-12-31T23:59:00.000Z",
      // Either side of New York's spring-forward and fall-back.
      "2026-03-08T06:30:00.000Z",
      "2026-03-08T07:30:00.000Z",
      "2026-11-01T05:30:00.000Z",
    ]) {
      const wall = localDateTimeInTz(new Date(iso), NY)!;
      expect(instantInTz(wall, NY).toISOString()).toBe(iso);
    }
  });

  it("places a time in the skipped hour an hour on, and the repeated hour first", () => {
    // 02:30 on 8 March 2026 does not happen in New York.
    expect(
      instantInTz({ date: { year: 2026, month: 3, day: 8 }, hour: 2, minute: 30 }, NY).toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");
    // 01:30 on 1 November happens twice; the first is still on daylight time.
    expect(
      instantInTz({ date: { year: 2026, month: 11, day: 1 }, hour: 1, minute: 30 }, NY).toISOString(),
    ).toBe("2026-11-01T05:30:00.000Z");
  });
});

describe("the day a typed phrase is read against", () => {
  it("is the account's today, so \"yesterday\" agrees with stepping back a day", () => {
    // 02:00 UTC on the 4th: still the 3rd in New York, already the 4th in UTC.
    const now = new Date("2026-12-04T02:00:00.000Z");
    const reference = parsingReference(now, "America/New_York");
    const typed = chrono.parse("yesterday", reference, { forwardDate: false })[0].start;
    const stepped = shiftLocalDays(localDateTimeInTz(now, "America/New_York")!, -1);

    expect({ year: typed.get("year"), month: typed.get("month"), day: typed.get("day") }).toEqual(
      stepped.date,
    );
    expect(stepped.date.day).toBe(2);
  });

  it("is the bare instant where there is no account zone to ask", () => {
    const now = new Date("2026-12-04T02:00:00.000Z");
    expect(parsingReference(now, null)).toBe(now);
  });
});
