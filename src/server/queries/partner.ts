import "server-only";
import { prisma } from "@/server/db/client";
import { contactPrivacyWhere, privacyScope, viaContactPrivacyWhere } from "@/server/privacy/filter";
import {
  comparePlainDates,
  diffPlainDays,
  plainDateFromDb,
  plainDateToDb,
  todayInTz,
  type PlainDate,
} from "@/lib/dates";
import type { DatePrecision } from "@/lib/date-precision";
import { formatPartialRange } from "@/lib/date-precision";
import { happeningSpan } from "@/lib/happenings";
import { ideasForPartner } from "@/lib/partner";
import { getUpcomingDates } from "./dashboard";
import { listContactHappenings } from "./happenings";

/**
 * Everything the partner card shows, gathered from what the app already keeps:
 * important dates, plans, happenings and ideas. Nothing here has a table of its
 * own, so whatever is added on the card is the same row the person's page,
 * the calendar and the reminders read.
 */

/** Dates to remember are looked for a year out, so an anniversary always shows. */
const DATE_WINDOW_DAYS = 366;
/** How long after something ends it is still worth asking about. */
const ASK_FOR_DAYS = 14;
/** How far ahead something in their life is worth mentioning. */
const AHEAD_DAYS = 30;

const DATES_SHOWN = 3;
const PLANS_SHOWN = 3;
const OUTINGS_SHOWN = 4;
const IDEAS_SHOWN = 4;
const HAPPENINGS_SHOWN = 4;

const ANNIVERSARY_SLUGS = ["anniversary", "wedding"];

export interface PartnerOverview {
  id: string;
  firstName: string;
  lastName: string | null;
  nickname: string | null;
  dates: Array<{
    id: string;
    label: string;
    icon: string | null;
    isBirthday: boolean;
    displayDate: PlainDate;
    precision: DatePrecision;
    daysAway: number;
    turning: number | null;
  }>;
  /** Asked for on the card until there is one to be reminded of. */
  hasAnniversary: boolean;
  /** Null when that date type is switched off or deleted in Settings. */
  anniversaryTypeId: string | null;
  plans: Array<{
    id: string;
    title: string;
    location: string | null;
    plannedFor: PlainDate;
    plannedStartMinute: number | null;
    daysAway: number;
  }>;
  outings: Array<{
    id: string;
    title: string;
    location: string | null;
    /** Saved for anyone, so arranging it with a partner takes a copy. */
    shared: boolean;
  }>;
  outingTotal: number;
  /** Finished recently and not yet asked about. */
  ask: Array<{ id: string; title: string; when: string }>;
  /** Under way or coming up in their life. */
  ahead: Array<{ id: string; title: string; when: string; now: boolean }>;
  /** Saved things to bring up. */
  ideas: Array<{ id: string; content: string }>;
  ideaTotal: number;
}

const PERSON = {
  id: true,
  firstName: true,
  lastName: true,
  nickname: true,
} as const;

/** One partner's card, or null when the lock hides them or they are not one. */
export async function getPartnerOverview(
  ownerId: string,
  timezone: string,
  contactId: string,
): Promise<PartnerOverview | null> {
  const scope = await privacyScope();
  const person = await prisma.contact.findFirst({
    where: { id: contactId, ownerId, isPartner: true, ...contactPrivacyWhere(scope) },
    select: PERSON,
  });
  if (!person) return null;

  const today = todayInTz(timezone);
  const ideaWhere = {
    ownerId,
    contactId,
    status: "OPEN" as const,
    ...viaContactPrivacyWhere(scope),
  };
  const [dates, anniversaries, anniversaryType, plans, openIdeas, happenings, ideas, ideaTotal] =
    await Promise.all([
      getUpcomingDates(ownerId, timezone, DATE_WINDOW_DAYS, DATES_SHOWN, contactId),
      prisma.importantDate.count({
        where: {
          ownerId,
          contactId,
          type: { slug: { in: ANNIVERSARY_SLUGS } },
          ...viaContactPrivacyWhere(scope),
        },
      }),
      prisma.taxonomyTerm.findFirst({
        where: { ownerId, kind: "DATE_TYPE", slug: "anniversary", isActive: true },
        select: { id: true },
      }),
      // Read apart from the ideas, never as one capped list: open ideas sort
      // first, so a long enough backlog would push every arranged plan off it.
      prisma.plan.findMany({
        where: {
          ownerId,
          contactId,
          status: "PLANNED",
          plannedFor: { gte: plainDateToDb(today) },
        },
        select: {
          id: true,
          title: true,
          location: true,
          plannedFor: true,
          plannedStartMinute: true,
        },
        orderBy: [{ plannedFor: "asc" }, { plannedStartMinute: "asc" }, { id: "asc" }],
        take: PLANS_SHOWN,
      }),
      prisma.plan.findMany({
        where: { ownerId, status: "OPEN", OR: [{ contactId }, { contactId: null }] },
        select: { id: true, title: true, location: true, contactId: true },
        orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      }),
      listContactHappenings(ownerId, contactId, timezone),
      prisma.idea.findMany({
        where: ideaWhere,
        select: { id: true, content: true },
        orderBy: { createdAt: "desc" },
        take: IDEAS_SHOWN,
      }),
      prisma.idea.count({ where: ideaWhere }),
    ]);

  const arranged = plans.flatMap((plan) => {
    if (!plan.plannedFor) return [];
    const plannedFor = plainDateFromDb(plan.plannedFor);
    return [{ ...plan, plannedFor, daysAway: diffPlainDays(today, plannedFor) }];
  });
  const outings = ideasForPartner(openIdeas, contactId);

  const describe = (row: (typeof happenings)[number]) => ({
    id: row.id,
    title: row.title,
    when: formatPartialRange(row.date, row.precision, row.endDate, row.endPrecision, {
      short: true,
    }),
  });

  return {
    ...person,
    dates: dates.map((date) => ({
      id: date.id,
      label: date.label,
      icon: date.term?.icon ?? null,
      isBirthday: date.isBirthday,
      displayDate: date.displayDate,
      precision: date.precision,
      daysAway: date.daysAway,
      turning: date.turning,
    })),
    hasAnniversary: anniversaries > 0,
    anniversaryTypeId: anniversaryType?.id ?? null,
    plans: arranged,
    outings: outings.slice(0, OUTINGS_SHOWN).map((plan) => ({
      id: plan.id,
      title: plan.title,
      location: plan.location,
      shared: plan.contactId === null,
    })),
    outingTotal: outings.length,
    ask: happenings
      .filter(
        (row) =>
          row.phase === "ended" &&
          !row.acknowledged &&
          diffPlainDays(happeningSpan(row).end, today) <= ASK_FOR_DAYS,
      )
      .sort((a, b) => comparePlainDates(happeningSpan(b).end, happeningSpan(a).end))
      .slice(0, HAPPENINGS_SHOWN)
      .map(describe),
    ahead: happenings
      .filter(
        (row) =>
          row.phase === "ongoing" ||
          (row.phase === "upcoming" &&
            diffPlainDays(today, happeningSpan(row).start) <= AHEAD_DAYS),
      )
      .slice(0, HAPPENINGS_SHOWN)
      .map((row) => ({ ...describe(row), now: row.phase === "ongoing" })),
    ideas,
    ideaTotal,
  };
}

/** Every partner the lock lets through. Usually one, and never assumed to be. */
export async function listPartnerOverviews(
  ownerId: string,
  timezone: string,
): Promise<PartnerOverview[]> {
  const partners = await prisma.contact.findMany({
    where: {
      ownerId,
      isPartner: true,
      isArchived: false,
      ...contactPrivacyWhere(await privacyScope()),
    },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const overviews = await Promise.all(
    partners.map((partner) => getPartnerOverview(ownerId, timezone, partner.id)),
  );
  return overviews.filter((overview): overview is PartnerOverview => overview !== null);
}
