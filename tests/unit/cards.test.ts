import { describe, expect, it } from "vitest";
import { plainDateToDb } from "@/lib/dates";
import {
  CARD_YEAR_MIN,
  cardYearFromParam,
  LABEL_FONTS,
  LABEL_MAX_IN,
  LABEL_MIN_IN,
  currentCardYear,
  isMailable,
  isValidCardYear,
  labelFontSizePt,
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

describe("labelFontSizePt", () => {
  const short = ["Sam Whitfield", "12 Oak St", "Falls Church, VA 22046"];
  const sixty = "Dr. Konstantinos Papadimitriou-Hargreaves and Family Members";
  const longLabel = [
    sixty,
    "77 Placeholder Boulevard, Building C",
    "Suite 1410",
    "Silver Spring, MD 20910",
    "United Kingdom",
  ];

  it("prints a short label at the largest size", () => {
    expect(labelFontSizePt(short, "garamond", 3)).toEqual({ namePt: 13, addressPt: 12 });
    expect(labelFontSizePt(short, "plain", 3).namePt).toBe(13);
  });

  it("starts a script name one step smaller, because it runs wide", () => {
    expect(labelFontSizePt(short, "script", 3).namePt).toBe(12);
    expect(labelFontSizePt(short, "script", 3).addressPt).toBe(12);
  });

  it("steps a long name down to the floor and leaves the rest to wrapping", () => {
    expect(sixty).toHaveLength(60);
    expect(labelFontSizePt(longLabel, "garamond", 3).namePt).toBe(8);
    expect(labelFontSizePt(longLabel, "script", 3).namePt).toBe(8);
  });

  it("steps the address down by its longest line", () => {
    const wide = ["Sam", "1200 Example Street Northwest, Building Annex C", "Arlington, VA 22201"];
    const { addressPt } = labelFontSizePt(wide, "playfair", 3);
    expect(addressPt).toBeLessThan(12);
    expect(addressPt).toBeGreaterThanOrEqual(8);
  });

  it("never grows as the name gets longer", () => {
    let previous = Infinity;
    for (let length = 1; length <= 80; length += 1) {
      const { namePt } = labelFontSizePt(["x".repeat(length), "12 Oak St"], "playfair", 3);
      expect(namePt).toBeLessThanOrEqual(previous);
      previous = namePt;
    }
  });

  it("gives a wider label room for a larger size", () => {
    const name = ["Christopher and Alexandra Whitfield", "12 Oak St", "Falls Church, VA"];
    const narrow = labelFontSizePt(name, "garamond", 2).namePt;
    const wide = labelFontSizePt(name, "garamond", 4).namePt;
    expect(wide).toBeGreaterThan(narrow);
  });

  it("stays within 8 to 13 points for any input", () => {
    for (const font of LABEL_FONTS) {
      for (const width of [LABEL_MIN_IN, 2, 3, LABEL_MAX_IN]) {
        for (const lines of [[], [""], short, longLabel, ["x".repeat(500)]]) {
          const { namePt, addressPt } = labelFontSizePt(lines, font, width);
          expect(namePt).toBeGreaterThanOrEqual(8);
          expect(namePt).toBeLessThanOrEqual(13);
          expect(addressPt).toBeGreaterThanOrEqual(8);
          expect(addressPt).toBeLessThanOrEqual(13);
        }
      }
    }
  });

  it("measures a decomposed accent as one character, so the name is not over-shrunk", () => {
    const composed = "Nguyễn Thị Hương and the Papadopoulou family";
    const decomposed = composed.normalize("NFD");
    expect(decomposed.length).toBeGreaterThan(composed.length);
    // Across every width, so some width falls where five extra units would cross a step.
    for (let width = LABEL_MIN_IN; width <= LABEL_MAX_IN; width += 0.05) {
      expect(labelFontSizePt([decomposed, "12 Oak St"], "garamond", width)).toEqual(
        labelFontSizePt([composed, "12 Oak St"], "garamond", width),
      );
    }
  });
});

describe("cardYearFromParam", () => {
  const now = new Date("2026-12-05T15:00:00Z");
  it("reads a valid year", () => {
    expect(cardYearFromParam("2025", now, NY)).toBe(2025);
    expect(cardYearFromParam("2027", now, NY)).toBe(2027);
  });
  it("falls back to this year for anything else", () => {
    for (const raw of [undefined, "", "abc", "2025.5", " 2025", "1989", "2028", "02025", ["2025"]]) {
      expect(cardYearFromParam(raw, now, NY)).toBe(2026);
    }
  });
  it("takes this year in the account's timezone", () => {
    // 8 p.m. on New Year's Eve in New York is already 2027 in UTC.
    expect(cardYearFromParam(undefined, new Date("2027-01-01T01:00:00Z"), NY)).toBe(2026);
  });
});
