import { describe, expect, it } from "vitest";
import { plainDateToDb } from "@/lib/dates";
import {
  CARD_YEAR_MIN,
  LABEL_FONTS,
  LABEL_MAX_IN,
  LABEL_MIN_IN,
  currentCardYear,
  isMailable,
  isValidCardYear,
  labelLines,
  lifeEventWindowStart,
  resolveLabelFont,
  suggestCardNames,
} from "@/lib/cards";

const NY = "America/New_York";
const sam = { firstName: "Sam", lastName: "Whitfield" };
const alexW = { firstName: "Alex", lastName: "Whitfield" };
const addr = {
  line1: "12 Oak St",
  line2: "Apt 4",
  city: "Falls Church",
  region: "VA",
  postalCode: "22046",
  country: "United States",
};

describe("suggestCardNames", () => {
  it("names one person in full and greets by first name", () => {
    expect(suggestCardNames([sam])).toEqual({ envelopeName: "Sam Whitfield", greetingName: "Sam" });
  });

  it("shares a last name across two people", () => {
    expect(suggestCardNames([sam, alexW])).toEqual({
      envelopeName: "Sam and Alex Whitfield",
      greetingName: "Sam and Alex",
    });
  });

  it("keeps full names when last names differ", () => {
    expect(suggestCardNames([sam, { firstName: "Alex", lastName: "Chen" }])).toEqual({
      envelopeName: "Sam Whitfield and Alex Chen",
      greetingName: "Sam and Alex",
    });
  });

  it("handles a person with no last name", () => {
    expect(suggestCardNames([{ firstName: "Sam", lastName: null }])).toEqual({
      envelopeName: "Sam",
      greetingName: "Sam",
    });
  });

  it("treats an empty last name as none", () => {
    expect(suggestCardNames([{ firstName: "Sam", lastName: "" }])).toEqual({
      envelopeName: "Sam",
      greetingName: "Sam",
    });
  });

  it("trims surrounding whitespace", () => {
    expect(suggestCardNames([{ firstName: "  Sam ", lastName: " Whitfield  " }])).toEqual({
      envelopeName: "Sam Whitfield",
      greetingName: "Sam",
    });
  });

  it("returns empty strings for nobody", () => {
    expect(suggestCardNames([])).toEqual({ envelopeName: "", greetingName: "" });
  });

  it("joins three first names with commas and a final and", () => {
    const people = [sam, alexW, { firstName: "Jo", lastName: "Whitfield" }];
    const names = suggestCardNames(people);
    expect(names.greetingName).toBe("Sam, Alex and Jo");
    expect(names.envelopeName).toBe("Sam, Alex and Jo Whitfield");
  });

  it("joins three full names when last names differ", () => {
    const people = [sam, { firstName: "Alex", lastName: "Chen" }, { firstName: "Jo", lastName: "Park" }];
    expect(suggestCardNames(people).envelopeName).toBe("Sam Whitfield, Alex Chen and Jo Park");
  });
});

describe("isMailable", () => {
  it("needs a street line", () => {
    expect(isMailable({ ...addr, line1: null })).toBe(false);
  });
  it("needs a city", () => {
    expect(isMailable({ ...addr, city: null })).toBe(false);
  });
  it("is false for no address", () => {
    expect(isMailable(null)).toBe(false);
  });
  it("treats blank strings as missing", () => {
    expect(isMailable({ ...addr, line1: "  " })).toBe(false);
  });
  it("is true with line1 and city", () => {
    expect(isMailable({ ...addr, line2: null, region: null, postalCode: null })).toBe(true);
  });
});

describe("labelLines", () => {
  it("prints a domestic address without the country", () => {
    expect(labelLines("Sam Whitfield", addr, "United States")).toEqual([
      "Sam Whitfield",
      "12 Oak St",
      "Apt 4",
      "Falls Church, VA 22046",
    ]);
  });

  it("prints a foreign country", () => {
    expect(labelLines("Sam", { ...addr, country: "Canada" }, "United States").at(-1)).toBe("Canada");
  });

  it("compares countries case-insensitively and trimmed", () => {
    const lines = labelLines("Sam", { ...addr, country: " united states " }, "United States");
    expect(lines).toHaveLength(4);
  });

  it("prints the country when the home country is unknown", () => {
    expect(labelLines("Sam", addr, null).at(-1)).toBe("United States");
  });

  it("omits a blank line2", () => {
    expect(labelLines("Sam", { ...addr, line2: "  " }, "United States")).toHaveLength(3);
    expect(labelLines("Sam", { ...addr, line2: null }, "United States")).toEqual([
      "Sam",
      "12 Oak St",
      "Falls Church, VA 22046",
    ]);
  });

  it("omits a missing region without a stray comma", () => {
    expect(labelLines("Sam", { ...addr, region: null }, "United States").at(-1)).toBe("Falls Church, 22046");
  });

  it("omits a missing postal code without a stray comma", () => {
    expect(labelLines("Sam", { ...addr, postalCode: null }, "United States").at(-1)).toBe("Falls Church, VA");
  });

  it("is just the city when region and postal code are missing", () => {
    const lines = labelLines("Sam", { ...addr, region: "", postalCode: " " }, "United States");
    expect(lines.at(-1)).toBe("Falls Church");
  });
});

describe("card years", () => {
  it("reads the year in the given timezone, not UTC", () => {
    expect(currentCardYear(new Date("2027-01-01T03:00:00Z"), NY)).toBe(2026);
    expect(currentCardYear(new Date("2027-01-01T03:00:00Z"), "Asia/Tokyo")).toBe(2027);
  });

  it("accepts years from the minimum to next year", () => {
    const now = new Date("2026-12-04T17:00:00Z");
    expect(isValidCardYear(CARD_YEAR_MIN, now, NY)).toBe(true);
    expect(isValidCardYear(2027, now, NY)).toBe(true);
    expect(isValidCardYear(CARD_YEAR_MIN - 1, now, NY)).toBe(false);
    expect(isValidCardYear(2028, now, NY)).toBe(false);
    expect(isValidCardYear(2026.5, now, NY)).toBe(false);
  });

  it("anchors the upper bound to the timezone", () => {
    const now = new Date("2027-01-01T03:00:00Z");
    expect(isValidCardYear(2027, now, NY)).toBe(true);
    expect(isValidCardYear(2028, now, NY)).toBe(false);
    expect(isValidCardYear(2028, now, "Asia/Tokyo")).toBe(true);
  });
});

describe("lifeEventWindowStart", () => {
  it("is the same calendar day twelve months earlier", () => {
    expect(lifeEventWindowStart(new Date("2026-12-04T17:00:00Z"), NY)).toEqual(plainDateToDb({ year: 2025, month: 12, day: 4 }));
  });

  it("uses the local day, not the UTC day", () => {
    // 03:00Z on Jan 1 is still Dec 31 in New York.
    expect(lifeEventWindowStart(new Date("2027-01-01T03:00:00Z"), NY)).toEqual(plainDateToDb({ year: 2025, month: 12, day: 31 }));
  });

  it("falls back to Feb 28 from Feb 29 of a leap year", () => {
    expect(lifeEventWindowStart(new Date("2028-02-29T17:00:00Z"), NY)).toEqual(plainDateToDb({ year: 2027, month: 2, day: 28 }));
  });
});

describe("label fonts and sizes", () => {
  it("lists the fonts in order", () => {
    expect([...LABEL_FONTS]).toEqual(["script", "garamond", "playfair", "plain"]);
  });
  it("resolves known fonts and defaults the rest to script", () => {
    expect(resolveLabelFont("garamond")).toBe("garamond");
    expect(resolveLabelFont("comic")).toBe("script");
    expect(resolveLabelFont(null)).toBe("script");
    expect(resolveLabelFont(undefined)).toBe("script");
  });
  it("exports the label size bounds", () => {
    expect(LABEL_MIN_IN).toBe(1);
    expect(LABEL_MAX_IN).toBe(8.5);
  });
});
