import { describe, expect, it } from "vitest";
import {
  MAX_SPAN_DAYS,
  formatSpanEnd,
  lastContactInstant,
  resolveEndsOn,
  spanContactInstant,
} from "@/lib/interaction-span";
import { computeNextTouchAt, lastContactLabel } from "@/lib/cadence";
import { calendarDateInTz } from "@/lib/dates";

/**
 * An interaction that runs past the day it starts.
 *
 * The end day is what the keep-in-touch clock counts from, so every rule here
 * is a rule about when a reminder fires: an end read in the wrong zone, kept
 * before its start or accepted from a typo each move one silently.
 */

const NY = "America/New_York";
/** 7pm on 3 December in New York — already the 4th in UTC. */
const START = new Date("2026-12-04T00:00:00.000Z");

describe("resolveEndsOn", () => {
  it("is no end when the field is blank or absent", () => {
    expect(resolveEndsOn(undefined, START, NY)).toEqual({ ok: true, endsOn: null });
    expect(resolveEndsOn("   ", START, NY)).toEqual({ ok: true, endsOn: null });
  });

  it("keeps an end on a later day", () => {
    expect(resolveEndsOn("2026-12-10", START, NY)).toEqual({
      ok: true,
      endsOn: { year: 2026, month: 12, day: 10 },
    });
  });

  it("treats an end on the start day as no end", () => {
    expect(resolveEndsOn("2026-12-03", START, NY)).toEqual({ ok: true, endsOn: null });
  });

  it("compares against the start day in the account's zone, not UTC", () => {
    // The start is the 3rd in New York and the 4th in UTC. Read in UTC, an end
    // on the 4th would be the start day and be dropped.
    expect(resolveEndsOn("2026-12-04", START, NY)).toEqual({
      ok: true,
      endsOn: { year: 2026, month: 12, day: 4 },
    });
    expect(resolveEndsOn("2026-12-04", START, "UTC")).toEqual({ ok: true, endsOn: null });
  });

  it("refuses an end before the start rather than dropping it", () => {
    expect(resolveEndsOn("2026-12-02", START, NY)).toMatchObject({ ok: false });
  });

  it("refuses something that is not a date", () => {
    expect(resolveEndsOn("next week", START, NY)).toMatchObject({ ok: false });
    expect(resolveEndsOn("2026-02-31", START, NY)).toMatchObject({ ok: false });
  });

  it("refuses an end a mistyped year away, and allows the longest real one", () => {
    expect(resolveEndsOn("2062-12-10", START, NY)).toMatchObject({ ok: false });
    // 3 December 2026 + 366 days.
    expect(MAX_SPAN_DAYS).toBe(366);
    expect(resolveEndsOn("2027-12-04", START, NY)).toMatchObject({ ok: true });
    expect(resolveEndsOn("2027-12-05", START, NY)).toMatchObject({ ok: false });
  });
});

describe("spanContactInstant", () => {
  it("is local noon of the end day in the account's zone", () => {
    expect(spanContactInstant({ year: 2026, month: 12, day: 10 }, NY).toISOString()).toBe(
      "2026-12-10T17:00:00.000Z",
    );
    expect(
      spanContactInstant({ year: 2026, month: 12, day: 10 }, "Pacific/Auckland").toISOString(),
    ).toBe("2026-12-09T23:00:00.000Z");
  });

  it("keeps a cadence on the right calendar day across spring-forward", () => {
    // A trip ending 1 March 2026 in New York, on a weekly cadence. The clocks
    // go forward on the 8th, so seven 24-hour blocks are an hour longer than
    // seven calendar days. Counted from the last moment of the 1st that landed
    // at 00:59 on the 9th — a day late. From noon it lands at 13:00 on the 8th.
    const next = computeNextTouchAt({
      cadenceDays: 7,
      lastInteractionAt: spanContactInstant({ year: 2026, month: 3, day: 1 }, NY),
      snoozedUntil: null,
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    });
    expect(calendarDateInTz(next!, NY)).toEqual({ year: 2026, month: 3, day: 8 });
  });

  it("keeps a cadence on the right calendar day across fall-back", () => {
    const next = computeNextTouchAt({
      cadenceDays: 7,
      lastInteractionAt: spanContactInstant({ year: 2026, month: 10, day: 28 }, NY),
      snoozedUntil: null,
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
    });
    expect(calendarDateInTz(next!, NY)).toEqual({ year: 2026, month: 11, day: 4 });
  });
});

describe("lastContactInstant", () => {
  const start = new Date("2026-12-03T17:00:00.000Z");

  it("is the latest start when nothing has an end", () => {
    expect(lastContactInstant(start, null, NY)).toBe(start);
    expect(lastContactInstant(null, null, NY)).toBeNull();
  });

  it("is the end day when that is later", () => {
    expect(lastContactInstant(start, { year: 2026, month: 12, day: 10 }, NY)?.toISOString()).toBe(
      "2026-12-10T17:00:00.000Z",
    );
  });

  it("stays with a later single interaction over an older trip's end", () => {
    const later = new Date("2026-12-20T17:00:00.000Z");
    expect(lastContactInstant(later, { year: 2026, month: 12, day: 10 }, NY)).toBe(later);
  });
});

describe("formatSpanEnd", () => {
  it("leaves the year off inside one year and names it across two", () => {
    expect(formatSpanEnd({ year: 2026, month: 12, day: 3 }, { year: 2026, month: 12, day: 10 })).toBe(
      "Dec 10",
    );
    expect(formatSpanEnd({ year: 2026, month: 12, day: 28 }, { year: 2027, month: 1, day: 3 })).toBe(
      "Jan 3, 2027",
    );
  });
});

describe("lastContactLabel", () => {
  const now = new Date("2026-12-09T15:00:00.000Z");

  it("is null when nothing has been logged", () => {
    expect(lastContactLabel(null, NY, now)).toBeNull();
  });

  it("counts calendar days for something in the past", () => {
    expect(lastContactLabel(new Date("2026-12-09T13:00:00.000Z"), NY, now)).toMatchObject({
      days: 0,
      together: false,
      text: "today",
    });
    expect(lastContactLabel(new Date("2026-12-08T13:00:00.000Z"), NY, now)?.text).toBe("yesterday");
    expect(lastContactLabel(new Date("2026-11-27T13:00:00.000Z"), NY, now)?.text).toBe("12 days ago");
  });

  it("names the end day while a trip is under way, never a negative count", () => {
    const end = spanContactInstant({ year: 2026, month: 12, day: 12 }, NY);
    expect(lastContactLabel(end, NY, now)).toEqual({
      days: -3,
      together: true,
      text: "until Dec 12",
    });
  });

  it("withholds the end day behind a closed lock", () => {
    // The end may be a private trip's. Locked, it reads as any contact today
    // would, and the day itself is not in what comes back.
    const end = spanContactInstant({ year: 2026, month: 12, day: 12 }, NY);
    expect(lastContactLabel(end, NY, now, { hideEnd: true })).toEqual({
      days: 0,
      together: false,
      text: "today",
    });
    // Nothing else changes with it.
    expect(
      lastContactLabel(new Date("2026-11-27T13:00:00.000Z"), NY, now, { hideEnd: true })?.text,
    ).toBe("12 days ago");
  });

  it("reads as today on the trip's last day", () => {
    const end = spanContactInstant({ year: 2026, month: 12, day: 9 }, NY);
    expect(lastContactLabel(end, NY, now)).toMatchObject({ together: false, text: "today" });
  });

  it("names the year when the trip ends in the next one", () => {
    const end = spanContactInstant({ year: 2027, month: 1, day: 3 }, NY);
    expect(lastContactLabel(end, NY, now)?.text).toBe("until Jan 3, 2027");
  });
});
