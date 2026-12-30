import "server-only";
import { Prisma, type DatePrecision, type ReminderEntity } from "@prisma/client";
import { prisma } from "@/server/db/client";
import {
  addPlainDays,
  calendarDateInTz,
  comparePlainDates,
  diffPlainDays,
  endOfDayInTz,
  nextOccurrence,
  plainDateFromDb,
  plainDateKey,
  plainDateToDb,
  todayInTz,
  zonedStartOfDay,
  type PlainDate,
  type Recurrence,
} from "@/lib/dates";
import {
  dueOccurrence,
  effectivePlanReminderDays,
  effectiveReminderDays,
  readReminderPolicy,
} from "@/lib/reminders";
import {
  birthdayContactSelect,
  birthdayProjectionId,
  contactIdFromBirthdayProjectionId,
  isBirthdayImportantDate,
  projectContactBirthday,
} from "@/server/queries/birthdays";
import {
  COMING_UP_DAYS,
  ageOn,
  cadenceMessage,
  dailyOccurrence,
  digestIsDue,
  digestMessage,
  importantDateMessage,
  scheduledPlanMessage,
  reminderDedupKey,
  taskMessage,
  type DigestItem,
  type ReminderMessage,
  type SchedulingPolicy,
} from "@/lib/reminder-schedule";
import { formatPlanTime } from "@/lib/plan-time";
import { followUpDueDate } from "@/lib/happenings";
import { OUTING_LOOKAHEAD_DAYS, isOutingDay, pickOuting } from "@/lib/partner";
import { happeningDatesOf } from "@/server/services/happenings";
import {
  LEDGER_RETENTION_DAYS,
  MAX_DELIVERY_ATTEMPTS,
  PRUNABLE_POLICIES,
  PROBE_INTERVAL_MS,
  dueForProbe,
  shouldPause,
} from "@/lib/channel-health";
import { deliverToChannel } from "./notify";
import { createLogger } from "@/server/log";

const MAX_ATTEMPTS = MAX_DELIVERY_ATTEMPTS;
/** How soon after a failed send the next attempt may be made. */
const FIRST_RETRY_MS = 60_000;
/**
 * How long a row is held while its delivery is in flight, both when it is
 * first written and when a retry claims it. Longer than any delivery can take:
 * the HTTP channels abort at fifteen seconds and SMTP is bounded to about a
 * minute of connecting, greeting and sending. Only after this can another
 * pass conclude the sender is gone and take the row over.
 */
const CLAIM_LEASE_MS = 5 * 60_000;
const DEFAULT_TIMEZONE = "America/New_York";

/** A retry that is neither owed now nor cancelled: leave the row for a later pass. */
const NOT_YET = Symbol("not-yet");

const deliveryLog = createLogger("reminders");

/**
 * One line in the container log for every failed attempt.
 *
 * The ledger already held the reason, but only Settings read it back, so an
 * operator looking at `docker logs` saw at most a failure count and never why.
 * The fields identify the channel and the attempt and nothing about who the
 * reminder was for: no entity id, which would be a stable handle on one person
 * across every line, and no subject or body. The reason is a transport error,
 * and the logger strips anything credential-shaped from it on the way out.
 */
function reportFailure(
  channel: Pick<Channel, "id" | "kind">,
  policy: string,
  attempt: number,
  reason: string,
  nextAttemptAt: Date | null,
  paused: boolean,
) {
  deliveryLog.warn("delivery failed", {
    channel: channel.id,
    kind: channel.kind,
    policy,
    attempt,
    maxAttempts: MAX_ATTEMPTS,
    reason,
    ...(nextAttemptAt ? { retryAt: nextAttemptAt.toISOString() } : { gaveUp: true }),
    ...(paused ? { paused: true } : {}),
  });
}

type Db = typeof prisma;
type Channel = Awaited<ReturnType<Db["notificationChannel"]["findFirstOrThrow"]>>;

/** One thing owed to one owner on one occurrence; fanned out per channel. */
type Candidate = ReminderMessage & {
  /** Legacy identities this candidate took over; see `supersededPairs`. */
  supersedes?: string[];
  entityType: ReminderEntity;
  entityId: string;
  policy: SchedulingPolicy;
  occurrence: string;
  scheduledFor: Date;
  offsetDays: number;
};

type UserSchedule = {
  id: string;
  preference: {
    timezone: string;
    privacyLockEnabled: boolean;
    digestEnabled: boolean;
    digestHour: number;
  } | null;
  notificationChannels: Channel[];
};

/** An owner the scheduler may act for: one whose preference row exists. */
type ScheduledUser = UserSchedule & { preference: NonNullable<UserSchedule["preference"]> };

/** The owner's clock, as every policy sees it. */
type Schedule = { timezone: string; locked: boolean; today: PlainDate };

function scheduleFor(user: Pick<ScheduledUser, "preference">, now: Date): Schedule {
  const timezone = user.preference.timezone || DEFAULT_TIMEZONE;
  return {
    timezone,
    locked: user.preference.privacyLockEnabled,
    today: todayInTz(timezone, now),
  };
}

/**
 * Identifies one occurrence independently of the channel it was sent to.
 *
 * Both sides go through `plainDateKey` so a `@db.Date` read back as a Date and
 * a computed `PlainDate` cannot format differently — the set would silently
 * never match, and the failure would look like the guard simply not working.
 */
function orphanKey(entityId: string, occurrence: PlainDate, offset: number): string {
  return `${entityId}|${plainDateKey(occurrence)}|${offset}`;
}

/**
 * Without a preference row there is no timezone to anchor a day to and no
 * lock setting to honour — and reading the lock as "off" would send a
 * private person's name out of the building for an owner who set a PIN
 * before a partial import dropped the row. The avatar query treats that
 * state as locked; so does this, by leaving such an owner alone entirely.
 * Their next request creates the row, and the next pass picks them up.
 */
function hasPreferences(user: UserSchedule): user is ScheduledUser {
  return user.preference !== null;
}

/** Archived people never get reminders; private ones only while the lock is off. */
function visibleContact(locked: boolean) {
  return { isArchived: false, ...(locked ? { isPrivate: false } : {}) };
}

function personName(contact: { firstName: string; lastName: string | null }): string {
  return [contact.firstName, contact.lastName].filter(Boolean).join(" ");
}

const CONTACT_NAME = { select: { firstName: true, lastName: true } } as const;

/**
 * A cadence is due for the whole of its local day, the way the overdue count,
 * the People filter and the contact card already read it — not from the
 * instant `nextTouchAt` happens to hold, which for someone last seen in the
 * evening would keep the reminder until that evening comes round.
 */
function cadenceWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule, now: Date) {
  return {
    ownerId: user.id,
    ...visibleContact(schedule.locked),
    nextTouchAt: { lte: endOfDayInTz(now, schedule.timezone) },
  };
}

/**
 * A task's contact must belong to the same owner. The two are independent
 * foreign keys, so a repaired or partially imported row can point at someone
 * else's person; that name must never travel through this owner's channels.
 */
function taskContactWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule) {
  return { OR: [{ contactId: null }, { contact: { ownerId: user.id, ...visibleContact(schedule.locked) } }] };
}

function taskWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule) {
  return {
    ownerId: user.id,
    completedAt: null,
    dueDate: { lte: plainDateToDb(schedule.today) },
    ...taskContactWhere(user, schedule),
  };
}

/**
 * The plans a reminder can be owed for.
 *
 * `PLANNED` only. An `OPEN` plan carrying a `plannedFor` is either pencilled in
 * or left over from "Not planned after all", and neither is an arrangement to
 * announce — the same distinction `completePlan` draws when it declines to read
 * a day off an open row. A plan with nobody attached still reminds: "Nobody
 * yet" is a real way to arrange an evening.
 */
function planWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule) {
  return {
    ownerId: user.id,
    status: "PLANNED" as const,
    plannedFor: { not: null },
    // `Plan.contact` is keyed on `(ownerId, contactId)`, so the join already
    // cannot reach another account — the owner is repeated here for the case
    // that key cannot cover, a restore written with foreign key checks off.
    // The relation is optional, so an unattached plan is a real answer and has
    // to be spelled out; a contactId that resolves to nothing matches neither
    // branch and is left alone, which is the right answer for a broken row.
    OR: [
      { contactId: null },
      { contact: { ownerId: user.id, ...visibleContact(schedule.locked) } },
    ],
  };
}

const PLAN_SELECT = {
  id: true, title: true, plannedFor: true, plannedStartMinute: true, reminderDaysBefore: true,
  contact: { select: { firstName: true, lastName: true } },
} as const;

/**
 * A birthday is `Contact.birthDate`, not an `ImportantDate` row — see
 * `src/server/queries/birthdays.ts`. Every screen already reads it that way;
 * the scheduler did not, so a birthday entered on the contact form produced no
 * reminder and no digest line at all. Both paths below go through one source
 * so they cannot drift apart again: what the digest lists is what gets sent.
 */
type DateSource = {
  /** `ImportantDate.id`, or the birthday projection id. Stored as `entityId`. */
  key: string;
  /**
   * A legacy birthday row whose ledger history this source continues.
   *
   * The key itself never changes — it is the projection id for the life of the
   * contact, whatever rows come and go around it. Borrowing the legacy row's id
   * instead looks like continuity and is not: adding a birthday-typed date to a
   * contact whose birthday had already been sent would move the identity out
   * from under the ledger row and send the occurrence a second time. So the old
   * identity is read, never adopted.
   */
  supersedes?: string[];
  contactId: string;
  label: string;
  contactName: string;
  anchor: PlainDate;
  recurrence: Recurrence;
  reminderDaysBefore: unknown;
  /**
   * The year of birth, for a birthday recorded to the day. Absent for every
   * other date, and for a birthday whose year is unknown — `MONTH_DAY` stores
   * a placeholder year, and an age counted from it would be invented.
   */
  birthYear?: number;
};

/**
 * A reminder has to name a day. `DAY` and `MONTH_DAY` have one — `MONTH_DAY`
 * is a birthday whose year is unknown, which is still every year on the same
 * date. `MONTH` and `YEAR` do not, and `projectDateOccurrences` refuses to
 * invent one for them; announcing "today" off a stored placeholder day is the
 * lie that `DatePrecision` exists to prevent.
 */
const REMINDABLE_PRECISION: ReadonlySet<DatePrecision> = new Set(["DAY", "MONTH_DAY"]);

const IMPORTANT_DATE_SELECT = {
  id: true, contactId: true, label: true, date: true, precision: true, recurrence: true, reminderDaysBefore: true,
  contact: { select: { firstName: true, lastName: true } },
  type: { select: { slug: true } },
} as const;

function birthdaySource(
  contact: Parameters<typeof projectContactBirthday>[0],
  supersedes?: string[],
): DateSource | null {
  const birthday = projectContactBirthday(contact);
  if (!birthday || !REMINDABLE_PRECISION.has(birthday.precision)) return null;
  return {
    key: birthdayProjectionId(birthday.contactId),
    supersedes,
    contactId: birthday.contactId,
    label: birthday.label,
    contactName: personName(birthday.contact),
    anchor: birthday.date,
    recurrence: birthday.recurrence,
    // A legacy birthday row lends its offsets, exactly as it lends them to the
    // projection on screen, so an account that configured one keeps them.
    reminderDaysBefore: birthday.reminderDaysBefore,
    ...(birthday.precision === "DAY" ? { birthYear: birthday.date.year } : {}),
  };
}

/**
 * An important-date row as a source, or null when it has no day to name.
 *
 * The same `REMINDABLE_PRECISION` gate the canonical birthday has always had.
 * Rows never went through it: an anniversary saved as "June 2019" is stored
 * as 2019-06-01 with `MONTH` precision, and the scheduler read that stored
 * day as real — announcing "Anniversary is today" every first of June, a
 * date nobody gave. Found while adding the "Coming up" section, which would
 * have listed the same invented day.
 */
function importantDateSource(row: {
  id: string;
  contactId: string;
  label: string;
  date: Date;
  precision: DatePrecision;
  recurrence: Recurrence;
  reminderDaysBefore: unknown;
  contact: { firstName: string; lastName: string | null };
  type: { slug: string } | null;
}): DateSource | null {
  if (!REMINDABLE_PRECISION.has(row.precision)) return null;
  const anchor = plainDateFromDb(row.date);
  return {
    key: row.id,
    contactId: row.contactId,
    label: row.label,
    contactName: personName(row.contact),
    anchor,
    recurrence: row.recurrence,
    reminderDaysBefore: row.reminderDaysBefore,
    // A legacy birthday row answers only when the contact has no canonical
    // birthday; it carries its own precision, so the same rule applies.
    ...(isBirthdayImportantDate(row) && row.precision === "DAY" ? { birthYear: anchor.year } : {}),
  };
}

/**
 * Every dated thing this owner could be reminded about, canonical birthdays
 * included and legacy birthday rows suppressed behind them.
 *
 * The suppression matters twice over: two reminders for one birthday, and a
 * reminder fired off a stale duplicate row after the contact form updated the
 * canonical date. `dashboard.ts` and the contact page draw the same line.
 */
async function dateSourcesForUser(
  db: Db,
  user: Pick<ScheduledUser, "id">,
  schedule: Schedule,
): Promise<DateSource[]> {
  const [rows, contacts] = await Promise.all([
    db.importantDate.findMany({
      where: { ownerId: user.id, contact: { ownerId: user.id, ...visibleContact(schedule.locked) } },
      select: IMPORTANT_DATE_SELECT,
    }),
    db.contact.findMany({
      where: { ownerId: user.id, birthDate: { not: null }, ...visibleContact(schedule.locked) },
      select: birthdayContactSelect,
    }),
  ]);
  // Every contact holding a canonical birthday, precise enough to remind or
  // not. Keyed off the remindable ones instead, a birthday recorded as a month
  // would leave its legacy row live — and that row would announce an exact day
  // the contact page does not show, which is the invention this all exists to
  // prevent. An unknown day means silence, not a fallback to the stale row.
  const canonical = new Set(contacts.map((contact) => contact.id));
  // Every birthday-typed row for the contact, not the first: they are all
  // suppressed, so any of them could be the one holding the ledger history for
  // the occurrence in flight, and missing it sends the birthday again.
  const legacyBirthdayIds = new Map<string, string[]>();
  for (const row of rows) {
    if (!isBirthdayImportantDate(row)) continue;
    legacyBirthdayIds.set(row.contactId, [...(legacyBirthdayIds.get(row.contactId) ?? []), row.id]);
  }
  const birthdays = contacts
    .map((contact) => birthdaySource(contact, legacyBirthdayIds.get(contact.id)))
    .filter((row): row is DateSource => row !== null);
  const dates = rows
    .filter((row) => !(canonical.has(row.contactId) && isBirthdayImportantDate(row)))
    .map(importantDateSource)
    .filter((source): source is DateSource => source !== null);
  return [...dates, ...birthdays];
}

/**
 * Deliveries a superseded identity is already carrying, keyed per channel.
 *
 * An install upgrading into canonical birthdays has already sent the occurrence
 * in flight under the legacy row's id, which the ledger cannot match under the
 * new key. Rather than moving the identity — which only relocates the problem —
 * the old one is read and its deliveries are skipped.
 *
 * Per channel, because the candidate is fanned out per channel and the ledger
 * is keyed that way: an owner whose email had the legacy reminder and who adds
 * a webhook the same day should still get it there. Sent or still being
 * retried both count; a *cancelled* row does not, since nothing will deliver it
 * and suppressing on one would lose the birthday rather than repeat it.
 */
async function supersededPairs(
  db: Db,
  ownerId: string,
  candidates: Candidate[],
): Promise<Set<string>> {
  const ids = [...new Set(candidates.flatMap((candidate) => candidate.supersedes ?? []))];
  if (ids.length === 0) return new Set();
  const rows = await db.reminderLog.findMany({
    where: {
      ownerId,
      entityType: "IMPORTANT_DATE",
      entityId: { in: ids },
      OR: [{ ok: true }, { nextAttemptAt: { not: null } }],
    },
    select: { entityId: true, scheduledFor: true, offsetDays: true, channelId: true },
  });
  return new Set(rows.map((row) =>
    supersededKey(row.entityId, row.scheduledFor, row.offsetDays, row.channelId),
  ));
}

function supersededKey(entityId: string, scheduledFor: Date, offsetDays: number, channelId: string | null): string {
  return [entityId, scheduledFor.toISOString().slice(0, 10), offsetDays, channelId ?? ""].join("\u0000");
}

/** The same source, re-read for one stored `entityId` when a retry claims it. */
async function dateSourceById(
  db: Db,
  user: Pick<ScheduledUser, "id">,
  schedule: Schedule,
  entityId: string,
): Promise<DateSource | null> {
  const contactId = contactIdFromBirthdayProjectionId(entityId);
  if (contactId) {
    const contact = await db.contact.findFirst({
      where: { id: contactId, ownerId: user.id, birthDate: { not: null }, ...visibleContact(schedule.locked) },
      select: birthdayContactSelect,
    });
    return contact ? birthdaySource(contact) : null;
  }
  const row = await db.importantDate.findFirst({
    where: { id: entityId, ownerId: user.id, contact: { ownerId: user.id, ...visibleContact(schedule.locked) } },
    select: IMPORTANT_DATE_SELECT,
  });
  if (!row) return null;
  // A birthday row superseded by a canonical birthday no longer speaks for
  // itself: the canonical date answers, still under this row's ledger identity
  // so the retry keeps its dedup key. If the canonical birthday has no day to
  // name, nothing is owed — the stale row must not stand in for it.
  if (isBirthdayImportantDate(row)) {
    const contact = await db.contact.findFirst({
      // The same visibility predicate as the row read above. Defensive rather
      // than load-bearing: the read above gates this one on the identical
      // predicate, so no caller can reach here with a contact this would
      // exclude. It is here because a reader should not have to prove that,
      // and because the projection-id branch already reads this way — two
      // lookups of the same thing filtering differently is how the next
      // change to either one goes wrong.
      where: {
        id: row.contactId, ownerId: user.id, birthDate: { not: null },
        ...visibleContact(schedule.locked),
      },
      select: birthdayContactSelect,
    });
    if (contact) return birthdaySource(contact, [row.id]);
  }
  return importantDateSource(row);
}

/**
 * How far past today the digest looks. Standalone reminders are unaffected:
 * each still fires on its own policy, on its own day.
 */
const DIGEST_LOOKAHEAD_DAYS = 2;

/**
 * The digest reads wider than any delivery policy does, so it gets its own
 * where-fragments rather than reusing `cadenceWhere` and `taskWhere`.
 *
 * Those two decide what is *owed* — widening them would send every reminder
 * two days early, which is the opposite of what a look-ahead is for. Seeing an
 * item here must never be able to create its standalone candidate, so the two
 * reads are kept deliberately apart even though they overlap.
 */
function digestCadenceWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule, through: PlainDate) {
  return {
    ownerId: user.id,
    ...visibleContact(schedule.locked),
    // The last instant of the final local day, so a cadence due that evening
    // is included, the way `cadenceWhere` reads its own day.
    nextTouchAt: { lte: new Date(zonedStartOfDay(addPlainDays(through, 1), schedule.timezone).getTime() - 1) },
  };
}

function digestTaskWhere(user: Pick<ScheduledUser, "id">, schedule: Schedule, through: PlainDate) {
  return {
    ownerId: user.id,
    completedAt: null,
    dueDate: { lte: plainDateToDb(through) },
    ...taskContactWhere(user, schedule),
  };
}

/**
 * What the digest says about the person marked as your partner.
 *
 * They get no keep-in-touch reminder, so this is where they are remembered
 * instead: something in their life finished yesterday, or, once a week, the two
 * of you have nothing arranged and there is an idea saved. Digest lines only,
 * never a reminder of their own.
 *
 * A happening whose follow-up is already on the task list is left out: the task
 * says the same thing on the same day.
 */
async function partnerItemsForUser(
  db: Db,
  user: Pick<ScheduledUser, "id">,
  schedule: Schedule,
): Promise<DigestItem[]> {
  const partners = await db.contact.findMany({
    where: { ownerId: user.id, isPartner: true, ...visibleContact(schedule.locked) },
    select: { id: true, firstName: true, lastName: true },
    orderBy: { id: "asc" },
  });
  const items: DigestItem[] = [];
  for (const partner of partners) {
    const base = { kind: "PARTNER" as const, contactName: personName(partner), date: schedule.today };

    const happenings = await db.happening.findMany({
      where: {
        ownerId: user.id,
        contactId: partner.id,
        followUpTaskId: null,
        acknowledgedAt: null,
        date: { lt: plainDateToDb(schedule.today) },
      },
      select: { title: true, date: true, precision: true, endDate: true, endPrecision: true },
    });
    for (const row of happenings) {
      if (comparePlainDates(followUpDueDate(happeningDatesOf(row)), schedule.today) !== 0) continue;
      items.push({ ...base, about: "ASK", title: row.title });
    }

    if (!isOutingDay(schedule.today)) continue;
    const arranged = await db.plan.count({
      where: {
        ownerId: user.id,
        contactId: partner.id,
        status: "PLANNED",
        plannedFor: {
          gte: plainDateToDb(schedule.today),
          lte: plainDateToDb(addPlainDays(schedule.today, OUTING_LOOKAHEAD_DAYS)),
        },
      },
    });
    if (arranged > 0) continue;
    const ideas = await db.plan.findMany({
      where: { ownerId: user.id, status: "OPEN", OR: [{ contactId: partner.id }, { contactId: null }] },
      select: { title: true, contactId: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const outing = pickOuting(ideas, partner.id, schedule.today);
    if (outing) items.push({ ...base, about: "OUTING", title: outing.title });
  }
  return items;
}

/** Selects only fields that are permitted to leave the server in a digest. */
async function digestItemsForUser(
  db: Db,
  user: Pick<ScheduledUser, "id">,
  schedule: Schedule,
  // Passed in rather than re-read: a scheduled pass has already built these to
  // decide what is owed, and the digest must describe that same set.
  dates: DateSource[],
): Promise<DigestItem[]> {
  const through = addPlainDays(schedule.today, DIGEST_LOOKAHEAD_DAYS);
  const [cadence, tasks, plans, partner] = await Promise.all([
    db.contact.findMany({
      where: digestCadenceWhere(user, schedule, through),
      select: { firstName: true, lastName: true, nextTouchAt: true },
    }),
    db.task.findMany({
      where: digestTaskWhere(user, schedule, through),
      select: { title: true, dueDate: true, contact: { select: { firstName: true, lastName: true } } },
    }),
    // Bounded by the same look-ahead as the rest, and by the day itself rather
    // than by the plan's reminder policy: a plan with no reminders set is
    // still an evening you have arranged this week, and the digest is a
    // summary of what is coming rather than a second copy of what was sent.
    db.plan.findMany({
      where: {
        ...planWhere(user, schedule),
        plannedFor: { gte: plainDateToDb(schedule.today), lte: plainDateToDb(through) },
      },
      select: { title: true, plannedFor: true, contact: { select: { firstName: true, lastName: true } } },
    }),
    partnerItemsForUser(db, user, schedule),
  ]);
  const items: DigestItem[] = [...partner];
  // An important date enters the digest on the days its own reminder policy
  // would speak, not on a flat two-day window: a birthday a week out is worth
  // knowing about precisely because its policy says a week. The look-ahead
  // adds the next two days' worth of those, so a reminder that will arrive
  // tomorrow is previewed today rather than being the first you hear of it.
  // Nested with the look-ahead day outermost so the earliest day that reaches
  // an occurrence is the one recorded: a policy is stored as written, so
  // offsets are not necessarily ascending, and `[0, 1]` would otherwise file a
  // reminder owed today as tomorrow's preview.
  const seen = new Set<string>();
  for (let ahead = 0; ahead <= DIGEST_LOOKAHEAD_DAYS; ahead++) {
    for (const date of dates) {
      for (const offset of effectiveReminderDays(readReminderPolicy(date.reminderDaysBefore))) {
        const occurrence = dueOccurrence(
          date.anchor, date.recurrence, addPlainDays(schedule.today, ahead), offset,
        );
        if (!occurrence) continue;
        // Two offsets on two different days can name the same occurrence.
        // Keyed by row id, not by what is displayed: two people with the same
        // name sharing a birthday are two entries, not one.
        const key = `${date.key}\u0000${plainDateKey(occurrence)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          kind: "IMPORTANT_DATE", label: date.label, contactName: date.contactName,
          date: occurrence, age: ageOn(date.birthYear, occurrence), preview: ahead > 0,
        });
      }
    }
  }
  // "Coming up": every important date in the next two weeks that the section
  // above did not already list — a birthday ten days out, under the default
  // policy of a week before and on the day, is otherwise unmentioned until
  // three days from now. A date whose reminders were switched off is left out:
  // "no reminders" is an answer about this date, and a daily list of it would
  // be one. The same visibility rules apply as above, since these are the same
  // sources; nothing is read that the section above could not have shown.
  const horizon = addPlainDays(schedule.today, COMING_UP_DAYS);
  for (const date of dates) {
    if (effectiveReminderDays(readReminderPolicy(date.reminderDaysBefore)).length === 0) continue;
    const occurrence = nextOccurrence(date.anchor, schedule.today, date.recurrence);
    if (!occurrence || comparePlainDates(occurrence, horizon) > 0) continue;
    if (seen.has(`${date.key}\u0000${plainDateKey(occurrence)}`)) continue;
    items.push({
      kind: "UPCOMING_DATE", label: date.label, contactName: date.contactName,
      date: occurrence, age: ageOn(date.birthYear, occurrence), preview: true,
    });
  }
  for (const plan of plans) {
    if (plan.plannedFor) {
      const day = plainDateFromDb(plan.plannedFor);
      items.push({
        kind: "PLAN", title: plan.title,
        contactName: plan.contact ? personName(plan.contact) : null,
        date: day, preview: diffPlainDays(schedule.today, day) > 0,
      });
    }
  }
  for (const contact of cadence) {
    if (contact.nextTouchAt) {
      const due = calendarDateInTz(contact.nextTouchAt, schedule.timezone);
      items.push({
        kind: "CADENCE", contactName: personName(contact),
        date: due, preview: diffPlainDays(schedule.today, due) > 0,
      });
    }
  }
  for (const task of tasks) {
    if (task.dueDate) {
      const due = plainDateFromDb(task.dueDate);
      items.push({
        kind: "TASK", title: task.title,
        contactName: task.contact ? personName(task.contact) : null,
        date: due, preview: diffPlainDays(schedule.today, due) > 0,
      });
    }
  }
  return items;
}

async function candidatesForUser(db: Db, user: ScheduledUser, now: Date): Promise<Candidate[]> {
  const schedule = scheduleFor(user, now);
  const candidates: Candidate[] = [];

  const dates = await dateSourcesForUser(db, user, schedule);
  for (const date of dates) {
    for (const offset of effectiveReminderDays(readReminderPolicy(date.reminderDaysBefore))) {
      const occurrence = dueOccurrence(date.anchor, date.recurrence, schedule.today, offset);
      if (!occurrence) continue;
      candidates.push({
        supersedes: date.supersedes,
        entityType: "IMPORTANT_DATE",
        entityId: date.key,
        policy: "IMPORTANT_DATE_OFFSET",
        occurrence: plainDateKey(occurrence),
        scheduledFor: plainDateToDb(occurrence),
        offsetDays: offset,
        ...importantDateMessage(
          date.label, date.contactName, occurrence, schedule.today, ageOn(date.birthYear, occurrence),
        ),
      });
    }
  }

  const cadence = await db.contact.findMany({
    where: cadenceWhere(user, schedule, now),
    select: { id: true, firstName: true, lastName: true, nextTouchAt: true },
  });
  for (const contact of cadence) {
    if (!contact.nextTouchAt) continue;
    const dueDay = calendarDateInTz(contact.nextTouchAt, schedule.timezone);
    candidates.push({
      entityType: "CADENCE",
      entityId: contact.id,
      policy: "OVERDUE_CADENCE",
      occurrence: contact.nextTouchAt.toISOString(),
      scheduledFor: plainDateToDb(dueDay),
      offsetDays: 0,
      ...cadenceMessage(personName(contact), dueDay, schedule.today),
    });
  }

  const tasks = await db.task.findMany({
    where: taskWhere(user, schedule),
    include: { contact: CONTACT_NAME },
  });
  for (const task of tasks) {
    if (!task.dueDate) continue;
    const dueDay = plainDateFromDb(task.dueDate);
    candidates.push({
      entityType: "TASK",
      entityId: task.id,
      policy: "INCOMPLETE_TASK_DUE",
      occurrence: plainDateKey(dueDay),
      scheduledFor: plainDateToDb(dueDay),
      offsetDays: 0,
      ...taskMessage(task.title, task.contact ? personName(task.contact) : null, dueDay, schedule.today),
    });
  }

  const plans = await db.plan.findMany({ where: planWhere(user, schedule), select: PLAN_SELECT });
  for (const plan of plans) {
    if (!plan.plannedFor) continue;
    const day = plainDateFromDb(plan.plannedFor);
    for (const offset of effectivePlanReminderDays(readReminderPolicy(plan.reminderDaysBefore))) {
      // `dueOccurrence` verbatim, with a `"NONE"` recurrence: `nextOccurrence`
      // returns a one-off anchor only when it is on or after `from`, so the
      // existing helper already answers "is this single day exactly `offset`
      // days out?" and needs no projection of its own.
      const occurrence = dueOccurrence(day, "NONE", schedule.today, offset);
      if (!occurrence) continue;
      candidates.push({
        entityType: "PLAN",
        entityId: plan.id,
        policy: "SCHEDULED_PLAN",
        occurrence: plainDateKey(occurrence),
        scheduledFor: plainDateToDb(occurrence),
        offsetDays: offset,
        ...scheduledPlanMessage(
          plan.title,
          plan.contact ? personName(plan.contact) : null,
          occurrence,
          schedule.today,
          formatPlanTime(plan.plannedStartMinute),
        ),
      });
    }
  }

  if (user.preference.digestEnabled && digestIsDue(now, schedule.timezone, user.preference.digestHour)) {
    const digestItems = await digestItemsForUser(db, user, schedule, dates);
    candidates.push({
      entityType: "DIGEST",
      entityId: user.id,
      policy: "DAILY_DIGEST",
      occurrence: dailyOccurrence(now, schedule.timezone),
      scheduledFor: plainDateToDb(schedule.today),
      offsetDays: 0,
      ...digestMessage(digestItems, schedule.today),
    });
  }
  return candidates;
}

/**
 * Whether a delivery is still owed, and what it should say now. Every send
 * passes through here, first attempts and retries alike, once its row is held.
 *
 * Deliberately not "is it among today's candidates": a send that fails on the
 * last hourly pass of a day is first retried on the next day's, when the
 * occurrence is no longer due and would never match. Each policy instead
 * re-reads its own row and applies the same ownership, archive and privacy
 * rules it was created under, so a completed task, a corrected date, a
 * contact made private or a digest switched off cancels the delivery — and
 * nothing else does. The one thing checked forwards rather than backwards is
 * that the occurrence has arrived in the owner's timezone *as it is now*: a
 * candidate read just after midnight in one zone is not yet due in a zone
 * the owner moved to a moment later, and goes out when it is.
 */
async function currentMessage(
  db: Db,
  user: Pick<ScheduledUser, "id" | "preference">,
  log: {
    entityType: ReminderEntity;
    entityId: string;
    schedulingPolicy: string;
    scheduledFor: Date;
    offsetDays: number;
    channelId: string | null;
    dedupKey: string;
  },
  now: Date,
): Promise<ReminderMessage | null | typeof NOT_YET> {
  const schedule = scheduleFor(user, now);
  const scheduled = plainDateFromDb(log.scheduledFor);

  switch (log.schedulingPolicy as SchedulingPolicy) {
    case "IMPORTANT_DATE_OFFSET": {
      const date = await dateSourceById(db, user, schedule, log.entityId);
      if (!date || !effectiveReminderDays(readReminderPolicy(date.reminderDaysBefore)).includes(log.offsetDays)) {
        return null;
      }
      // The date may have been corrected since: it is still owed only if it
      // still falls on the occurrence this row was written for.
      const occurrence = dueOccurrence(
        date.anchor,
        date.recurrence,
        addPlainDays(scheduled, -log.offsetDays),
        log.offsetDays,
      );
      if (!occurrence || plainDateKey(occurrence) !== plainDateKey(scheduled)) return null;
      if (diffPlainDays(schedule.today, occurrence) > log.offsetDays) return NOT_YET;
      return importantDateMessage(
        date.label, date.contactName, occurrence, schedule.today, ageOn(date.birthYear, occurrence),
      );
    }
    case "OVERDUE_CADENCE": {
      const contact = await db.contact.findFirst({
        where: { id: log.entityId, ownerId: user.id, ...visibleContact(schedule.locked) },
        select: { firstName: true, lastName: true, nextTouchAt: true },
      });
      if (!contact?.nextTouchAt || !log.channelId) return null;
      // An interaction logged since moved the cadence on; that reminder is
      // spent. The test is the instant the row was keyed by, not the local
      // date it fell on: a timezone change can move the date without the
      // cadence itself having moved, and must not cost the reminder.
      const stillOwed = reminderDedupKey({
        ownerId: user.id,
        entityType: log.entityType,
        entityId: log.entityId,
        policy: "OVERDUE_CADENCE",
        occurrence: contact.nextTouchAt.toISOString(),
        offsetDays: log.offsetDays,
        channelId: log.channelId,
      }) === log.dedupKey;
      if (!stillOwed) return null;
      if (contact.nextTouchAt > endOfDayInTz(now, schedule.timezone)) return NOT_YET;
      return cadenceMessage(
        personName(contact),
        calendarDateInTz(contact.nextTouchAt, schedule.timezone),
        schedule.today,
      );
    }
    case "INCOMPLETE_TASK_DUE": {
      const task = await db.task.findFirst({
        where: { id: log.entityId, ownerId: user.id, completedAt: null, ...taskContactWhere(user, schedule) },
        include: { contact: CONTACT_NAME },
      });
      if (!task?.dueDate) return null;
      const dueDay = plainDateFromDb(task.dueDate);
      if (plainDateKey(dueDay) !== plainDateKey(scheduled)) return null;
      if (comparePlainDates(dueDay, schedule.today) > 0) return NOT_YET;
      return taskMessage(task.title, task.contact ? personName(task.contact) : null, dueDay, schedule.today);
    }
    case "SCHEDULED_PLAN": {
      const plan = await db.plan.findFirst({
        where: { id: log.entityId, ...planWhere(user, schedule) },
        select: PLAN_SELECT,
      });
      // Re-read under the rules it was created under: still owned, still
      // PLANNED, its contact still visible, still asking for this offset — and
      // still on the day this row was keyed for. Moving the plan cancels this
      // row and the next hourly pass writes one for the new day, exactly as
      // correcting an important date does.
      if (!plan?.plannedFor) return null;
      if (!effectivePlanReminderDays(readReminderPolicy(plan.reminderDaysBefore)).includes(log.offsetDays)) {
        return null;
      }
      const day = plainDateFromDb(plan.plannedFor);
      const occurrence = dueOccurrence(day, "NONE", addPlainDays(scheduled, -log.offsetDays), log.offsetDays);
      if (!occurrence || plainDateKey(occurrence) !== plainDateKey(scheduled)) return null;
      if (diffPlainDays(schedule.today, occurrence) > log.offsetDays) return NOT_YET;
      return scheduledPlanMessage(
        plan.title,
        plan.contact ? personName(plan.contact) : null,
        occurrence,
        schedule.today,
        formatPlanTime(plan.plannedStartMinute),
      );
    }
    case "DAILY_DIGEST": {
      // A digest is that day's summary. Once the day has ended it is either
      // out of date or a copy of the one about to be sent, so it is dropped
      // rather than retried; within the day its counts are read afresh.
      if (!user.preference.digestEnabled || plainDateKey(schedule.today) !== plainDateKey(scheduled)) {
        return null;
      }
      // The hour may have been moved later since the row was written. A fresh
      // candidate would wait for it; so does the retry, keeping its row and
      // its key rather than sending early or being cancelled outright.
      if (!digestIsDue(now, schedule.timezone, user.preference.digestHour)) return NOT_YET;
      return digestMessage(
        await digestItemsForUser(db, user, schedule, await dateSourcesForUser(db, user, schedule)),
        schedule.today,
      );
    }
    default:
      return null;
  }
}

function dedupKeyFor(user: ScheduledUser, candidate: Candidate, channel: Channel): string {
  return reminderDedupKey({
    ownerId: user.id,
    entityType: candidate.entityType,
    entityId: candidate.entityId,
    policy: candidate.policy,
    occurrence: candidate.occurrence,
    offsetDays: candidate.offsetDays,
    channelId: channel.id,
  });
}

const PREFERENCE = {
  select: { timezone: true, privacyLockEnabled: true, digestEnabled: true, digestHour: true },
} as const;

/**
 * The owner as they are right now, not as they were when the pass began.
 * A pass can take minutes across many owners and channels, and a lock
 * switched on in that time has to bind every send that follows it.
 */
function currentOwner(db: Db, ownerId: string) {
  return db.user.findUnique({
    where: { id: ownerId, isActive: true },
    select: { id: true, preference: PREFERENCE },
  });
}

/**
 * The channel as it is right now: still this owner's, still switched on.
 * A pass's opening snapshot can be minutes old by the time a send happens,
 * and a channel switched off, deleted or re-pointed in that time must not
 * be sent to. Ownership is checked too: the ledger's owner and channel are
 * independent foreign keys, so a repaired or imported row can name another
 * account's channel, and this owner's people must never go out through it.
 */
function currentChannel(db: Db, ownerId: string, channelId: string) {
  return db.notificationChannel.findFirst({ where: { id: channelId, ownerId, isEnabled: true } });
}

/**
 * Stop attempting a channel that has swallowed a run of reminders.
 *
 * Written with `updateMany` and a `pausedAt: null` guard rather than `update`,
 * so two overlapping passes cannot each stamp a pause and the second cannot
 * overwrite the first one's reason with a later, less informative failure.
 *
 * `isEnabled` is deliberately left alone. Flipping it would say the operator
 * turned this channel off, which is a different sentence and one they would
 * have to undo by hand without ever being told why.
 */
async function pauseChannel(db: Db, channelId: string, reason: string, now: Date): Promise<boolean> {
  const paused = await db.notificationChannel.updateMany({
    where: { id: channelId, pausedAt: null },
    data: { pausedAt: now, pauseReason: reason },
  });
  return paused.count > 0;
}

/** A delivery got through, so the run of failures the pause counted is over. */
async function clearPause(db: Db, channelId: string) {
  await db.notificationChannel.updateMany({
    where: { id: channelId, pausedAt: { not: null } },
    data: { pausedAt: null, pauseReason: null, lastProbeAt: null },
  });
}

/**
 * Called the moment a reminder is given up on, not on a schedule of its own.
 *
 * Counted since the channel last delivered anything, so one success resets it:
 * three failures spread over a year with working weeks between them is not a
 * broken channel, and pausing on a lifetime total would eventually pause every
 * channel that has ever had a bad night.
 */
async function considerPause(db: Db, channelId: string, reason: string, now: Date): Promise<boolean> {
  const lastOk = await db.reminderLog.findFirst({
    where: { channelId, ok: true, sentAt: { not: null } },
    orderBy: { sentAt: "desc" },
    select: { sentAt: true },
  });
  const abandoned = await db.reminderLog.count({
    where: {
      channelId,
      ok: false,
      nextAttemptAt: null,
      attemptCount: { gte: MAX_ATTEMPTS },
      ...(lastOk?.sentAt ? { lastAttemptAt: { gt: lastOk.sentAt } } : {}),
    },
  });
  return shouldPause(abandoned) && (await pauseChannel(db, channelId, reason, now));
}

/**
 * Take a paused channel's daily probe, if it is owed one.
 *
 * The claim is the write: `lastProbeAt` is stamped before anything is sent, and
 * only for a row that still looks due, so two overlapping passes cannot both
 * decide to probe. Losing the race means not probing this hour, which costs
 * nothing — the channel is paused either way.
 */
async function claimProbe(db: Db, channelId: string, now: Date): Promise<boolean> {
  const { count } = await db.notificationChannel.updateMany({
    where: {
      id: channelId,
      pausedAt: { not: null },
      OR: [
        { lastProbeAt: null },
        { lastProbeAt: { lt: new Date(now.getTime() - PROBE_INTERVAL_MS) } },
      ],
    },
    data: { lastProbeAt: now },
  });
  return count > 0;
}

/**
 * Give one abandoned reminder a further attempt, as the probe.
 *
 * This is what a probe is made of, and the reason it cannot simply be "let one
 * fresh candidate through". The reminders a dead channel swallowed already have
 * ledger rows, and an overdue cadence or task regenerates the *same* candidate
 * every hour — so it is skipped as already ledgered for ever. An account with
 * nothing newly due would therefore never probe at all, and the pause the daily
 * probe exists to lift would be permanent silence by another name.
 *
 * Requeueing an abandoned row instead sends something that was actually owed,
 * through `currentMessage`, so the policy, state and privacy re-check applies
 * exactly as it does to any other retry. `attemptCount` is put back to one
 * below the limit rather than to zero: a probe is worth one attempt, not a
 * fresh set of five.
 */
async function probeWithAbandoned(db: Db, channelId: string, now: Date): Promise<boolean> {
  const row = await db.reminderLog.findFirst({
    where: { channelId, ok: false, nextAttemptAt: null, attemptCount: { gte: MAX_ATTEMPTS } },
    orderBy: { lastAttemptAt: "desc" },
    select: { id: true },
  });
  if (!row) return false;
  const { count } = await db.reminderLog.updateMany({
    where: { id: row.id, ok: false, nextAttemptAt: null },
    data: { nextAttemptAt: now, attemptCount: MAX_ATTEMPTS - 1 },
  });
  return count > 0;
}

/**
 * Every paused channel owed a probe, claimed and armed before the pass runs.
 *
 * Returns the channels whose probe is still unspent — the ones with nothing
 * abandoned left to requeue, because every such row has since been cancelled
 * by a policy or state change. Those fall back to being allowed one fresh
 * candidate in the fan-out, so a channel cannot become permanently unprobeable.
 */
async function armProbes(db: Db, now: Date): Promise<Set<string>> {
  const paused = await db.notificationChannel.findMany({
    where: { isEnabled: true, pausedAt: { not: null } },
    select: { id: true, pausedAt: true, lastProbeAt: true },
  });
  const unspent = new Set<string>();
  for (const channel of paused) {
    if (!dueForProbe(channel, now)) continue;
    if (!(await claimProbe(db, channel.id, now))) continue;
    if (!(await probeWithAbandoned(db, channel.id, now))) unspent.add(channel.id);
  }
  return unspent;
}

/**
 * Delete delivered ledger rows old enough that their occurrence cannot come
 * round again.
 *
 * **The row is what stops a second send**, so this is narrower than it looks.
 * `PRUNABLE_POLICIES` says which policies are safe and why: cadence and task
 * reminders regenerate an identical candidate every hour until you act on
 * them, so deleting one of those rows does not tidy history, it re-sends the
 * reminder. Both bounds have to be past — `sentAt` for when it went out and
 * `scheduledFor` for the occurrence itself, which an offset of up to a year
 * can put ahead of the send.
 *
 * Failed and abandoned rows are kept whatever their age: they are what the
 * channel's health is read from, and there are few of them by construction.
 */
export async function pruneReminderLog(
  now: Date = new Date(),
  dependencies: { db?: Db } = {},
): Promise<number> {
  const db = dependencies.db ?? prisma;
  const cutoff = new Date(now.getTime() - LEDGER_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { count } = await db.reminderLog.deleteMany({
    where: {
      ok: true,
      schedulingPolicy: { in: [...PRUNABLE_POLICIES] },
      sentAt: { lt: cutoff },
      scheduledFor: { lt: cutoff },
    },
  });
  return count;
}

async function cancel(db: Db, id: string, reason: string) {
  await db.reminderLog.update({ where: { id }, data: { nextAttemptAt: null, error: reason } });
}

const CANCELLED = "Delivery cancelled by current state, policy, or privacy.";
const NO_CHANNEL = "Delivery cancelled: the channel is no longer this owner's, or is switched off.";

/**
 * Creates one durable ledger row per candidate and channel before delivery.
 * A concurrent scheduler loses the unique-key race and therefore cannot send
 * the same reminder twice. Returns null when the row already existed.
 *
 * The row is written with its first retry deadline already set. Without it,
 * a process that died between this insert and the update after the send
 * would leave a row that is neither sent nor due for retry, and the unique
 * key would then stop the reminder being created ever again — lost in
 * exactly the restart the ledger exists to survive. Seeded, the same row is
 * picked up by the next retry pass, revalidated, and sent.
 *
 * What is sent is not the candidate as it was read at the top of the pass
 * but the reminder as it stands once the row is held: the owner and the
 * record are read again, under the same rules a retry is judged by. A lock
 * switched on, a task completed or a date corrected between the candidate
 * query and this send cancels the row rather than being sent past.
 */
async function createAndDeliver(
  db: Db,
  send: typeof deliverToChannel,
  user: ScheduledUser,
  candidate: Candidate,
  channel: Channel,
  dedupKey: string,
  now: Date,
  clock: () => Date,
): Promise<boolean | null> {
  let log;
  try {
    log = await db.reminderLog.create({
      data: {
        ownerId: user.id,
        entityType: candidate.entityType,
        entityId: candidate.entityId,
        schedulingPolicy: candidate.policy,
        dedupKey,
        scheduledFor: candidate.scheduledFor,
        offsetDays: candidate.offsetDays,
        channelId: channel.id,
        nextAttemptAt: new Date(clock().getTime() + CLAIM_LEASE_MS),
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") return null;
    throw error;
  }

  const owner = await currentOwner(db, user.id);
  const message = owner?.preference
    ? await currentMessage(db, { id: owner.id, preference: owner.preference }, log, now)
    : null;
  if (message === NOT_YET) return null;
  if (!message) {
    await cancel(db, log.id, CANCELLED);
    return null;
  }
  const live = await currentChannel(db, user.id, channel.id);
  if (!live) {
    await cancel(db, log.id, NO_CHANNEL);
    return null;
  }
  try {
    await send(live, message.subject, message.body, undefined, message.data);
    const at = clock();
    await db.reminderLog.update({
      where: { id: log.id },
      data: { ok: true, sentAt: at, lastAttemptAt: at, attemptCount: 1, nextAttemptAt: null },
    });
    // Anything getting through is the answer a pause was waiting for, probe or
    // not: the run of failures it was counting has ended.
    if (live.pausedAt) await clearPause(db, live.id);
    return true;
  } catch (error) {
    // From the clock, like the lease: a deadline stamped from the pass's
    // opening instant could already have passed, and with it the backoff.
    const reason = error instanceof Error ? error.message : "Delivery failed.";
    const nextAttemptAt = new Date(clock().getTime() + FIRST_RETRY_MS);
    await db.reminderLog.update({
      where: { id: log.id },
      data: {
        attemptCount: 1,
        lastAttemptAt: clock(),
        error: reason,
        nextAttemptAt,
      },
    });
    reportFailure(live, candidate.policy, 1, reason, nextAttemptAt, false);
    return false;
  }
}

/**
 * Runs every policy for every active owner, then revalidates queued failures
 * against the owner's current state before retrying them.
 */
export async function processReminderDeliveries(
  at?: Date,
  dependencies: { db?: Db; send?: typeof deliverToChannel; clock?: () => Date } = {},
): Promise<{ sent: number; failed: number }> {
  const db = dependencies.db ?? prisma;
  const send = dependencies.send ?? deliverToChannel;
  // `now` is the pass's one reading of the calendar, so every owner is judged
  // against the same day. Leases are a different matter: a pass can run for
  // minutes across many owners and channels, and a deadline stamped from its
  // opening instant could already be spent by the time a row is written or
  // claimed, letting another process take the row mid-send. Those come from
  // the clock at the moment of the write. A test that fixes the pass time
  // fixes the clock with it unless it says otherwise.
  const now = at ?? new Date();
  const clock = dependencies.clock ?? (at ? () => at : () => new Date());
  let sent = 0;
  let failed = 0;

  // Before anything else, so a requeued reminder is picked up by this pass's
  // own retry loop rather than waiting an hour for the next one.
  const unspentProbes = await armProbes(db, now);

  const users = await db.user.findMany({
    where: { isActive: true },
    select: { id: true, preference: PREFERENCE, notificationChannels: { where: { isEnabled: true } } },
  });

  for (const user of users) {
    if (!hasPreferences(user) || user.notificationChannels.length === 0) continue;
    const candidates = await candidatesForUser(db, user, now);
    if (candidates.length === 0) continue;

    // A paused channel is skipped rather than dropped: it stays in the list so
    // one delivery a day can still be tried against it. Anything else and a
    // pause would be permanent silence until somebody opened Settings, which
    // is the state this whole feature exists to end.
    const usable = user.notificationChannels.filter(
      (channel) => !channel.pausedAt || unspentProbes.has(channel.id),
    );
    if (usable.length === 0) continue;
    /** Paused channels get exactly one delivery per pass, not a full pass. */
    const probeSpent = new Set<string>();

    // An overdue cadence or task stays a candidate every hour until someone
    // acts on it, so most of what is owed on any pass has already been sent.
    // One read of the keys already in the ledger keeps that from being one
    // failed insert per item per channel per hour, with the unique key kept
    // for the race between two schedulers rather than as the normal path.
    const pairs = candidates.flatMap((candidate) =>
      usable.map((channel) => ({ candidate, channel, dedupKey: dedupKeyFor(user, candidate, channel) })),
    );
    const rows = await db.reminderLog.findMany({
      where: { ownerId: user.id, dedupKey: { in: pairs.map((pair) => pair.dedupKey) } },
      select: { id: true, dedupKey: true, ok: true, nextAttemptAt: true, attemptCount: true },
    });
    const ledgered = new Set(rows.map((row) => row.dedupKey));
    const superseded = await supersededPairs(db, user.id, candidates);

    // An occurrence already delivered through a channel that has since been
    // deleted must not go out again. `ReminderLog.channelId` is SET NULL, so the
    // ledger keeps the record but loses the id — and the dedup key includes that
    // id, so a replacement channel gets a fresh key and the insert below succeeds
    // where it should collide. Deleting and recreating a channel inside one due
    // window is the path that replays an already-sent reminder; the orphaned row
    // is what proves it was sent. Gathered once per account rather than per
    // candidate, because the common case is that there are none.
    //
    // IMPORTANT_DATE only. The same hole exists for the other entity types, but
    // they cannot use this bound: an overdue cadence or task stays a candidate
    // with a scheduledFor in the past, which `gte: today` would exclude.
    const orphaned = await db.reminderLog.findMany({
      where: {
        ownerId: user.id,
        entityType: "IMPORTANT_DATE",
        channelId: null,
        ok: true,
        // Bounded to what could still come due. Without this the scan grows
        // with the account's whole delivery history, for a check that only ever
        // concerns occurrences at or ahead of today.
        scheduledFor: { gte: plainDateToDb(scheduleFor(user, now).today) },
      },
      select: { entityId: true, scheduledFor: true, offsetDays: true },
    });
    const deliveredToARemovedChannel = new Set(
      orphaned.map((row) =>
        orphanKey(row.entityId, plainDateFromDb(row.scheduledFor), row.offsetDays),
      ),
    );

    // A row cancelled while its reminder was ineligible — the task completed,
    // the person made private — keeps its key, so the candidate it matches
    // now would otherwise be skipped for ever once the task is reopened or
    // the person made visible again. Being a candidate again is exactly the
    // eligibility the cancellation was waiting on, so the row is put back on
    // the retry path, which revalidates and claims it like any other.
    const cancelled = rows.filter((row) => !row.ok && row.nextAttemptAt === null && row.attemptCount < MAX_ATTEMPTS);
    if (cancelled.length > 0) {
      await db.reminderLog.updateMany({
        where: { id: { in: cancelled.map((row) => row.id) }, ok: false, nextAttemptAt: null },
        data: { nextAttemptAt: now, error: null },
      });
    }
    for (const { candidate, channel, dedupKey } of pairs) {
      if (ledgered.has(dedupKey)) continue;
      // Delivered already under an identity this candidate took over — for
      // this channel specifically, so a channel added since still gets its own.
      if (candidate.supersedes?.some((id) =>
        superseded.has(supersededKey(id, candidate.scheduledFor, candidate.offsetDays, channel.id)),
      )) continue;
      // Same shape, different cause: delivered through a channel since deleted,
      // so the row that proves it lost the id its key was built from.
      if (
        deliveredToARemovedChannel.has(
          orphanKey(candidate.entityId, plainDateFromDb(candidate.scheduledFor), candidate.offsetDays),
        )
      ) continue;
      // A paused channel reaches here only with a probe already claimed and
      // nothing abandoned to spend it on, and then for one candidate: the
      // probe is a real reminder, so a channel that is still broken costs one
      // delivery a day rather than one per reminder due.
      if (channel.pausedAt) {
        if (probeSpent.has(channel.id)) continue;
        probeSpent.add(channel.id);
      }
      const result = await createAndDeliver(db, send, user, candidate, channel, dedupKey, now, clock);
      if (result === true) sent += 1;
      if (result === false) failed += 1;
    }
  }

  const retries = await db.reminderLog.findMany({
    where: {
      ok: false,
      channelId: { not: null },
      attemptCount: { lt: MAX_ATTEMPTS },
      nextAttemptAt: { lte: now },
    },
  });
  // Not filtered by the channel's state: a retry whose channel is off must be
  // selected so the check after the claim can cancel it, rather than being
  // re-read every hour for nothing. Cancelled, it is treated like any other
  // cancelled row — put back on the retry path only if its reminder is a
  // candidate again on that channel, which is what the channel's return
  // makes true for whatever is still due, and for nothing else.
  for (const log of retries) {
    if (!log.channelId) continue;
    const owner = await currentOwner(db, log.ownerId);
    // An owner with no preference row is left alone, row included; one who
    // is no longer active has nothing owed.
    if (owner && owner.preference === null) continue;
    const message = owner?.preference
      ? await currentMessage(db, { id: owner.id, preference: owner.preference }, log, now)
      : null;
    if (message === NOT_YET) continue;
    if (!message) {
      // Policy, state or privacy changes cancel queued delivery rather than
      // leaking content that is no longer meant to go out.
      await cancel(db, log.id, CANCELLED);
      continue;
    }
    // Two processes can overlap — a rolling restart, or two replicas on one
    // external database — and both will have selected this row. The unique
    // key only guards the first delivery, so the retry is claimed the same
    // way: one conditional update wins, the other sees nothing to claim. The
    // claim is a lease longer than any delivery, so a process that dies
    // mid-send hands the row back, and one that is merely slow is not raced.
    const claimed = await db.reminderLog.updateMany({
      where: { id: log.id, ok: false, nextAttemptAt: log.nextAttemptAt },
      data: { nextAttemptAt: new Date(clock().getTime() + CLAIM_LEASE_MS) },
    });
    if (claimed.count === 0) continue;
    // Read after the claim, not before it: the row is ours now, and the
    // channel must be the owner's and switched on at the moment of sending.
    const live = await currentChannel(db, log.ownerId, log.channelId);
    if (!live) {
      await cancel(db, log.id, NO_CHANNEL);
      continue;
    }
    try {
      await send(live, message.subject, message.body, undefined, message.data);
      const at = clock();
      await db.reminderLog.update({
        where: { id: log.id },
        data: { ok: true, sentAt: at, lastAttemptAt: at, attemptCount: { increment: 1 }, nextAttemptAt: null, error: null },
      });
      if (live.pausedAt) await clearPause(db, live.id);
      sent += 1;
    } catch (error) {
      const attempt = log.attemptCount + 1;
      const reason = error instanceof Error ? error.message : "Delivery failed.";
      const at = clock();
      const abandoning = attempt >= MAX_ATTEMPTS;
      const nextAttemptAt = abandoning ? null : new Date(at.getTime() + FIRST_RETRY_MS * 2 ** (attempt - 1));
      await db.reminderLog.update({
        where: { id: log.id },
        data: {
          attemptCount: attempt,
          lastAttemptAt: at,
          error: reason,
          nextAttemptAt,
        },
      });
      // The only place a reminder is given up on, so the only place the run of
      // them can have just reached the point of not asking this channel again.
      const paused = abandoning && (await considerPause(db, live.id, reason, at));
      reportFailure(live, log.schedulingPolicy, attempt, reason, nextAttemptAt, paused);
      failed += 1;
    }
  }
  return { sent, failed };
}

/** The name the hourly scheduler and the existing tests call it by. */
export const processImportantDateReminders = processReminderDeliveries;
