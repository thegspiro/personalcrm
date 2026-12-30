import { describe, expect, it } from "vitest";
import {
  birthdayLine,
  hasAssociateDetails,
  mergeAssociateDetails,
  placeLine,
  workLine,
  type AssociateDetails,
} from "@/lib/associate-details";

const NOTHING: AssociateDetails = {
  nickname: null,
  pronouns: null,
  birthDate: null,
  birthDatePrecision: "DAY",
  occupation: null,
  employer: null,
  city: null,
  region: null,
  country: null,
  phone: null,
  email: null,
};

const known = (over: Partial<AssociateDetails>): AssociateDetails => ({ ...NOTHING, ...over });

describe("how details read", () => {
  it("joins a job and a company only when both are known", () => {
    expect(workLine(known({ occupation: "Nurse", employer: "St Mary's" }))).toBe("Nurse at St Mary's");
    expect(workLine(known({ occupation: "Nurse" }))).toBe("Nurse");
    expect(workLine(known({ employer: "St Mary's" }))).toBe("St Mary's");
    expect(workLine(NOTHING)).toBeNull();
  });

  it("skips the parts of a place nobody gave", () => {
    expect(placeLine(known({ city: "Austin", country: "USA" }))).toBe("Austin, USA");
    expect(placeLine(NOTHING)).toBeNull();
  });

  it("shows a birthday without a year as a day and a month", () => {
    const birthDate = { year: 1904, month: 3, day: 14 };
    expect(birthdayLine(known({ birthDate, birthDatePrecision: "MONTH_DAY" }))).toBe("March 14");
  });

  it("does not count a leftover precision as something known", () => {
    expect(hasAssociateDetails(known({ birthDatePrecision: "MONTH_DAY" }))).toBe(false);
    expect(hasAssociateDetails(known({ email: "bob@example.com" }))).toBe(true);
  });
});

describe("folding two sets of details together", () => {
  it("fills the gaps and says nothing was displaced", () => {
    const birthDate = { year: 1990, month: 1, day: 1 };
    const { details, displaced } = mergeAssociateDetails(
      known({ nickname: "Bobby" }),
      known({ birthDate, birthDatePrecision: "YEAR", phone: "555 0100" }),
    );
    expect(details).toEqual(
      known({ nickname: "Bobby", birthDate, birthDatePrecision: "YEAR", phone: "555 0100" }),
    );
    expect(displaced).toEqual([]);
  });

  it("hands back what lost, rather than dropping it", () => {
    const { details, displaced } = mergeAssociateDetails(
      known({ phone: "555 0100", city: "Austin" }),
      known({ phone: "555 0199", city: "Austin" }),
    );
    expect(details.phone).toBe("555 0100");
    expect(displaced).toEqual(["Phone: 555 0199"]);
  });

  it("never pairs one entry's job with the other's company", () => {
    const { details, displaced } = mergeAssociateDetails(
      known({ occupation: "Nurse" }),
      known({ employer: "Acme" }),
    );
    expect(details).toMatchObject({ occupation: "Nurse", employer: null });
    expect(displaced).toEqual(["Work: Acme"]);
  });

  it("treats the same day known to a different accuracy as a disagreement", () => {
    const birthDate = { year: 1990, month: 1, day: 1 };
    const { details, displaced } = mergeAssociateDetails(
      known({ birthDate, birthDatePrecision: "YEAR" }),
      known({ birthDate, birthDatePrecision: "DAY" }),
    );
    expect(details.birthDatePrecision).toBe("YEAR");
    expect(displaced).toEqual(["Birthday: January 1, 1990"]);
  });
});
