/**
 * Pure logic for holiday cards: who a card is addressed to, what prints on a
 * mailing label, and which year a card belongs to. No Prisma, no request
 * context. Every date is read in the account's timezone (invariant 2).
 */
import { calendarDateInTz, clampPlainDate, plainDateToDb } from "@/lib/dates";

export interface CardPerson {
  firstName: string;
  lastName: string | null;
}

export interface LabelAddress {
  line1: string | null;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  country: string | null;
}

function clean(value: string | null | undefined): string {
  return (value ?? "").trim();
}

/** "A", "A and B", "A, B and C". */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * Suggested envelope and greeting names for the people on one card. Only a
 * suggestion: the recipient's stored names are editable.
 */
export function suggestCardNames(people: CardPerson[]): { envelopeName: string; greetingName: string } {
  const named = people.map((p) => ({ first: clean(p.firstName), last: clean(p.lastName) }));
  const firsts = named.map((p) => p.first);
  const greetingName = joinNames(firsts);
  if (named.length === 0) return { envelopeName: "", greetingName: "" };

  const shared = named[0].last;
  if (shared !== "" && named.every((p) => p.last === shared)) {
    const envelopeName = named.length === 1 ? `${firsts[0]} ${shared}` : `${joinNames(firsts)} ${shared}`;
    return { envelopeName, greetingName };
  }
  const full = named.map((p) => (p.last === "" ? p.first : `${p.first} ${p.last}`));
  return { envelopeName: joinNames(full), greetingName };
}

/** A label needs at least a street line and a city. */
export function isMailable(address: LabelAddress | null): boolean {
  return !!address && clean(address.line1) !== "" && clean(address.city) !== "";
}

/** The lines that print on a label; blank parts are left out, not printed empty. */
export function labelLines(envelopeName: string, address: LabelAddress, homeCountry: string | null): string[] {
  const lines = [clean(envelopeName), clean(address.line1), clean(address.line2)];

  const city = clean(address.city);
  const regionPostal = [clean(address.region), clean(address.postalCode)].filter(Boolean).join(" ");
  lines.push([city, regionPostal].filter(Boolean).join(", "));

  const country = clean(address.country);
  const home = clean(homeCountry);
  if (country !== "" && (home === "" || country.toLowerCase() !== home.toLowerCase())) {
    lines.push(country);
  }
  return lines.filter((l) => l !== "");
}

/** The card season's year: the calendar year in the account's timezone. */
export function currentCardYear(now: Date, timezone: string): number {
  return calendarDateInTz(now, timezone).year;
}

/**
 * The start of the window for "recent life events": the same calendar day
 * twelve months earlier, Feb 29 falling back to Feb 28.
 */
export function lifeEventWindowStart(now: Date, timezone: string): Date {
  const today = calendarDateInTz(now, timezone);
  return plainDateToDb(clampPlainDate({ ...today, year: today.year - 1 }));
}

/** Shown in place of a stored value that cannot be decrypted with the current key. */
export const UNREADABLE = "Can't be read with the current key";

export const LABEL_MIN_IN = 1;
export const LABEL_MAX_IN = 8.5;
export const CARD_YEAR_MIN = 1990;

/** A whole year from CARD_YEAR_MIN through next year, in the account's timezone. */
export function isValidCardYear(year: number, now: Date, timezone: string): boolean {
  return Number.isInteger(year) && year >= CARD_YEAR_MIN && year <= currentCardYear(now, timezone) + 1;
}

/**
 * The year a card page asks for in `?year=` (or a route segment): exactly four
 * digits naming a valid card year, otherwise this year in the account's
 * timezone. A repeated parameter arrives as an array and is not a year.
 */
export function cardYearFromParam(raw: string | string[] | undefined, now: Date, timezone: string): number {
  if (typeof raw === "string" && /^[1-9]\d{3}$/.test(raw)) {
    const year = Number(raw);
    if (isValidCardYear(year, now, timezone)) return year;
  }
  return currentCardYear(now, timezone);
}

export const LABEL_FONTS = ["script", "garamond", "playfair", "plain"] as const;
export type LabelFont = (typeof LABEL_FONTS)[number];

export function resolveLabelFont(value: string | null | undefined): LabelFont {
  return LABEL_FONTS.find((f) => f === value) ?? "script";
}

/** Type sizes a label steps through, largest first. */
const LABEL_PT_STEPS = [13, 12, 11, 10, 9, 8] as const;
/** The padding the label page puts inside each label, per side. */
export const LABEL_PADDING_IN = 0.125;
/**
 * A deliberately generous average glyph width, in ems, for the widest of the
 * label fonts (Playfair). An estimate that runs narrow would pick a size whose
 * line overflows; one that runs wide only picks a size smaller than needed.
 */
const LABEL_CHAR_EM = 0.55;
const POINTS_PER_INCH = 72;

/** Visible characters: composed first, so a decomposed accent counts once. */
function visibleLength(text: string): number {
  return Array.from(text.normalize("NFC").trim()).length;
}

/** The largest step from `start` at which `length` characters fit `widthPt`; the floor otherwise. */
function fittingStep(length: number, widthPt: number, start: number): number {
  for (const pt of LABEL_PT_STEPS.slice(start)) {
    if (length * LABEL_CHAR_EM * pt <= widthPt) return pt;
  }
  return LABEL_PT_STEPS[LABEL_PT_STEPS.length - 1];
}

/**
 * Type sizes for one label: the name line (`lines[0]`) and the address lines
 * (the rest), each stepped down from the top of 8–13pt by its longest line
 * until it fits the label's width. Below 8pt a line wraps instead (the page
 * sets `overflow-wrap`), so a long name never spills onto the next label. The
 * name starts at 13pt, or 12pt in the script face because it runs wide; the
 * address starts at 12pt.
 */
export function labelFontSizePt(
  lines: string[],
  font: LabelFont,
  widthIn: number,
): { namePt: number; addressPt: number } {
  const widthPt = Math.max(0, widthIn - 2 * LABEL_PADDING_IN) * POINTS_PER_INCH;
  const [name = "", ...address] = lines;
  const longestAddress = Math.max(0, ...address.map(visibleLength));
  return {
    namePt: fittingStep(visibleLength(name), widthPt, font === "script" ? 1 : 0),
    addressPt: fittingStep(longestAddress, widthPt, 1),
  };
}
