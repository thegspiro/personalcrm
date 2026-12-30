import { describe, expect, it } from "vitest";
import { activityForPlanCategory, dayLabel, nextStep, type NextStepInput } from "@/lib/dating-outlook";
import { MIN_RATED_DATES, datingPatterns, type PatternDate } from "@/lib/dating-patterns";

const TODAY = { year: 2026, month: 12, day: 30 };

describe("dayLabel", () => {
  it("names the near days and dates the rest", () => {
    expect(dayLabel(TODAY, TODAY)).toBe("Today");
    expect(dayLabel(TODAY, { year: 2026, month: 12, day: 31 })).toBe("Tomorrow");
    expect(dayLabel(TODAY, { year: 2026, month: 12, day: 29 })).toBe("Yesterday");
    expect(dayLabel(TODAY, { year: 2026, month: 12, day: 25 })).toBe("Fri, Dec 25");
    // Across the year the year is said, or "Jan 2" reads as eleven months ago.
    expect(dayLabel(TODAY, { year: 2027, month: 1, day: 2 })).toBe("Sat, Jan 2, 2027");
  });
});

describe("nextStep", () => {
  const base: NextStepInput = {
    terminal: false,
    isPartner: false,
    today: TODAY,
    lastContactDay: { year: 2026, month: 12, day: 28 },
    lastDate: { day: { year: 2026, month: 12, day: 28 }, wouldDoAgain: null },
    hasUpcoming: false,
    hasUnlogged: false,
  };
  const again = { ...base, lastDate: { ...base.lastDate!, wouldDoAgain: true } };

  it("says nothing when it is over, arranged, or waiting to be written up", () => {
    expect(nextStep({ ...again, terminal: true })).toBeNull();
    expect(nextStep({ ...again, hasUpcoming: true })).toBeNull();
    expect(nextStep({ ...again, hasUnlogged: true })).toBeNull();
    expect(nextStep(base)).toBeNull();
  });

  it("never prompts you to reach out to your partner", () => {
    const partner = { ...base, isPartner: true };
    expect(nextStep({ ...partner, lastDate: null })).toBeNull();
    expect(nextStep({ ...partner, lastDate: { ...base.lastDate!, wouldDoAgain: true } })).toBeNull();
    expect(nextStep({ ...partner, lastDate: { ...base.lastDate!, wouldDoAgain: false } })).toBeNull();
    expect(nextStep({ ...partner, lastContactDay: { year: 2026, month: 11, day: 1 } })).toBeNull();
    expect(
      nextStep({ ...partner, lastDate: { day: { year: 2026, month: 11, day: 1 }, wouldDoAgain: null } }),
    ).toBeNull();
  });

  it("offers the next one after a date worth repeating", () => {
    expect(nextStep(again)).toMatch(/Plan another/);
    expect(nextStep({ ...base, lastDate: { ...base.lastDate!, wouldDoAgain: false } })).toMatch(
      /something different/,
    );
  });

  it("starts mentioning silence on the tenth day, not the ninth", () => {
    expect(nextStep({ ...base, lastContactDay: { year: 2026, month: 12, day: 21 } })).toBeNull();
    expect(nextStep({ ...base, lastContactDay: { year: 2026, month: 12, day: 20 } })).toMatch(
      /Quiet for 10 days/,
    );
  });

  it("does not call a trip still under way quiet", () => {
    expect(nextStep({ ...base, lastContactDay: { year: 2027, month: 1, day: 3 } })).toBeNull();
  });

  it("suggests a first date, and another after two weeks", () => {
    expect(nextStep({ ...base, lastDate: null })).toMatch(/No dates yet/);
    expect(
      nextStep({
        ...base,
        lastDate: { day: { year: 2026, month: 12, day: 16 }, wouldDoAgain: null },
      }),
    ).toMatch(/14 days since/);
  });
});

describe("activityForPlanCategory", () => {
  const activities = ["dinner", "lunch", "movie", "concert", "other"].map((slug) => ({
    id: `id-${slug}`,
    slug,
  }));

  it("carries over only what means the same thing", () => {
    expect(activityForPlanCategory("movie", activities)).toBe("id-movie");
    expect(activityForPlanCategory("show", activities)).toBe("id-concert");
    // Lunch or dinner? Not ours to say.
    expect(activityForPlanCategory("restaurant", activities)).toBeNull();
    expect(activityForPlanCategory("other", activities)).toBeNull();
    expect(activityForPlanCategory(null, activities)).toBeNull();
  });
});

describe("datingPatterns", () => {
  const date = (patch: Partial<PatternDate>): PatternDate => ({
    contactId: "a",
    rating: 3,
    wouldDoAgain: null,
    activity: null,
    place: null,
    source: null,
    ...patch,
  });

  it("compares nothing until enough dates are rated, however many there are", () => {
    const dates = [
      ...Array.from({ length: MIN_RATED_DATES - 1 }, () => date({ activity: "Coffee" })),
      ...Array.from({ length: 10 }, () => date({ activity: "Coffee", rating: null })),
    ];
    const result = datingPatterns(dates);
    expect(result.ready).toBe(false);
    expect(result.rated).toBe(MIN_RATED_DATES - 1);
    expect(result.activity.rows).toEqual([]);
  });

  it("ranks by average, counts people, and leaves a single date out", () => {
    const result = datingPatterns([
      date({ activity: "Coffee", rating: 2, wouldDoAgain: false }),
      date({ activity: "Coffee", rating: 3, contactId: "b" }),
      date({ activity: "Walk", rating: 5, wouldDoAgain: true }),
      date({ activity: "Walk", rating: 4, wouldDoAgain: true }),
      date({ activity: "Concert", rating: 5 }),
      date({ activity: "Lunch", rating: null }),
    ]);
    expect(result.ready).toBe(true);
    expect(result.activity.rows).toEqual([
      { label: "Walk", average: 4.5, rated: 2, people: 1, again: { yes: 2, answered: 2 } },
      { label: "Coffee", average: 2.5, rated: 2, people: 2, again: { yes: 0, answered: 1 } },
    ]);
    // The one-off concert, but not the lunch nobody rated.
    expect(result.activity.tooFew).toBe(1);
  });

  it("treats two spellings of a venue as one place", () => {
    const result = datingPatterns([
      date({ place: "Northside Social" }),
      date({ place: "northside social " }),
      ...Array.from({ length: 3 }, () => date({})),
    ]);
    expect(result.place.rows).toMatchObject([{ label: "Northside Social", rated: 2 }]);
  });
});
