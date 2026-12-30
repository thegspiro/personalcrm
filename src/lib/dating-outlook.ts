import { diffPlainDays, type PlainDate } from "./dates";
import { formatPartialDate } from "./date-precision";

/**
 * What the dating page says about where things stand with somebody.
 *
 * Pure: every rule takes the days it needs, already read in the account's
 * timezone, so nothing here consults a clock.
 */

/** Days without contact before the dating page mentions it. */
export const QUIET_AFTER_DAYS = 10;
/** Days since the last date before the page suggests another. */
export const PLAN_AGAIN_AFTER_DAYS = 14;

/** "Today", "Tomorrow", "Yesterday", or the weekday and date. */
export function dayLabel(today: PlainDate, day: PlainDate): string {
  const away = diffPlainDays(today, day);
  if (away === 0) return "Today";
  if (away === 1) return "Tomorrow";
  if (away === -1) return "Yesterday";
  const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).toLocaleDateString("en-US", {
    weekday: "short",
    timeZone: "UTC",
  });
  const precision = day.year === today.year ? "MONTH_DAY" : "DAY";
  return `${weekday}, ${formatPartialDate(day, precision, { short: true })}`;
}

export interface NextStepInput {
  /** In a stage that means it is over. */
  terminal: boolean;
  /** Your partner, who never gets a prompt to reach out. */
  isPartner: boolean;
  today: PlainDate;
  lastContactDay: PlainDate | null;
  /** The most recent date that has happened, or null when there was none. */
  lastDate: { day: PlainDate; wouldDoAgain: boolean | null } | null;
  /** Something is already arranged. */
  hasUpcoming: boolean;
  /** A plan's day has passed and nobody has said how it went. */
  hasUnlogged: boolean;
}

/**
 * One suggestion for one person, or nothing.
 *
 * Silence is the answer whenever something is already arranged, waiting to be
 * written up, or over: a prompt beside a date on Friday is noise, and one
 * beside an ex is worse. A partner is never somebody to be reminded to call.
 */
export function nextStep(input: NextStepInput): string | null {
  const { terminal, isPartner, today, lastContactDay, lastDate, hasUpcoming, hasUnlogged } = input;
  if (terminal || isPartner || hasUpcoming || hasUnlogged) return null;

  if (lastDate?.wouldDoAgain === true) return "You'd do the last one again. Plan another?";

  const quiet = lastContactDay ? diffPlainDays(lastContactDay, today) : null;
  if (quiet !== null && quiet >= QUIET_AFTER_DAYS) {
    return `Quiet for ${quiet} days. Say hello, or suggest something.`;
  }
  if (!lastDate) return "No dates yet. Suggest something?";
  if (lastDate.wouldDoAgain === false) {
    return "You wouldn't repeat the last one. Try something different?";
  }
  const sinceDate = diffPlainDays(lastDate.day, today);
  if (sinceDate >= PLAN_AGAIN_AFTER_DAYS) return `${sinceDate} days since your last date. Plan another?`;
  return null;
}

interface TermLike {
  id: string;
  slug: string;
}

/**
 * The date activity a plan's category already names, if one does.
 *
 * Only the pairs that mean the same thing. A restaurant could be lunch or
 * dinner and a bar could be coffee or drinks, so those stay unanswered: a
 * guess here would be recorded as what happened.
 */
export function activityForPlanCategory(
  categorySlug: string | null | undefined,
  activities: readonly TermLike[],
): string | null {
  if (!categorySlug || categorySlug === "other") return null;
  const slug = categorySlug === "show" ? "concert" : categorySlug;
  return activities.find((activity) => activity.slug === slug)?.id ?? null;
}
