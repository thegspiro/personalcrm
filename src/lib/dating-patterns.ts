/**
 * What your own ratings say about which dates go well.
 *
 * Averages over a handful of evenings mislead easily, so the thresholds are
 * part of the answer: nothing is compared until enough dates carry a rating,
 * and a group of one is counted but never ranked.
 */

/** Rated dates needed before anything is compared. */
export const MIN_RATED_DATES = 5;
/** Rated dates a single group needs before it gets an average. */
export const MIN_GROUP_DATES = 2;

export interface PatternDate {
  contactId: string;
  rating: number | null;
  wouldDoAgain: boolean | null;
  activity: string | null;
  place: string | null;
  source: string | null;
}

export interface PatternRow {
  label: string;
  /** Mean of the ratings given, 1-5. */
  average: number;
  rated: number;
  /** How many different people those rated dates were with. */
  people: number;
  /** Of the dates where the question was answered. */
  again: { yes: number; answered: number };
}

export interface PatternGroup {
  rows: PatternRow[];
  /** Labels with a rated date but too few of them to average. */
  tooFew: number;
}

export interface DatingPatterns {
  total: number;
  rated: number;
  average: number | null;
  again: { yes: number; answered: number };
  /** False until `MIN_RATED_DATES` is reached; the groups are empty until then. */
  ready: boolean;
  activity: PatternGroup;
  place: PatternGroup;
  source: PatternGroup;
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

function againOf(dates: readonly PatternDate[]) {
  return {
    yes: dates.filter((date) => date.wouldDoAgain === true).length,
    answered: dates.filter((date) => date.wouldDoAgain !== null).length,
  };
}

function groupBy(
  dates: readonly PatternDate[],
  key: "activity" | "place" | "source",
): PatternGroup {
  // Venues are typed by hand, so "Northside Social" and "northside social "
  // are one place. The first spelling met is the one shown.
  const buckets = new Map<string, { label: string; dates: PatternDate[] }>();
  for (const date of dates) {
    const label = date[key]?.trim();
    if (!label) continue;
    const id = label.toLowerCase();
    const bucket = buckets.get(id) ?? { label, dates: [] };
    bucket.dates.push(date);
    buckets.set(id, bucket);
  }

  const rows: PatternRow[] = [];
  let tooFew = 0;
  for (const bucket of buckets.values()) {
    const rated = bucket.dates.filter((date) => date.rating !== null);
    if (rated.length === 0) continue;
    if (rated.length < MIN_GROUP_DATES) {
      tooFew += 1;
      continue;
    }
    rows.push({
      label: bucket.label,
      average: mean(rated.map((date) => date.rating!))!,
      rated: rated.length,
      people: new Set(rated.map((date) => date.contactId)).size,
      again: againOf(bucket.dates),
    });
  }
  rows.sort(
    (a, b) => b.average - a.average || b.rated - a.rated || a.label.localeCompare(b.label, "en"),
  );
  return { rows, tooFew };
}

export function datingPatterns(dates: readonly PatternDate[]): DatingPatterns {
  const ratings = dates.flatMap((date) => (date.rating === null ? [] : [date.rating]));
  const ready = ratings.length >= MIN_RATED_DATES;
  const empty: PatternGroup = { rows: [], tooFew: 0 };
  return {
    total: dates.length,
    rated: ratings.length,
    average: mean(ratings),
    again: againOf(dates),
    ready,
    activity: ready ? groupBy(dates, "activity") : empty,
    place: ready ? groupBy(dates, "place") : empty,
    source: ready ? groupBy(dates, "source") : empty,
  };
}
