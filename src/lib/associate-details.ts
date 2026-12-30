import { formatPartialDate, type DatePrecision } from "@/lib/date-precision";
import { plainDateKey, type PlainDate } from "@/lib/dates";

/**
 * What is known about someone in a contact's life, beyond their name and the
 * notes on them. Pure, so the page, the merge and the tests share one answer
 * to what counts as the same detail and how it reads.
 */

/** The free-text details and their column widths, which the form and the action both hold to. */
export const ASSOCIATE_DETAIL_LIMITS = {
  nickname: 120,
  pronouns: 48,
  occupation: 191,
  employer: 191,
  city: 120,
  region: 120,
  country: 120,
  phone: 255,
  email: 255,
} as const;

export type AssociateTextDetail = keyof typeof ASSOCIATE_DETAIL_LIMITS;

export type AssociateDetails = Record<AssociateTextDetail, string | null> & {
  birthDate: PlainDate | null;
  birthDatePrecision: DatePrecision;
};

/** "Nurse at St Mary's", or whichever half is known. */
export function workLine(
  details: Pick<AssociateDetails, "occupation" | "employer">,
): string | null {
  return details.occupation && details.employer
    ? `${details.occupation} at ${details.employer}`
    : details.occupation || details.employer;
}

/** City, region and country read as one place. */
export function placeLine(
  details: Pick<AssociateDetails, "city" | "region" | "country">,
): string | null {
  return [details.city, details.region, details.country].filter(Boolean).join(", ") || null;
}

export function birthdayLine(
  details: Pick<AssociateDetails, "birthDate" | "birthDatePrecision">,
): string | null {
  return details.birthDate
    ? formatPartialDate(details.birthDate, details.birthDatePrecision)
    : null;
}

export function hasAssociateDetails(details: AssociateDetails): boolean {
  return (
    details.birthDate !== null ||
    (Object.keys(ASSOCIATE_DETAIL_LIMITS) as AssociateTextDetail[]).some((key) => details[key])
  );
}

/**
 * The details that only mean anything together, each with the words it is kept
 * under when it loses.
 *
 * Work and place are groups rather than separate fields because filling the
 * gaps one column at a time would invent things: "nurse" from one entry and
 * "Acme" from the other is a nurse at Acme, which neither entry ever said.
 */
const GROUPS: Array<{
  label: string;
  fields: Array<keyof AssociateDetails>;
  read: (details: AssociateDetails) => string | null;
}> = [
  { label: "Nickname", fields: ["nickname"], read: (d) => d.nickname },
  { label: "Pronouns", fields: ["pronouns"], read: (d) => d.pronouns },
  { label: "Birthday", fields: ["birthDate", "birthDatePrecision"], read: birthdayLine },
  { label: "Work", fields: ["occupation", "employer"], read: workLine },
  { label: "Lives in", fields: ["city", "region", "country"], read: placeLine },
  { label: "Phone", fields: ["phone"], read: (d) => d.phone },
  { label: "Email", fields: ["email"], read: (d) => d.email },
];

function sameValue(a: AssociateDetails, b: AssociateDetails, field: keyof AssociateDetails) {
  if (field !== "birthDate") return a[field] === b[field];
  return (
    (a.birthDate ? plainDateKey(a.birthDate) : null) ===
    (b.birthDate ? plainDateKey(b.birthDate) : null)
  );
}

/**
 * Fold one entry's details into another's.
 *
 * The kept entry wins wherever it says something, and takes the other's where
 * it does not. Where both say something different, the losing value comes back
 * as a line to keep as a note: nobody chose between them, so neither may
 * simply disappear.
 */
export function mergeAssociateDetails(
  keep: AssociateDetails,
  drop: AssociateDetails,
): { details: AssociateDetails; displaced: string[] } {
  const details: AssociateDetails = { ...keep };
  const displaced: string[] = [];

  for (const group of GROUPS) {
    const losing = group.read(drop);
    if (!losing) continue;
    if (!group.read(keep)) {
      for (const field of group.fields) Object.assign(details, { [field]: drop[field] });
    } else if (!group.fields.every((field) => sameValue(keep, drop, field))) {
      displaced.push(`${group.label}: ${losing}`);
    }
  }

  return { details, displaced };
}
