import { describe, expect, it } from "vitest";
import { daysAwayLabel, isOutingDay, pickOuting, yearsLabel } from "@/lib/partner";
import { digestMessage } from "@/lib/reminder-schedule";
import { addPlainDays, type PlainDate } from "@/lib/dates";

const THURSDAY: PlainDate = { year: 2026, month: 9, day: 3 };

describe("the weekly outing idea", () => {
  it("speaks on one day a week", () => {
    const days = Array.from({ length: 7 }, (_, i) => isOutingDay(addPlainDays(THURSDAY, i)));
    expect(days).toEqual([true, false, false, false, false, false, false]);
    expect(isOutingDay(addPlainDays(THURSDAY, 7))).toBe(true);
  });

  it("goes through this person's ideas in turn, and leaves shared ones for when they run out", () => {
    const ideas = [
      { title: "Shared", contactId: null },
      { title: "Lanterns", contactId: "p" },
      { title: "Observatory", contactId: "p" },
      { title: "Someone else's", contactId: "q" },
    ];
    const weeks = [0, 7, 14].map((d) => pickOuting(ideas, "p", addPlainDays(THURSDAY, d))?.title);
    expect(new Set(weeks.slice(0, 2))).toEqual(new Set(["Lanterns", "Observatory"]));
    expect(weeks[2]).toBe(weeks[0]);

    expect(pickOuting([ideas[0]!, ideas[3]!], "p", THURSDAY)?.title).toBe("Shared");
    expect(pickOuting([ideas[3]!], "p", THURSDAY)).toBeNull();
  });
});

describe("partner wording", () => {
  it("counts years for an anniversary and an age for a birthday, and never invents one", () => {
    expect(yearsLabel(1, false)).toBe("1 year");
    expect(yearsLabel(5, false)).toBe("5 years");
    expect(yearsLabel(36, true)).toBe("turns 36");
    expect(yearsLabel(null, false)).toBeNull();
    expect(yearsLabel(0, false)).toBeNull();
  });

  it("says how far off a day is", () => {
    expect([0, 1, 12].map(daysAwayLabel)).toEqual(["today", "tomorrow", "in 12 days"]);
  });

  it("puts partner lines in their own digest section, in the body and the fields alike", () => {
    const base = { kind: "PARTNER" as const, contactName: "Sam Lee", date: THURSDAY };
    const message = digestMessage(
      [
        { ...base, about: "OUTING", title: "Observatory" },
        { ...base, about: "ASK", title: "Job interview" },
      ],
      THURSDAY,
    );
    expect(message.body).toBe(
      "Your partner\n- Ask Sam Lee how it went: Job interview\n- Nothing planned with Sam Lee this week. You saved: Observatory",
    );
    expect(message.data.items?.[0]).toEqual({
      kind: "PARTNER", about: "ASK", title: "Job interview", contactName: "Sam Lee",
      date: "2026-09-03", timing: "due today", daysAway: 0,
    });
  });
});
