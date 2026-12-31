import "server-only";
import { prisma } from "@/server/db/client";
import {
  contactPrivacyWhere,
  interactionPrivacyWhere,
  privacyScope,
  viaContactPrivacyWhere,
  viaOptionalContactPrivacyWhere,
} from "@/server/privacy/filter";
import {
  type PlainDate,
  addPlainDays,
  calendarDateInTz,
  diffPlainDays,
  endOfDayInTz,
  projectDateOccurrences,
  plainDateFromDb,
  zonedStartOfDay,
} from "@/lib/dates";
import { DUE_SOON_DAYS, daysUntilTouch } from "@/lib/cadence";
import { hasKnownYear, yearsSince, type DatePrecision } from "@/lib/date-precision";
import { fetchContactBirthdays, isBirthdayImportantDate } from "./birthdays";

export interface OverdueContact {
  id: string;
  firstName: string;
  lastName: string | null;
  avatarPath: string | null;
  cadenceDays: number | null;
  lastInteractionAt: Date | null;
  nextTouchAt: Date | null;
  /** Signed calendar-day distance in the account timezone. */
  daysUntilDue: number;
}

/**
 * Who you're due to reach out to, most overdue first.
 *
 * Reads `nextTouchAt`, which `recomputeContactActivity` keeps honest — so
 * backfilling old history never quietly clears someone off this list.
 */
export async function getOverdueContacts(
  ownerId: string,
  timezone: string,
  limit = 8,
): Promise<OverdueContact[]> {
  const now = new Date();
  const today = calendarDateInTz(now, timezone);
  const horizon = zonedStartOfDay(addPlainDays(today, DUE_SOON_DAYS + 1), timezone);

  const privacy = await privacyScope();
  const rows = await prisma.contact.findMany({
    where: {
      ownerId,
      isArchived: false,
      cadenceDays: { not: null },
      // Include the whole final calendar day in the account timezone. Using a
      // millisecond offset from `now` would omit later times on that day and
      // would also be wrong across daylight-saving transitions.
      nextTouchAt: { not: null, lt: horizon },
      ...contactPrivacyWhere(privacy),
    },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      avatarPath: true,
      cadenceDays: true,
      lastInteractionAt: true,
      nextTouchAt: true,
    },
    orderBy: { nextTouchAt: "asc" },
    take: limit,
  });

  return rows.map((row) => ({
    ...row,
    daysUntilDue: daysUntilTouch(row.nextTouchAt, timezone, now) ?? 0,
  }));
}

export interface UpcomingDate {
  id: string;
  label: string;
  contact: { id: string; firstName: string; lastName: string | null };
  term: { label: string; icon: string | null; color: string | null } | null;
  /** The next time it comes round. */
  occursOn: PlainDate;
  /** Date and precision to render; partial one-time dates stay partial. */
  displayDate: PlainDate;
  daysAway: number;
  /** Which anniversary this will be, when the original year is known. */
  turning: number | null;
  precision: DatePrecision;
  isBirthday: boolean;
}

/**
 * Birthdays and anniversaries coming up.
 *
 * Recurrence is resolved in code rather than SQL: a yearly date stored as
 * 1991-06-05 has to be projected onto this year or next, which no index can do.
 * Year-precision dates are skipped — "she moved sometime in 2019" is history,
 * not something to be reminded about.
 */
export async function getUpcomingDates(
  ownerId: string,
  timezone: string,
  windowDays = 45,
  limit = 8,
  contactId?: string,
): Promise<UpcomingDate[]> {
  const today = calendarDateInTz(new Date(), timezone);
  const horizon = addPlainDays(today, windowDays);

  const privacy = await privacyScope();
  const [rows, birthdays] = await Promise.all([
    prisma.importantDate.findMany({
      where: {
        ownerId,
        ...(contactId ? { contactId } : {}),
        contact: { isArchived: false, ...(privacy.unlocked ? {} : { isPrivate: false }) },
      },
      include: {
        type: true,
        contact: { select: { id: true, firstName: true, lastName: true } },
      },
    }),
    fetchContactBirthdays(ownerId, privacy, { contactId }),
  ]);

  const upcoming: UpcomingDate[] = [];

  // Contact.birthDate is authoritative. Birthday-typed legacy rows remain in
  // storage for reminder compatibility, but are hidden when a canonical value
  // exists so an account never sees the same birthday twice.
  const canonicalContactIds = new Set(birthdays.map((birthday) => birthday.contactId));
  const sources = [
    ...birthdays,
    ...rows.filter(
      (row) => !(canonicalContactIds.has(row.contactId) && isBirthdayImportantDate(row)),
    ),
  ];

  for (const row of sources) {
    const anchor = "canonicalBirthday" in row ? row.date : plainDateFromDb(row.date);
    // The shared projection already declines a recurring partial date, and for a
    // one-time one it returns the first possible day inside the window while the
    // stored anchor and precision go on to `displayDate` -- so "in 2019" is
    // still shown as "2019" rather than being resolved to a day nobody gave.
    const occursOn = projectDateOccurrences(anchor, row.precision, row.recurrence, today, {
      from: today,
      to: horizon,
    })[0];
    if (!occursOn) continue;

    const daysAway = diffPlainDays(today, occursOn);
    if (daysAway < 0 || diffPlainDays(occursOn, horizon) < 0) continue;

    upcoming.push({
      id: row.id,
      label: row.label,
      contact: row.contact,
      term: row.type ? { label: row.type.label, icon: row.type.icon, color: row.type.color } : null,
      occursOn,
      displayDate: row.recurrence === "NONE" ? anchor : occursOn,
      daysAway,
      turning:
        row.recurrence === "ANNUAL" && hasKnownYear(row.precision)
          ? yearsSince(anchor, row.precision, occursOn)
          : null,
      precision: row.recurrence === "NONE" ? row.precision : "DAY",
      isBirthday: "canonicalBirthday" in row || isBirthdayImportantDate(row),
    });
  }

  return upcoming.sort((a, b) => a.daysAway - b.daysAway).slice(0, limit);
}

export async function getRecentInteractions(ownerId: string, limit = 8) {
  const privacy = await privacyScope();
  return prisma.interaction.findMany({
    where: { ownerId, occurredAt: { lte: new Date() }, ...interactionPrivacyWhere(privacy) },
    include: {
      type: true,
      participants: {
        include: { contact: { select: { id: true, firstName: true, lastName: true } } },
      },
    },
    orderBy: { occurredAt: "desc" },
    take: limit,
  });
}

export async function getUpcomingInteractions(ownerId: string, limit = 5) {
  const privacy = await privacyScope();
  return prisma.interaction.findMany({
    where: { ownerId, occurredAt: { gt: new Date() }, ...interactionPrivacyWhere(privacy) },
    include: {
      type: true,
      participants: {
        include: { contact: { select: { id: true, firstName: true, lastName: true } } },
      },
    },
    orderBy: { occurredAt: "asc" },
    take: limit,
  });
}

export async function getOpenTasks(ownerId: string, limit = 8) {
  const privacy = await privacyScope();
  return prisma.task.findMany({
    where: { ownerId, completedAt: null, ...viaOptionalContactPrivacyWhere(privacy) },
    include: { contact: { select: { id: true, firstName: true, lastName: true } } },
    orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { priority: "desc" }],
    take: limit,
  });
}

export async function getOpenIdeas(ownerId: string, limit = 6) {
  const privacy = await privacyScope();
  return prisma.idea.findMany({
    where: { ownerId, status: "OPEN", ...viaOptionalContactPrivacyWhere(privacy) },
    include: { contact: { select: { id: true, firstName: true, lastName: true } } },
    orderBy: { createdAt: "desc" },
    take: limit,
  });
}

export interface DashboardStats {
  people: number;
  interactionsThisMonth: number;
  interactionsTotal: number;
  overdue: number;
  openTasks: number;
  openIdeas: number;
}

export async function getStats(ownerId: string, timezone: string): Promise<DashboardStats> {
  const now = new Date();
  const today = calendarDateInTz(now, timezone);
  const dueThrough = endOfDayInTz(now, timezone);
  // Midnight in the account's zone, not UTC's: a call on the last evening of
  // May is not one of June's.
  const monthStart = zonedStartOfDay({ ...today, day: 1 }, timezone);

  const privacy = await privacyScope();
  const contactPrivacy = contactPrivacyWhere(privacy);
  const interactionPrivacy = interactionPrivacyWhere(privacy);

  // Counts are filtered too: a total that shifts when you unlock is itself a
  // disclosure that something is hidden.
  const [people, interactionsThisMonth, interactionsTotal, overdue, openTasks, openIdeas] =
    await Promise.all([
      prisma.contact.count({ where: { ownerId, isArchived: false, ...contactPrivacy } }),
      prisma.interaction.count({
        where: { ownerId, occurredAt: { gte: monthStart, lte: now }, ...interactionPrivacy },
      }),
      prisma.interaction.count({ where: { ownerId, occurredAt: { lte: now }, ...interactionPrivacy } }),
      prisma.contact.count({
        where: {
          ownerId,
          isArchived: false,
          cadenceDays: { not: null },
          nextTouchAt: { lte: dueThrough },
          ...contactPrivacy,
        },
      }),
      prisma.task.count({ where: { ownerId, completedAt: null, ...viaOptionalContactPrivacyWhere(privacy) } }),
      prisma.idea.count({ where: { ownerId, status: "OPEN", ...viaOptionalContactPrivacyWhere(privacy) } }),
    ]);

  return { people, interactionsThisMonth, interactionsTotal, overdue, openTasks, openIdeas };
}
