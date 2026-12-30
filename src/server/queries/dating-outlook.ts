import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/server/db/client";
import {
  contactPrivacyWhere,
  interactionPrivacyWhere,
  privacyScope,
} from "@/server/privacy/filter";
import {
  addPlainDays,
  calendarDateInTz,
  diffPlainDays,
  plainDateFromDb,
  plainDateToDb,
  zonedMinuteOfDay,
  type PlainDate,
} from "@/lib/dates";
import { mapLinkFor } from "@/lib/locations";
import { readPlanChecklist } from "@/lib/plan-checklist";
import { planInstant } from "@/lib/plan-time";
import type { PatternDate } from "@/lib/dating-patterns";

/**
 * The dating page's view of time: what is coming, what has just happened and
 * nobody has written up, and what the last date with each person was.
 */

/** A plan with a start but no length is taken to be over after this long. */
const DEFAULT_PLAN_MINUTES = 120;
/** Per list. Reaching it takes a very busy month; the full list is below. */
const OUTLOOK_CAP = 20;
const IDEA_CAP = 200;

const PLACE_SELECT = {
  id: true,
  ownerId: true,
  name: true,
  address: true,
  city: true,
  region: true,
  country: true,
  osmType: true,
  osmId: true,
  latitude: true,
  longitude: true,
} as const;

export interface OutlookPerson {
  id: string;
  firstName: string;
  lastName: string | null;
}

export interface OutlookItem {
  /** The plan's id, or the interaction's for a date logged ahead of time. */
  id: string;
  kind: "plan" | "logged";
  title: string;
  contact: OutlookPerson;
  day: PlainDate;
  startMinute: number | null;
  location: string | null;
  mapHref: string | null;
  categorySlug: string | null;
  notes: string | null;
  checklist: { done: number; total: number } | null;
}

export interface DatingOutlook {
  /** Soonest first. */
  upcoming: OutlookItem[];
  /** Arranged, over, and never written up. Most recent first. */
  unlogged: OutlookItem[];
}

export async function getDatingOutlook(
  ownerId: string,
  timezone: string,
  now: Date = new Date(),
): Promise<DatingOutlook> {
  const scope = await privacyScope();
  const today = calendarDateInTz(now, timezone);
  const contact: Prisma.ContactWhereInput = {
    isRomantic: true,
    isArchived: false,
    ...contactPrivacyWhere(scope),
  };
  const include = {
    contact: { select: { id: true, firstName: true, lastName: true } },
    category: { select: { slug: true, ownerId: true } },
    place: { select: PLACE_SELECT },
  } as const;

  // Two queries rather than one split afterwards: under a single cap, a pile
  // of old plans nobody closed would push out the date this evening.
  const [current, past, logged] = await Promise.all([
    prisma.plan.findMany({
      where: { ownerId, status: "PLANNED", plannedFor: { gte: plainDateToDb(today) }, contact },
      include,
      orderBy: [{ plannedFor: "asc" }, { plannedStartMinute: "asc" }],
      take: OUTLOOK_CAP,
    }),
    prisma.plan.findMany({
      where: {
        ownerId,
        status: "PLANNED",
        plannedFor: { lte: plainDateToDb(addPlainDays(today, -1)) },
        contact,
      },
      include,
      orderBy: [{ plannedFor: "desc" }, { plannedStartMinute: "desc" }],
      take: OUTLOOK_CAP,
    }),
    // A date can be logged ahead of time, and then no plan stands for it.
    prisma.dateEntry.findMany({
      where: {
        ownerId,
        contact,
        interaction: { occurredAt: { gt: now }, ...interactionPrivacyWhere(scope) },
      },
      include: {
        contact: { select: { id: true, firstName: true, lastName: true } },
        interaction: { select: { id: true, occurredAt: true, place: { select: PLACE_SELECT } } },
      },
      orderBy: { interaction: { occurredAt: "asc" } },
      take: OUTLOOK_CAP,
    }),
  ]);

  const fromPlan = (plan: (typeof current)[number]): OutlookItem[] => {
    if (!plan.contact || !plan.plannedFor) return [];
    const items = readPlanChecklist(plan.checklist);
    return [
      {
        id: plan.id,
        kind: "plan",
        title: plan.title,
        contact: plan.contact,
        day: plainDateFromDb(plan.plannedFor),
        startMinute: plan.plannedStartMinute,
        location: plan.location,
        // `Plan.place` and `Plan.category` are keyed on the id alone, so a
        // restored row can point into another account. See `listPlans`.
        mapHref: plan.place?.ownerId === ownerId ? mapLinkFor(plan.place) : null,
        categorySlug: plan.category?.ownerId === ownerId ? plan.category.slug : null,
        notes: plan.notes,
        checklist:
          items.length > 0
            ? { done: items.filter((item) => item.completed).length, total: items.length }
            : null,
      },
    ];
  };

  // A timed plan is over when it ends, which can be after midnight: drinks at
  // eleven last night may still be going. One with no time is over once its day
  // is, because until then it could still be this evening.
  const isOver = (plan: (typeof current)[number]): boolean => {
    if (!plan.plannedFor) return false;
    const day = plainDateFromDb(plan.plannedFor);
    if (plan.plannedStartMinute === null) return diffPlainDays(day, today) > 0;
    const start = planInstant(day, plan.plannedStartMinute, timezone);
    const minutes = plan.plannedDurationMinutes ?? DEFAULT_PLAN_MINUTES;
    return start.getTime() + minutes * 60_000 <= now.getTime();
  };

  const upcoming = [
    ...[...past, ...current].filter((plan) => !isOver(plan)).flatMap(fromPlan),
    ...logged.map((entry): OutlookItem => ({
      id: entry.interaction.id,
      kind: "logged",
      title: entry.venue ? `Date at ${entry.venue}` : "Date",
      contact: entry.contact,
      day: calendarDateInTz(entry.interaction.occurredAt, timezone),
      startMinute: zonedMinuteOfDay(entry.interaction.occurredAt, timezone),
      location: null,
      mapHref:
        entry.interaction.place?.ownerId === ownerId ? mapLinkFor(entry.interaction.place) : null,
      categorySlug: null,
      notes: null,
      checklist: null,
    })),
  ].sort(
    (a, b) =>
      plainDateToDb(a.day).getTime() - plainDateToDb(b.day).getTime() ||
      (a.startMinute ?? 0) - (b.startMinute ?? 0),
  );

  return {
    upcoming,
    unlogged: [...current.filter(isOver).reverse(), ...past.filter(isOver)].flatMap(fromPlan),
  };
}

export interface LastDate {
  day: PlainDate;
  venue: string | null;
  rating: number | null;
  wouldDoAgain: boolean | null;
}

export interface DatingRecall {
  last: LastDate;
  /** The newest "remember for next time", which may be from an earlier date. */
  nextTimeNotes: string | null;
}

/** The last date with each person, and what you told yourself to remember. */
export async function recallForContacts(
  ownerId: string,
  contactIds: string[],
  timezone: string,
  now: Date = new Date(),
): Promise<Map<string, DatingRecall>> {
  const recall = new Map<string, DatingRecall>();
  if (contactIds.length === 0) return recall;
  const scope = await privacyScope();

  const rows = await prisma.dateEntry.findMany({
    where: {
      ownerId,
      contactId: { in: contactIds },
      contact: contactPrivacyWhere(scope),
      interaction: { occurredAt: { lte: now }, ...interactionPrivacyWhere(scope) },
    },
    select: {
      contactId: true,
      venue: true,
      rating: true,
      wouldDoAgain: true,
      nextTimeNotes: true,
      interaction: { select: { occurredAt: true } },
    },
    // Times are kept to the minute, so two written up together can tie. The one
    // entered later is the later one.
    orderBy: [{ interaction: { occurredAt: "desc" } }, { createdAt: "desc" }],
  });

  for (const row of rows) {
    const known = recall.get(row.contactId);
    if (known) {
      known.nextTimeNotes ??= row.nextTimeNotes;
      continue;
    }
    recall.set(row.contactId, {
      last: {
        day: calendarDateInTz(row.interaction.occurredAt, timezone),
        venue: row.venue,
        rating: row.rating,
        wouldDoAgain: row.wouldDoAgain,
      },
      nextTimeNotes: row.nextTimeNotes,
    });
  }
  return recall;
}

export interface IdeaOption {
  id: string;
  title: string;
  /** Null for something you would do with anyone. */
  contactId: string | null;
}

/** Saved ideas nobody has picked a day for, to choose from when planning. */
export async function listOpenDateIdeas(ownerId: string): Promise<IdeaOption[]> {
  const scope = await privacyScope();
  return prisma.plan.findMany({
    where: {
      ownerId,
      status: "OPEN",
      OR: [
        { contactId: null },
        { contact: { isRomantic: true, isArchived: false, ...contactPrivacyWhere(scope) } },
      ],
    },
    select: { id: true, title: true, contactId: true },
    orderBy: { createdAt: "desc" },
    take: IDEA_CAP,
  });
}

/**
 * Every date that has happened, reduced to what the patterns page compares.
 *
 * Not limited to the current pipeline. What worked with somebody who is now a
 * friend, or in the past, is most of what there is to learn from.
 */
export async function listPatternDates(
  ownerId: string,
  now: Date = new Date(),
): Promise<PatternDate[]> {
  const scope = await privacyScope();
  const rows = await prisma.dateEntry.findMany({
    where: {
      ownerId,
      contact: contactPrivacyWhere(scope),
      interaction: { occurredAt: { lte: now }, ...interactionPrivacyWhere(scope) },
    },
    select: {
      contactId: true,
      rating: true,
      wouldDoAgain: true,
      venue: true,
      activityType: { select: { label: true, ownerId: true } },
      interaction: { select: { place: { select: { name: true, ownerId: true } } } },
      contact: {
        select: {
          romanticProfile: { select: { source: { select: { label: true, ownerId: true } } } },
        },
      },
    },
    orderBy: { interaction: { occurredAt: "desc" } },
  });

  return rows.map((row) => {
    const place = row.interaction.place;
    const source = row.contact.romanticProfile?.source;
    return {
      contactId: row.contactId,
      rating: row.rating,
      wouldDoAgain: row.wouldDoAgain,
      activity: row.activityType?.ownerId === ownerId ? row.activityType.label : null,
      // The saved place first, so two spellings of one venue count together.
      place: place?.ownerId === ownerId ? place.name : row.venue,
      source: source?.ownerId === ownerId ? source.label : null,
    };
  });
}
