"use server";

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { Prisma, type TaxonomyKind } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { prisma } from "@/server/db/client";
import { transact } from "@/server/db/transaction";
import { resolveLocation } from "@/server/services/locations";
// A "use server" module may only export async functions, so the candidate
// shape lives beside the provider table.
import type { GeoCandidateView } from "@/server/geo/providers";
import {
  associateNotePrivacyWhere,
  associatePrivacyWhere,
  contactPrivacyWhere,
  debtPrivacyWhere,
  factPrivacyWhere,
  interactionPrivacyWhere,
  lifeEventPrivacyWhere,
  privacyScope,
  viaContactPrivacyWhere,
  viaOptionalContactPrivacyWhere,
  type PrivacyScope,
} from "@/server/privacy/filter";
import { calendarDateInTz, parsePlainDate, plainDateFromDb, plainDateKey, plainDateToDb } from "@/lib/dates";
import { isGiftStatus, type GiftStatusValue } from "@/lib/gifts";
import { formatPartialDate, isValidPartialDateRange } from "@/lib/date-precision";
import { displayName } from "@/lib/utils";
import {
  allergyCategoryOf,
  allergyStatusOf,
  dietaryKindOf,
  validAllergyCombination,
} from "@/lib/dietary";
import { isConcurrentRowChange } from "@/lib/db-errors";
import {
  parseReminderDays,
  samePlanReminderPolicy,
  type ReminderPolicy,
} from "@/lib/reminders";
import { AVAILABILITY_IMPACTS, type AvailabilityImpact } from "@/lib/happenings";
import {
  deleteFollowUpTask,
  happeningDatesOf,
  syncFollowUpTask,
} from "@/server/services/happenings";
import {
  planChecklistSchema,
  readPlanChecklist,
  type PlanChecklistItem,
} from "@/lib/plan-checklist";
import { PLAN_MINUTE_MAX, parsePlanDuration, parsePlanMinute, planInstant } from "@/lib/plan-time";
import { closePlanAsInteraction } from "@/server/services/plans";
import { recomputeContactActivity } from "@/server/services/contact-activity";
import {
  ASSOCIATE_DETAIL_SELECT,
  mergeAssociateInto,
  toAssociateDetails,
} from "@/server/services/associates";
import { ASSOCIATE_DETAIL_LIMITS, type AssociateTextDetail } from "@/lib/associate-details";
import { findTermBySlug } from "@/server/taxonomy/queries";
import {
  type ActionResult,
  bool,
  invalid,
  fail,
  fieldError,
  instant,
  num,
  ok,
  owner,
  partialDate,
  plainDate,
  str,
  strList,
  termFromForm,
  UNKNOWN_TERM,
} from "./helpers";

/**
 * Everything that hangs off a contact: facts, important dates, life events,
 * ideas, the people in their life, plans, tasks, gifts, debts, dietary needs,
 * and relationships.
 *
 * None of these touch interaction history, so none of them recompute contact
 * activity — only interactions move the keep-in-touch clock.
 */

function touch(contactId?: string | null) {
  revalidatePath("/");
  revalidatePath("/timeline");
  if (contactId) revalidatePath(`/people/${contactId}`);
}

/**
 * Whether this contact is both yours and currently reachable.
 *
 * Ownership alone is not the check. Every `update*` and `delete*` here looks
 * its row up through `contactPrivacyWhere`, so a closed lock refuses them — but
 * the create paths asked only "is this mine", which let an id remembered from
 * an unlocked session go on attaching facts, dates, numbers and addresses to a
 * private contact while the lock was shut. A row you cannot read is not a row
 * you may write to, and this is the one place every create passes through.
 */
async function ownsContact(ownerId: string, contactId: string): Promise<boolean> {
  return Boolean(
    await prisma.contact.findFirst({
      where: { id: contactId, ownerId, ...contactPrivacyWhere(await privacyScope()) },
      select: { id: true },
    }),
  );
}

// --- facts -----------------------------------------------------------------

export async function createFact(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const content = str(form, "content");
  if (!contactId || !content) return fail("Write something to remember.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const category = await termFromForm(ownerId, form, "categoryId", "FACT_CATEGORY");
  if (!category.ok) return fail(UNKNOWN_TERM);

  const sourceInteractionId = str(form, "sourceInteractionId") ?? null;
  if (sourceInteractionId) {
    const source = await prisma.interaction.findFirst({
      where: { id: sourceInteractionId, ownerId, ...interactionPrivacyWhere(await privacyScope()) },
      select: { id: true },
    });
    if (!source) return fail("Interaction not found.");
  }

  const created = await prisma.fact.create({
    data: {
      ownerId,
      contactId,
      content,
      categoryId: category.id,
      importance: clamp(num(form, "importance") ?? 1, 0, 2),
      isPrivate: bool(form, "isPrivate"),
      sourceInteractionId,
    },
  });

  touch(contactId);
  return ok({ id: created.id });
}

export async function updateFact(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const content = str(form, "content");
  if (!id || !content) return fail("Write something to remember.");

  // Scoped by the privacy fragment as well as the owner: a private fact is not
  // merely hidden while the lock is closed, it is out of reach, and an id
  // remembered from an unlocked session must not be a way back in.
  const scope = await privacyScope();
  const existing = await prisma.fact.findFirst({
    where: {
      id,
      ownerId,
      ...factPrivacyWhere(scope),
      ...viaContactPrivacyWhere(scope),
    },
    select: { contactId: true, isPrivate: true },
  });
  if (!existing) return fail("Not found.");

  const marker = await privacyMarker(form, existing.isPrivate);
  if (!marker.ok) return fail(marker.error);

  const category = await termFromForm(ownerId, form, "categoryId", "FACT_CATEGORY");
  if (!category.ok) return fail(UNKNOWN_TERM);

  await prisma.fact.update({
    where: { id },
    data: {
      content,
      categoryId: category.id,
      importance: clamp(num(form, "importance") ?? 1, 0, 2),
      isPrivate: marker.isPrivate,
    },
  });

  touch(existing.contactId);
  return ok();
}

export async function deleteFact(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await prisma.fact.findFirst({
    where: { id, ownerId, ...factPrivacyWhere(scope), ...viaContactPrivacyWhere(scope) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");
  await prisma.fact.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

// --- important dates -------------------------------------------------------

export async function createImportantDate(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const label = str(form, "label");
  const when = partialDate(form, "date");
  if (!contactId || !label || !when) return fail("A label and a date are required.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const type = await termFromForm(ownerId, form, "typeId", "DATE_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);
  const reminders = reminderPolicy(form);
  if (!reminders.ok) return fail(reminders.error);

  const created = await prisma.importantDate.create({
    data: {
      ownerId,
      contactId,
      label,
      typeId: type.id,
      date: when.date,
      precision: when.precision,
      recurrence: recurrenceOf(str(form, "recurrence")),
      notes: str(form, "notes") ?? null,
      reminderDaysBefore: reminders.value ?? Prisma.DbNull,
    },
  });

  touch(contactId);
  return ok({ id: created.id });
}

export async function updateImportantDate(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing date.");
  const existing = await prisma.importantDate.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  const when = partialDate(form, "date");
  const label = str(form, "label");
  if (!label || !when) return fail("A label and a date are required.");

  const type = await termFromForm(ownerId, form, "typeId", "DATE_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);
  const reminders = reminderPolicy(form);
  if (!reminders.ok) return fail(reminders.error);

  await prisma.importantDate.update({
    where: { id },
    data: {
      label,
      typeId: type.id,
      date: when.date,
      precision: when.precision,
      recurrence: recurrenceOf(str(form, "recurrence")),
      notes: str(form, "notes") ?? null,
      reminderDaysBefore: reminders.value ?? Prisma.DbNull,
    },
  });

  touch(existing.contactId);
  return ok();
}

export async function deleteImportantDate(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.importantDate.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");
  await prisma.importantDate.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

// --- life events -----------------------------------------------------------

export async function createLifeEvent(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const title = str(form, "title");
  const when = partialDate(form, "date");
  if (!contactId || !title || !when) return fail("A title and a date are required.");
  const requestedContactIds = [...new Set([contactId, ...strList(form, "contactIds")])];
  const ownedContacts = await prisma.contact.findMany({
    // The same check as `ownsContact`, for everyone named at once: with the
    // lock closed a private person cannot be written about either.
    where: {
      ownerId,
      id: { in: requestedContactIds },
      ...contactPrivacyWhere(await privacyScope()),
    },
    select: { id: true },
  });
  if (ownedContacts.length !== requestedContactIds.length) return fail("Contact not found.");

  const end = partialDate(form, "endDate");
  if (
    !isValidPartialDateRange(
      { date: plainDateFromDb(when.date), precision: when.precision },
      end ? { date: plainDateFromDb(end.date), precision: end.precision } : null,
    )
  ) {
    return fieldError("endDate", "End date must not be before the start date.");
  }

  const type = await termFromForm(ownerId, form, "typeId", "LIFE_EVENT_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  // `transact` rather than a bare create, because resolving the place writes
  // the schema's most contended row: from MariaDB 11.6.2 a write to a row that
  // moved since the snapshot rolls the whole transaction back, and carrying on
  // would autocommit the rest a statement at a time.
  const created = await transact(async (tx) => {
    // No `LocationDetails`: a life event carries no city or address, so it has
    // nothing to fill and cannot overwrite what a place already knows.
    const place = await resolveLocation(tx, ownerId, str(form, "location"));
    return tx.lifeEvent.create({
      data: {
        ownerId,
        contactId,
        title,
        typeId: type.id,
        description: str(form, "description") ?? null,
        date: when.date,
        precision: when.precision,
        endDate: end?.date ?? null,
        endPrecision: end?.precision ?? null,
        isMilestone: bool(form, "isMilestone"),
        // Both columns, like every other path: the verbatim label beside the
        // resolved row, so the words entered at the time survive a rename.
        location: str(form, "location") ?? null,
        locationId: place?.id ?? null,
        participants: { create: requestedContactIds.map((participantId) => ({ contactId: participantId })) },
      },
    });
  });

  requestedContactIds.forEach(touch);
  return ok({ id: created.id });
}

export async function updateLifeEvent(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing event.");
  const scope = await privacyScope();
  const existing = await prisma.lifeEvent.findFirst({
    where: {
      id,
      ownerId,
      ...lifeEventPrivacyWhere(scope),
    },
    select: { contactId: true, participants: { select: { contactId: true } } },
  });
  if (!existing) return fail("Not found.");

  const title = str(form, "title");
  const when = partialDate(form, "date");
  if (!title || !when) return fail("A title and a date are required.");
  const end = partialDate(form, "endDate");
  if (
    !isValidPartialDateRange(
      { date: plainDateFromDb(when.date), precision: when.precision },
      end ? { date: plainDateFromDb(end.date), precision: end.precision } : null,
    )
  ) {
    return fieldError("endDate", "End date must not be before the start date.");
  }

  const type = await termFromForm(ownerId, form, "typeId", "LIFE_EVENT_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  // The timeline edits the same event without asking who shares it. Read as an
  // empty answer, that took everybody else off it each time a title was
  // corrected there, so only a form that shows the picker may change who is on it.
  const asksWho = form.has("participantsPresent") || form.has("contactIds");
  const requestedContactIds = [
    ...new Set([
      existing.contactId,
      ...(asksWho
        ? strList(form, "contactIds")
        : existing.participants.map((participant) => participant.contactId)),
    ]),
  ];
  const ownedContacts = await prisma.contact.findMany({
    where: { ownerId, id: { in: requestedContactIds }, ...contactPrivacyWhere(scope) },
    select: { id: true },
  });
  if (ownedContacts.length !== requestedContactIds.length) return fail("Contact not found.");

  // `transact`, not a bare `prisma.$transaction`: this now resolves a place,
  // and a `Location` write that hits a moved row rolls the whole transaction
  // back from MariaDB 11.6.2 onward. Starting again is the only answer.
  await transact(async (tx) => {
    const place = await resolveLocation(tx, ownerId, str(form, "location"));
    await tx.lifeEvent.update({ where: { id }, data: {
      title,
      typeId: type.id,
      description: str(form, "description") ?? null,
      date: when.date,
      precision: when.precision,
      endDate: end?.date ?? null,
      endPrecision: end?.precision ?? null,
      isMilestone: bool(form, "isMilestone"),
      location: str(form, "location") ?? null,
      locationId: place?.id ?? null,
    } });
    await tx.lifeEventParticipant.deleteMany({ where: { lifeEventId: id } });
    await tx.lifeEventParticipant.createMany({
      data: requestedContactIds.map((participantId) => ({
        ownerId,
        lifeEventId: id,
        contactId: participantId,
      })),
    });
  });

  [...new Set([...existing.participants.map((p) => p.contactId), ...requestedContactIds])].forEach(touch);
  return ok();
}

export async function deleteLifeEvent(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await prisma.lifeEvent.findFirst({
    where: {
      id,
      ownerId,
      ...lifeEventPrivacyWhere(scope),
    },
    select: { contactId: true, participants: { select: { contactId: true } } },
  });
  if (!existing) return fail("Not found.");
  await prisma.lifeEvent.delete({ where: { id } });
  [existing.contactId, ...existing.participants.map((p) => p.contactId)].forEach(touch);
  return ok();
}

// --- happenings ------------------------------------------------------------

/**
 * Informal calendar information: what someone else has on.
 *
 * The follow-up task is written in the same transaction as the happening, so an
 * edit can never leave a task asking about dates the happening no longer has.
 * `/tasks` is revalidated whenever one was touched.
 */

const AVAILABILITY_ERROR = "That isn't one of the availability options.";

function availabilityFromForm(form: FormData): AvailabilityImpact | null {
  const raw = str(form, "availability") ?? "NONE";
  return (AVAILABILITY_IMPACTS as readonly string[]).includes(raw)
    ? (raw as AvailabilityImpact)
    : null;
}

export async function createHappening(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const title = str(form, "title");
  const when = partialDate(form, "date");
  if (!contactId || !title || !when) return fail("A title and a date are required.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const end = partialDate(form, "endDate");
  if (
    !isValidPartialDateRange(
      { date: plainDateFromDb(when.date), precision: when.precision },
      end ? { date: plainDateFromDb(end.date), precision: end.precision } : null,
    )
  ) {
    return fieldError("endDate", "End date must not be before the start date.");
  }

  const availability = availabilityFromForm(form);
  if (!availability) return fail(AVAILABILITY_ERROR);

  const type = await termFromForm(ownerId, form, "typeId", "HAPPENING_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  const wantsFollowUp = bool(form, "followUp");

  const created = await prisma.$transaction(async (tx) => {
    const happening = await tx.happening.create({
      data: {
        ownerId,
        contactId,
        typeId: type.id,
        title,
        notes: str(form, "notes") ?? null,
        source: str(form, "source") ?? null,
        date: when.date,
        precision: when.precision,
        endDate: end?.date ?? null,
        endPrecision: end?.precision ?? null,
        availability,
        isTentative: bool(form, "isTentative"),
      },
    });

    const followUpTaskId = await syncFollowUpTask(
      tx,
      { ...happeningDatesOf(happening), id: happening.id, ownerId, contactId, title, followUpTaskId: null },
      wantsFollowUp,
    );
    if (followUpTaskId) {
      await tx.happening.update({ where: { id: happening.id }, data: { followUpTaskId } });
    }
    return happening;
  });

  touch(contactId);
  if (wantsFollowUp) revalidatePath("/tasks");
  return ok({ id: created.id });
}

export async function updateHappening(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing happening.");

  const scope = await privacyScope();
  const existing = await prisma.happening.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(scope) },
    select: {
      contactId: true,
      followUpTaskId: true,
      date: true,
      precision: true,
      endDate: true,
      endPrecision: true,
    },
  });
  if (!existing) return fail("Not found.");

  const title = str(form, "title");
  const when = partialDate(form, "date");
  if (!title || !when) return fail("A title and a date are required.");

  const end = partialDate(form, "endDate");
  if (
    !isValidPartialDateRange(
      { date: plainDateFromDb(when.date), precision: when.precision },
      end ? { date: plainDateFromDb(end.date), precision: end.precision } : null,
    )
  ) {
    return fieldError("endDate", "End date must not be before the start date.");
  }

  const availability = availabilityFromForm(form);
  if (!availability) return fail(AVAILABILITY_ERROR);

  const type = await termFromForm(ownerId, form, "typeId", "HAPPENING_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  const wantsFollowUp = bool(form, "followUp");

  // Re-dating makes it something to ask about again. Without this, moving a
  // trip you had already dismissed to a later date left it dismissed for good:
  // the follow-up prompt would never come back, because the digest only offers
  // happenings that have not been acknowledged.
  const reDated =
    existing.date.getTime() !== when.date.getTime() ||
    existing.precision !== when.precision ||
    (existing.endDate?.getTime() ?? null) !== (end?.date.getTime() ?? null) ||
    existing.endPrecision !== (end?.precision ?? null);

  await prisma.$transaction(async (tx) => {
    const updated = await tx.happening.update({
      where: { id },
      data: {
        typeId: type.id,
        title,
        notes: str(form, "notes") ?? null,
        source: str(form, "source") ?? null,
        date: when.date,
        precision: when.precision,
        endDate: end?.date ?? null,
        endPrecision: end?.precision ?? null,
        availability,
        isTentative: bool(form, "isTentative"),
        ...(reDated ? { acknowledgedAt: null } : {}),
      },
    });

    const followUpTaskId = await syncFollowUpTask(
      tx,
      {
        ...happeningDatesOf(updated),
        id,
        ownerId,
        contactId: existing.contactId,
        title,
        followUpTaskId: existing.followUpTaskId,
      },
      wantsFollowUp,
    );
    if (followUpTaskId !== existing.followUpTaskId) {
      await tx.happening.update({ where: { id }, data: { followUpTaskId } });
    }
  });

  touch(existing.contactId);
  if (wantsFollowUp || existing.followUpTaskId) revalidatePath("/tasks");
  return ok();
}

/**
 * Dismiss a finished happening from the "just wrapped up" list.
 *
 * A timestamp rather than a delete: you asked how the trip went, which is worth
 * keeping. Nothing else about the row changes.
 */
export async function acknowledgeHappening(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await prisma.happening.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(scope) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.happening.update({ where: { id }, data: { acknowledgedAt: new Date() } });
  touch(existing.contactId);
  return ok();
}

export async function deleteHappening(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await prisma.happening.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(scope) },
    select: { contactId: true, followUpTaskId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.$transaction(async (tx) => {
    await tx.happening.delete({ where: { id } });
    await deleteFollowUpTask(tx, ownerId, existing.followUpTaskId);
  });

  touch(existing.contactId);
  if (existing.followUpTaskId) revalidatePath("/tasks");
  return ok();
}

// --- ideas -----------------------------------------------------------------

export async function createIdea(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const content = str(form, "content");
  if (!content) return fail("What did you want to bring up?");
  const contactId = str(form, "contactId") ?? null;
  if (contactId && !(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const created = await prisma.idea.create({ data: { ownerId, contactId, content } });
  touch(contactId);
  revalidatePath("/ideas");
  return ok({ id: created.id });
}

export async function updateIdea(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const content = str(form, "content");
  if (!id || !content) return fail("What did you want to bring up?");

  const existing = await prisma.idea.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.idea.update({ where: { id }, data: { content } });

  touch(existing.contactId);
  revalidatePath("/ideas");
  return ok();
}

export async function setIdeaStatus(
  id: string,
  status: "OPEN" | "USED" | "ARCHIVED",
): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.idea.findFirst({ where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) }, select: { contactId: true } });
  if (!existing) return fail("Not found.");

  await prisma.idea.update({
    where: { id },
    data: { status, usedAt: status === "USED" ? new Date() : null },
  });

  touch(existing.contactId);
  revalidatePath("/ideas");
  return ok();
}

export async function deleteIdea(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.idea.findFirst({ where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) }, select: { contactId: true } });
  if (!existing) return fail("Not found.");
  await prisma.idea.delete({ where: { id } });
  touch(existing.contactId);
  revalidatePath("/ideas");
  return ok();
}

// --- people in their life ---------------------------------------------------

/**
 * An associate shows on every linked contact's page, on its own page and on
 * the roll-up, and a promotion adds someone to the people list, so the shared
 * `touch` is not enough on its own.
 */
function touchAssociate(associateId: string | null, contactIds: Array<string | null | undefined>) {
  for (const contactId of new Set(contactIds)) touch(contactId);
  revalidatePath("/people");
  revalidatePath("/people/friends");
  if (associateId) revalidatePath(`/people/friends/${associateId}`);
}

/** Every contact linked to an associate, visible or not — for revalidation only. */
async function linkedContactIds(ownerId: string, associateId: string): Promise<string[]> {
  const links = await prisma.associateLink.findMany({
    where: { ownerId, associateId },
    select: { contactId: true },
  });
  return links.map((link) => link.contactId);
}

const associateSchema = z.object({
  name: z.string().trim().min(1, "Give them a name.").max(191),
});

// Bounded to the column width so an over-long value comes back as a field
// error rather than a database rejection thrown out of the action.
const howTheyKnowSchema = z.string().trim().max(191).optional();

const associateNoteSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Write what you know.")
    // Well inside `TEXT`'s 64 KiB even in four-byte characters, so the
    // database never gets to reject it after validation said yes.
    .max(10_000, "Keep it under 10,000 characters."),
  kind: z.enum(["DETAIL", "UPDATE"]),
});

const promoteSchema = z.object({
  firstName: z.string().trim().min(1, "A first name is required.").max(120),
  lastName: z.string().trim().max(120).optional(),
});

/** What to call each detail when refusing one. */
const DETAIL_NAMES: Record<AssociateTextDetail, string> = {
  nickname: "nickname",
  pronouns: "pronouns",
  occupation: "job",
  employer: "company",
  city: "city",
  region: "state",
  country: "country",
  phone: "phone number",
  email: "email address",
};

const PROMOTED_READ_ONLY = "They're tracked as a person now — edit their profile.";

/** Thrown inside a transaction when the associate was promoted or deleted underneath it. */
class AssociateGone extends Error {}

/**
 * Lock an associate that is still a note rather than a person, or throw.
 *
 * Every write that adds to an associate goes through this, and promotion takes
 * the same row lock: without it a note saved in one tab while another tab
 * promotes would land on the entry after its notes had been copied across,
 * and never reach the person it became.
 */
async function lockUnpromoted(tx: Prisma.TransactionClient, ownerId: string, id: string) {
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM Associate
     WHERE id = ${id} AND ownerId = ${ownerId} AND promotedContactId IS NULL
       FOR UPDATE`;
  if (!row) throw new AssociateGone();
}

/**
 * Whether the lock is hiding anything an associate carries.
 *
 * Deleting an associate deletes its notes, including ones heard from a
 * private friend, and with the lock closed those cannot be seen — so neither
 * can the loss. A row you cannot read is not a row you may destroy.
 */
async function associateHasHidden(
  ownerId: string,
  associateId: string,
  scope: PrivacyScope,
): Promise<boolean> {
  if (scope.unlocked) return false;
  const [links, notes] = await Promise.all([
    prisma.associateLink.count({
      where: { ownerId, associateId, contact: { isPrivate: true } },
    }),
    prisma.associateNote.count({
      where: { ownerId, associateId, heardFrom: { isPrivate: true } },
    }),
  ]);
  return links + notes > 0;
}

/**
 * The one associate this request may act on: yours, and visible under the
 * lock. Read with the fields every caller needs.
 */
async function reachableAssociate(ownerId: string, id: string, scope: PrivacyScope) {
  return prisma.associate.findFirst({
    where: { id, ownerId, ...associatePrivacyWhere(scope) },
    select: { id: true, name: true, isPrivate: true, promotedContactId: true },
  });
}

/**
 * Add someone to a contact's life — a new associate, or one already noted
 * through someone else.
 *
 * With `associateId` the existing entry is linked rather than a second one
 * written, which is what keeps one colleague shared by two friends one person.
 * An optional first note goes on as a detail heard from this contact: it is
 * being written on their page, so they are where it came from.
 */
export async function createAssociate(
  form: FormData,
): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Contact not found.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const howTheyKnow = howTheyKnowSchema.safeParse(str(form, "howTheyKnow"));
  if (!howTheyKnow.success) return fieldError("howTheyKnow", "Keep it under 191 characters.");

  const noteText = str(form, "notes");
  const note = noteText
    ? associateNoteSchema.safeParse({ content: noteText, kind: "DETAIL" })
    : null;
  if (note && !note.success) return fieldError("notes", note.error.issues[0]?.message ?? "Invalid.");

  const scope = await privacyScope();
  const existingId = str(form, "associateId");

  if (existingId) {
    const existing = await reachableAssociate(ownerId, existingId, scope);
    if (!existing) return fail("Not found.");
    if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);

    try {
      await prisma.$transaction(async (tx) => {
        await lockUnpromoted(tx, ownerId, existingId);
        await tx.associateLink.upsert({
          where: { associateId_contactId: { associateId: existingId, contactId } },
          create: { ownerId, associateId: existingId, contactId, howTheyKnow: howTheyKnow.data ?? null },
          // Already linked: a stale form, most likely. Keep the wording that
          // is there unless this one says something.
          update: howTheyKnow.data ? { howTheyKnow: howTheyKnow.data } : {},
        });
        if (note?.success) {
          await tx.associateNote.create({
            data: {
              ownerId,
              associateId: existingId,
              kind: "DETAIL",
              content: note.data.content,
              heardFromContactId: contactId,
            },
          });
        }
      });
    } catch (error) {
      if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
      throw error;
    }

    touchAssociate(existingId, [contactId, ...(await linkedContactIds(ownerId, existingId))]);
    return ok({ id: existingId });
  }

  const parsed = associateSchema.safeParse({ name: str(form, "name") ?? "" });
  if (!parsed.success) return invalid(parsed.error);

  // The same refusal `privacyMarker` makes on the way in rather than only on
  // an edit: writing a hidden row while the lock is closed puts it somewhere
  // the writer cannot reach to undo it, and an edit that tried the identical
  // transition would have been rejected a moment later.
  const isPrivate = bool(form, "isPrivate");
  if (isPrivate && scope.enabled && !scope.unlocked) {
    return fail("Unlock privacy before adding a hidden entry.");
  }

  const created = await prisma.associate.create({
    data: {
      ownerId,
      name: parsed.data.name,
      isPrivate,
      links: { create: { contactId, howTheyKnow: howTheyKnow.data ?? null } },
      ...(note?.success
        ? {
            notes: {
              create: {
                kind: "DETAIL",
                content: note.data.content,
                heardFromContactId: contactId,
              },
            },
          }
        : {}),
    },
  });

  touchAssociate(created.id, [contactId]);
  return ok({ id: created.id });
}

/**
 * Correct an associate's name or privacy, and — when the edit comes from a
 * contact's page, carrying `contactId` — how that contact knows them.
 */
export async function updateAssociate(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Not found.");

  // Scoped by the fragment as well as the owner: an id remembered from an
  // unlocked session must not be a way back into a hidden entry.
  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, id, scope);
  if (!existing) return fail("Not found.");

  // Once promoted the entry is a record of what was written at the time, not a
  // live note; the profile it produced is where this person is edited now.
  if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);

  const parsed = associateSchema.safeParse({ name: str(form, "name") ?? "" });
  if (!parsed.success) return invalid(parsed.error);

  const contactId = str(form, "contactId");
  const howTheyKnow = howTheyKnowSchema.safeParse(str(form, "howTheyKnow"));
  if (!howTheyKnow.success) return fieldError("howTheyKnow", "Keep it under 191 characters.");
  if (contactId) {
    const link = await prisma.associateLink.findFirst({
      where: { ownerId, associateId: id, contactId, ...viaContactPrivacyWhere(scope) },
      select: { contactId: true },
    });
    if (!link) return fail("Not found.");
  }

  const marker = await privacyMarker(form, existing.isPrivate);
  if (!marker.ok) return fail(marker.error);

  try {
    await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, id);
      await tx.associate.update({
        where: { id },
        data: { name: parsed.data.name, isPrivate: marker.isPrivate },
      });
      if (contactId) {
        await tx.associateLink.update({
          where: { associateId_contactId: { associateId: id, contactId } },
          data: { howTheyKnow: howTheyKnow.data ?? null },
        });
      }
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(id, await linkedContactIds(ownerId, id));
  return ok();
}

/**
 * Replace the details held about an associate: job, birthday, number and so on.
 *
 * Its own action rather than more fields on `updateAssociate`, for the reason
 * `updateAssociateLink` is: the forms that correct a name do not carry these,
 * and an action that reads the whole form would clear every one of them.
 */
export async function updateAssociateDetails(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Not found.");

  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, id, scope);
  if (!existing) return fail("Not found.");
  if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);

  const text = {} as Record<AssociateTextDetail, string | null>;
  for (const key of Object.keys(ASSOCIATE_DETAIL_LIMITS) as AssociateTextDetail[]) {
    const value = str(form, key) ?? null;
    const limit = ASSOCIATE_DETAIL_LIMITS[key];
    if (value && value.length > limit) {
      return fieldError(key, `Keep the ${DETAIL_NAMES[key]} under ${limit} characters.`);
    }
    text[key] = value;
  }

  // The date picker has no way back to empty, so forgetting a birthday is
  // asked for by name.
  const forget = bool(form, "clearBirthDate");
  const birth = forget ? undefined : partialDate(form, "birthDate");
  if (!forget && !birth && str(form, "birthDate")) {
    return fieldError("birthDate", "That birthday is not a real date.");
  }

  try {
    await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, id);
      await tx.associate.update({
        where: { id },
        data: {
          ...text,
          birthDate: birth?.date ?? null,
          birthDatePrecision: birth?.precision ?? "DAY",
        },
      });
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(id, await linkedContactIds(ownerId, id));
  return ok();
}

/** Put an associate already on file into another contact's life, from the associate's page. */
export async function linkAssociate(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const associateId = str(form, "associateId");
  const contactId = str(form, "contactId");
  if (!associateId) return fail("Not found.");
  if (!contactId) return fieldError("contactId", "Pick whose life they are in.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const howTheyKnow = howTheyKnowSchema.safeParse(str(form, "howTheyKnow"));
  if (!howTheyKnow.success) return fieldError("howTheyKnow", "Keep it under 191 characters.");

  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, associateId, scope);
  if (!existing) return fail("Not found.");
  if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);

  try {
    await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, associateId);
      await tx.associateLink.upsert({
        where: { associateId_contactId: { associateId, contactId } },
        create: { ownerId, associateId, contactId, howTheyKnow: howTheyKnow.data ?? null },
        update: howTheyKnow.data ? { howTheyKnow: howTheyKnow.data } : {},
      });
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(associateId, [contactId, ...(await linkedContactIds(ownerId, associateId))]);
  return ok();
}

/**
 * Correct how one contact knows an associate, from the associate's page.
 *
 * Its own action rather than `updateAssociate` with a contact id: that one
 * reads the name and privacy marker from the form as well, and a form about
 * one link that did not carry them would clear the name or flip the marker.
 */
export async function updateAssociateLink(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const associateId = str(form, "associateId");
  const contactId = str(form, "contactId");
  if (!associateId || !contactId) return fail("Not found.");

  const howTheyKnow = howTheyKnowSchema.safeParse(str(form, "howTheyKnow"));
  if (!howTheyKnow.success) return fieldError("howTheyKnow", "Keep it under 191 characters.");

  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, associateId, scope);
  if (!existing) return fail("Not found.");
  if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);
  const link = await prisma.associateLink.findFirst({
    where: { ownerId, associateId, contactId, ...viaContactPrivacyWhere(scope) },
    select: { contactId: true },
  });
  if (!link) return fail("Not found.");

  try {
    await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, associateId);
      await tx.associateLink.update({
        where: { associateId_contactId: { associateId, contactId } },
        data: { howTheyKnow: howTheyKnow.data ?? null },
      });
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(associateId, [contactId]);
  return ok();
}

/**
 * Take an associate out of one contact's life.
 *
 * The notes stay — who told you something is still true after they stop being
 * the reason you know the person. When this was the associate's last link,
 * the associate goes too: it would otherwise be a note about a friend of
 * nobody, shown nowhere and reachable from nothing. Allowed once promoted, as
 * removing the note always was.
 */
export async function unlinkAssociate(
  associateId: string,
  contactId: string,
): Promise<ActionResult<{ deleted: boolean }>> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, associateId, scope);
  if (!existing) return fail("Not found.");
  const link = await prisma.associateLink.findFirst({
    where: { ownerId, associateId, contactId, ...viaContactPrivacyWhere(scope) },
    select: { contactId: true },
  });
  if (!link) return fail("Not found.");

  const others = await linkedContactIds(ownerId, associateId);
  const last = others.every((id) => id === contactId);
  if (last && (await associateHasHidden(ownerId, associateId, scope))) {
    return fail("Unlock privacy first — some of what you know about them is hidden.");
  }

  const deleted = await prisma.$transaction(async (tx) => {
    await tx.associateLink.deleteMany({ where: { ownerId, associateId, contactId } });
    // Re-checked inside the transaction rather than trusted from the read
    // above: another tab may have linked them somewhere in between.
    const remaining = await tx.associateLink.count({ where: { ownerId, associateId } });
    if (remaining > 0) return false;
    await tx.associate.deleteMany({ where: { ownerId, id: associateId } });
    return true;
  });

  touchAssociate(associateId, others);
  return ok({ deleted });
}

/**
 * Delete an associate outright, every link and note with it.
 *
 * Allowed once promoted — throwing away a note that the profile now
 * supersedes is not an edit of it, and it touches nothing about the person it
 * created. Refused with the lock closed when the lock is hiding part of what
 * would be destroyed.
 */
export async function deleteAssociate(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, id, scope);
  if (!existing) return fail("Not found.");
  if (await associateHasHidden(ownerId, id, scope)) {
    return fail("Unlock privacy first — some of what you know about them is hidden.");
  }

  const contactIds = await linkedContactIds(ownerId, id);
  await prisma.associate.deleteMany({ where: { ownerId, id } });
  touchAssociate(id, contactIds);
  return ok();
}

/**
 * Read the note fields shared by adding and correcting one.
 *
 * `heardFromContactId` empty means "from them directly". Otherwise it has to
 * be a visible contact linked to this associate — someone in whose life they
 * are — except that an edit may keep the source it already has, so unlinking
 * a friend later does not make every note they told you uneditable.
 */
async function associateNoteFields(
  ownerId: string,
  timezone: string,
  form: FormData,
  associateId: string,
  scope: PrivacyScope,
  currentSource: string | null,
): Promise<
  | {
      ok: true;
      data: {
        kind: "DETAIL" | "UPDATE";
        content: string;
        date: Date | null;
        precision: "DAY" | "MONTH" | "YEAR" | "MONTH_DAY";
        heardFromContactId: string | null;
      };
    }
  | { ok: false; result: ActionResult<never> }
> {
  const parsed = associateNoteSchema.safeParse({
    content: str(form, "content") ?? "",
    kind: str(form, "kind") ?? "DETAIL",
  });
  if (!parsed.success) return { ok: false, result: invalid(parsed.error) };

  let date: Date | null = null;
  let precision: "DAY" | "MONTH" | "YEAR" | "MONTH_DAY" = "DAY";
  if (parsed.data.kind === "UPDATE") {
    // An update is news as of a date. Left blank it is today — in the owner's
    // timezone, not the server's, or an evening entry lands on tomorrow.
    const when = partialDate(form, "date");
    if (when) {
      if (when.precision === "MONTH_DAY") {
        return {
          ok: false,
          result: fieldError("date", "Give the year, even roughly — an update is news as of then."),
        };
      }
      date = when.date;
      precision = when.precision;
    } else {
      date = plainDateToDb(calendarDateInTz(new Date(), timezone));
    }
  }

  const source = str(form, "heardFromContactId") ?? null;
  if (source && source !== currentSource) {
    const link = await prisma.associateLink.findFirst({
      where: { ownerId, associateId, contactId: source, ...viaContactPrivacyWhere(scope) },
      select: { contactId: true },
    });
    if (!link) {
      return {
        ok: false,
        result: fieldError("heardFromContactId", "Pick someone whose life they are in."),
      };
    }
  }

  return {
    ok: true,
    data: {
      kind: parsed.data.kind,
      content: parsed.data.content,
      date,
      precision,
      heardFromContactId: source,
    },
  };
}

export async function createAssociateNote(
  form: FormData,
): Promise<ActionResult<{ id: string }>> {
  const { ownerId, timezone } = await owner();
  const associateId = str(form, "associateId");
  if (!associateId) return fail("Not found.");

  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, associateId, scope);
  if (!existing) return fail("Not found.");
  if (existing.promotedContactId) return fail(PROMOTED_READ_ONLY);

  const fields = await associateNoteFields(ownerId, timezone, form, associateId, scope, null);
  if (!fields.ok) return fields.result;

  let id: string;
  try {
    id = await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, associateId);
      const created = await tx.associateNote.create({
        data: { ownerId, associateId, ...fields.data },
      });
      return created.id;
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(associateId, await linkedContactIds(ownerId, associateId));
  return ok({ id });
}

/** The note this request may act on: yours, on a visible associate, and visible itself. */
async function reachableNote(ownerId: string, id: string, scope: PrivacyScope) {
  return prisma.associateNote.findFirst({
    where: {
      id,
      ownerId,
      ...associateNotePrivacyWhere(scope),
      associate: associatePrivacyWhere(scope),
    },
    select: {
      associateId: true,
      heardFromContactId: true,
      associate: { select: { promotedContactId: true } },
    },
  });
}

export async function updateAssociateNote(form: FormData): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Not found.");

  const scope = await privacyScope();
  const existing = await reachableNote(ownerId, id, scope);
  if (!existing) return fail("Not found.");
  if (existing.associate.promotedContactId) return fail(PROMOTED_READ_ONLY);

  const fields = await associateNoteFields(
    ownerId,
    timezone,
    form,
    existing.associateId,
    scope,
    existing.heardFromContactId,
  );
  if (!fields.ok) return fields.result;

  try {
    await prisma.$transaction(async (tx) => {
      await lockUnpromoted(tx, ownerId, existing.associateId);
      await tx.associateNote.update({ where: { id }, data: fields.data });
    });
  } catch (error) {
    if (error instanceof AssociateGone) return fail(PROMOTED_READ_ONLY);
    throw error;
  }

  touchAssociate(existing.associateId, await linkedContactIds(ownerId, existing.associateId));
  return ok();
}

/** Allowed once promoted, like deleting the entry itself. */
export async function deleteAssociateNote(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await reachableNote(ownerId, id, scope);
  if (!existing) return fail("Not found.");

  await prisma.associateNote.deleteMany({ where: { id, ownerId } });
  touchAssociate(existing.associateId, await linkedContactIds(ownerId, existing.associateId));
  return ok();
}

/**
 * "These are the same person": fold `mergeId` into `keepId`.
 *
 * The work is `mergeAssociateInto`; this is the gate. Both have to be visible
 * — merging into something you cannot see would let a closed lock move a
 * hidden entry's notes onto a visible one without ever showing you either.
 */
export async function mergeAssociates(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const keepId = str(form, "keepId");
  const mergeId = str(form, "mergeId");
  if (!keepId) return fail("Not found.");
  if (!mergeId) return fieldError("mergeId", "Pick who they are the same person as.");
  if (keepId === mergeId) return fieldError("mergeId", "That is this entry.");

  const scope = await privacyScope();
  const [keep, merge] = await Promise.all([
    reachableAssociate(ownerId, keepId, scope),
    reachableAssociate(ownerId, mergeId, scope),
  ]);
  if (!keep || !merge) return fail("Not found.");

  // Read before the merge, because afterwards the dropped entry's links are
  // the kept one's and its own page no longer exists.
  const contactIds = [
    ...(await linkedContactIds(ownerId, keepId)),
    ...(await linkedContactIds(ownerId, mergeId)),
  ];

  let outcome: Awaited<ReturnType<typeof mergeAssociateInto>>;
  try {
    outcome = await prisma.$transaction((tx) => mergeAssociateInto(tx, ownerId, keepId, mergeId));
  } catch (error) {
    // Two tabs merging the same pair: the loser's rows moved or vanished
    // under it. MariaDB 11 reports that as a refused write rather than an
    // empty match; either way the committed state is the answer.
    if (isConcurrentRowChange(error)) return fail("They were just changed. Reload and try again.");
    throw error;
  }
  if (!outcome.ok) {
    if (outcome.refusal === "both-promoted") {
      return fail("Both are tracked as different people — merge those contacts instead.");
    }
    return fail("Not found.");
  }

  touchAssociate(keepId, contactIds);
  revalidatePath(`/people/friends/${mergeId}`);
  return ok();
}

/**
 * The fact a promoted note becomes: its words, with the date an update
 * carried and who it came from, so the profile keeps what made it safe or
 * unsafe to raise.
 */
function noteAsFact(note: {
  kind: "DETAIL" | "UPDATE";
  content: string;
  date: Date | null;
  precision: "DAY" | "MONTH" | "YEAR" | "MONTH_DAY";
  heardFrom: { firstName: string; lastName: string | null } | null;
}): string {
  const when =
    note.kind === "UPDATE" && note.date
      ? `${formatPartialDate(plainDateFromDb(note.date), note.precision, { short: true })}: `
      : "";
  const source = note.heardFrom ? ` (heard from ${displayName(note.heardFrom)})` : "";
  return `${when}${note.content}${source}`;
}

/**
 * Turn an entry into someone you actually track.
 *
 * The entry is kept rather than consumed: it records what was written before
 * this person had a profile, and deleting it would be a status change that
 * destroys something. It stops being editable in place instead.
 *
 * The details go onto the new profile's own fields, with the phone and email
 * as contact methods. Every note is copied on as a fact, each one still saying
 * who it was heard from. A note heard from a private friend becomes a private
 * fact, so the copy is hidden exactly where the original was. The
 * relationship is written to `contactId` — the friend whose page this was
 * done from, or picked on the associate's own page; with only one visible
 * link, that one.
 *
 * Idempotent by construction. The claim is a compare-and-set on
 * `promotedContactId: null` inside the transaction, so a double submit — two
 * tabs, or a retried request, neither of which a disabled button catches —
 * blocks on the first writer's row lock, then matches nothing and rolls its own
 * half-built person away. One person, one reciprocal pair, either way.
 */
export async function promoteAssociate(
  form: FormData,
): Promise<ActionResult<{ contactId: string }>> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const typeId = str(form, "typeId");
  if (!id) return fail("Not found.");
  if (!typeId) return fail("Pick how they know each other.");

  // Read before the transaction opens rather than inside it.
  const scope = await privacyScope();
  const existing = await reachableAssociate(ownerId, id, scope);
  if (!existing) return fail("Not found.");

  // Already done — answer with the person that exists rather than an error.
  // A stale tab should land on them, not on a red toast.
  if (existing.promotedContactId) return ok({ contactId: existing.promotedContactId });

  const visibleLinks = await prisma.associateLink.findMany({
    where: { ownerId, associateId: id, ...viaContactPrivacyWhere(scope) },
    select: { contactId: true },
  });
  const requested = str(form, "contactId");
  const anchorId =
    requested ?? (visibleLinks.length === 1 ? visibleLinks[0]!.contactId : undefined);
  if (!anchorId) return fieldError("contactId", "Pick whose life they are in.");
  if (!visibleLinks.some((link) => link.contactId === anchorId)) return fail("Not found.");

  const parsed = promoteSchema.safeParse({
    firstName: str(form, "firstName") ?? "",
    lastName: str(form, "lastName"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const type = await prisma.taxonomyTerm.findFirst({
    where: { id: typeId, ownerId, kind: "RELATIONSHIP_TYPE" },
    select: { id: true, inverseTermId: true },
  });
  if (!type) return fail(UNKNOWN_TERM);

  // The taxonomy is the account's own, so either term may have been deleted. A
  // number with no type is still worth carrying across; losing it is not.
  const methodTerms = await prisma.taxonomyTerm.findMany({
    where: { ownerId, kind: "CONTACT_METHOD_TYPE", slug: { in: ["mobile", "email"] } },
    select: { id: true, slug: true },
  });
  const methodType = (slug: string) =>
    methodTerms.find((term) => term.slug === slug)?.id ?? null;

  let personId: string;
  try {
    personId = await prisma.$transaction(async (tx) => {
      // Both rows the new contact's privacy is derived from are locked before
      // it is decided. A plain read inside a transaction is a non-locking
      // consistent read under MariaDB's default isolation, so the privacy read
      // taken above can already be stale by the time the row is claimed — and
      // the answer to a stale read here is a public profile carrying facts
      // about someone now hidden. `FOR UPDATE` is a current read: it sees a
      // committed change the snapshot would miss, and waits for a tab still
      // making one. The same lock is what `lockUnpromoted` takes, so a note
      // being saved elsewhere either lands first and is copied, or waits and
      // is refused.
      const [locked] = await tx.$queryRaw<{ isPrivate: number; parentPrivate: number }[]>`
        SELECT a.isPrivate AS isPrivate, c.isPrivate AS parentPrivate
          FROM Associate a
          JOIN AssociateLink l ON l.associateId = a.id AND l.ownerId = a.ownerId
          JOIN Contact c ON c.id = l.contactId AND c.ownerId = l.ownerId
         WHERE a.id = ${id} AND a.ownerId = ${ownerId} AND l.contactId = ${anchorId}
           AND a.promotedContactId IS NULL
           FOR UPDATE`;
      if (!locked) throw new AlreadyPromoted();

      // Derived from the locked read, never from the one taken before the
      // transaction opened.
      const isPrivate = Boolean(locked.isPrivate) || Boolean(locked.parentPrivate);

      // Read once the row is held, so details saved in another tab are either
      // here already or refused by `lockUnpromoted` after this commits.
      const { phone, email, birthDate, ...profile } = toAssociateDetails(
        await tx.associate.findFirstOrThrow({
          where: { id, ownerId },
          select: ASSOCIATE_DETAIL_SELECT,
        }),
      );
      const methods = [
        ...(phone ? [{ value: phone, typeId: methodType("mobile") }] : []),
        ...(email ? [{ value: email, typeId: methodType("email") }] : []),
      ];

      const person = await tx.contact.create({
        data: {
          ownerId,
          firstName: parsed.data.firstName,
          lastName: parsed.data.lastName ?? null,
          ...profile,
          birthDate: birthDate ? plainDateToDb(birthDate) : null,
          isPrivate,
          methods: {
            // The first is the one to try first, as for a method added by hand.
            create: methods.map((method, order) => ({
              ...method,
              isPrimary: order === 0,
              sortOrder: order,
            })),
          },
        },
      });

      // Still a compare-and-set rather than a bare update: the lock above
      // serialises writers, but a request that was already past it and has
      // committed is only visible here.
      const claimed = await tx.associate.updateMany({
        where: { id, ownerId, promotedContactId: null },
        data: { promotedContactId: person.id },
      });
      if (claimed.count === 0) throw new AlreadyPromoted();

      // Every note, including any the lock is hiding: they are copied, not
      // shown, and each copy carries the privacy its source demands.
      const notes = await tx.associateNote.findMany({
        where: { ownerId, associateId: id },
        include: {
          heardFrom: { select: { firstName: true, lastName: true, isPrivate: true } },
          // Enough to say whether the lock would hide the conversation:
          // `interactionPrivacyWhere`'s three conditions, read rather than
          // queried because each note needs its own answer.
          sourceInteraction: {
            select: {
              id: true,
              ownerId: true,
              isPrivate: true,
              participants: { select: { contact: { select: { isPrivate: true } } } },
              mentions: { select: { contact: { select: { isPrivate: true } } } },
            },
          },
        },
        orderBy: [{ kind: "asc" }, { date: "asc" }, { createdAt: "asc" }, { id: "asc" }],
      });
      if (notes.length > 0) {
        await tx.fact.createMany({
          data: notes.map((note) => {
            // The conversation's key is single-column, so a foreign one is
            // possible after a restore; it is neither linked nor trusted.
            const source =
              note.sourceInteraction && note.sourceInteraction.ownerId === ownerId
                ? note.sourceInteraction
                : null;
            const withheldConversation =
              source !== null &&
              (source.isPrivate ||
                source.participants.some((row) => row.contact.isPrivate) ||
                source.mentions.some((row) => row.contact.isPrivate));
            return {
              ownerId,
              contactId: person.id,
              content: noteAsFact(note),
              importance: 1,
              // Hidden exactly where the note was: heard from a private
              // friend, or in a conversation the lock withholds.
              isPrivate: (note.heardFrom?.isPrivate ?? false) || withheldConversation,
              sourceInteractionId: source?.id ?? null,
            };
          }),
        });
      }

      // `from` is the person whose life they were in, matching what
      // "Connected people" means by "is their…", so the two forms agree.
      await writeRelationshipPair(tx, {
        ownerId,
        fromContactId: anchorId,
        toContactId: person.id,
        type,
        notes: null,
      });

      return person.id;
    });
  } catch (error) {
    // Two ways to lose the same race, and they are not interchangeable across
    // server versions: MariaDB 10 reports nought rows matched, so the claim
    // throws `AlreadyPromoted` above; MariaDB 11 refuses the write outright
    // with 1020 and never returns a count at all. Only the first was handled,
    // which left the loser on 11 throwing out of the action rather than being
    // handed the person that already exists. Found by CI, which runs 11.
    if (error instanceof AlreadyPromoted || isConcurrentRowChange(error)) {
      // The committed row decides, not our guess about who won.
      const row = await prisma.associate.findFirst({
        where: { id, ownerId },
        select: { promotedContactId: true },
      });
      if (row?.promotedContactId) return ok({ contactId: row.promotedContactId });
      return fail("Could not track them. Try again.");
    }
    throw error;
  }

  touchAssociate(id, await linkedContactIds(ownerId, id));
  touch(personId);
  return ok({ contactId: personId });
}

// --- plans -----------------------------------------------------------------

/**
 * Things to do: a place to go, a film to see, a hike, a thing to try.
 *
 * Sits beside ideas rather than inside them, and beside the dating layer
 * rather than inside that. An idea is something to *say* and ends when you say
 * it; a plan is something to *do* and ends when you do it. Which is why a hike
 * with a friend and a first date are the same row here — only the person
 * differs, and `contactId` may be null when nobody in particular does.
 *
 * Not behind the privacy lock. Locking these would put your own hiking list
 * behind a PIN; plans follow the same rule as gifts instead, inheriting the
 * privacy of the person they name.
 */

const PLAN_STATUSES = ["OPEN", "PLANNED", "DONE", "ARCHIVED"] as const;
export type PlanStatusValue = (typeof PLAN_STATUSES)[number];

function planStatusOf(value?: string): PlanStatusValue {
  return (PLAN_STATUSES as readonly string[]).includes(value ?? "")
    ? (value as PlanStatusValue)
    : "OPEN";
}

function touchPlans(contactId?: string | null) {
  revalidatePath("/");
  revalidatePath("/ideas");
  revalidatePath("/dating");
  // A plan resolves a venue, so saving one can create a place. Without this the
  // Places directory kept serving a cached list that the new place was missing.
  revalidatePath("/locations");
  if (contactId) revalidatePath(`/people/${contactId}`);
}

type PlanReminderPatch = { reminderDaysBefore: Prisma.InputJsonValue | typeof Prisma.DbNull };

/** Said by all three plan writers, so the free-text offsets never fail silently. */
const REMINDER_OFFSETS_INVALID = "Reminder offsets must be whole days from 0 to 365.";

/**
 * The policy the form was rendered with, as the form reports it.
 *
 * `undefined` means the form did not say — either it has no reminder control at
 * all, or it is an older or hand-made submission. Unreadable counts as not
 * saying: a value nobody can parse is not evidence of what was on screen.
 *
 * Deliberately read off `FormData` rather than through `str`, which folds the
 * empty string into `undefined` — and the empty string is the single most
 * common answer here, being what every plan with no reminders renders.
 */
function renderedPlanPolicy(form: FormData): ReminderPolicy | undefined {
  if (!form.has("reminderPolicyWas")) return undefined;
  const raw = form.get("reminderPolicyWas");
  if (typeof raw !== "string") return undefined;
  if (raw.trim() === "") return [];
  try {
    return parseReminderDays("custom", raw);
  } catch {
    return undefined;
  }
}

/**
 * The reminder policy a plan submission means to write, if it means to write
 * one at all.
 *
 * Two gates, and they close different windows.
 *
 * **Presence.** A form without the control leaves the stored policy alone.
 * Without this, a save from a form that never asks about reminders would read
 * as "no reminders" and switch them off — and three different forms write this
 * row.
 *
 * **Change.** A form *with* the control still writes nothing unless the value
 * differs from the one it was rendered with. This is the part presence cannot
 * do: the schedule sheet always submits its select, so a sheet opened before
 * another tab switched a reminder on would otherwise post its own stale "no
 * reminders" over the newer choice. Comparing against `Plan` as read now would
 * not catch it either — by the time the action runs, the row already holds the
 * newer value, so it would be comparing that value with itself.
 *
 * Skipping rather than refusing is the point. The sheet's job is the day, the
 * time and the person; rejecting the whole arrangement over a reminder
 * preference the user never touched would be a worse answer than leaving the
 * preference as the other tab set it.
 */
function planReminderPatch(
  form: FormData,
): { ok: true; patch: PlanReminderPatch | null } | { ok: false } {
  if (!form.has("reminderMode")) return { ok: true, patch: null };
  let policy: ReminderPolicy;
  try {
    policy = parseReminderDays(str(form, "reminderMode"), str(form, "reminderDaysBefore"));
  } catch {
    return { ok: false };
  }
  const rendered = renderedPlanPolicy(form);
  if (rendered !== undefined && samePlanReminderPolicy(rendered, policy)) {
    return { ok: true, patch: null };
  }
  return { ok: true, patch: { reminderDaysBefore: policy === null ? Prisma.DbNull : policy } };
}

/**
 * The fields create and update share.
 *
 * Null on an unknown category rather than a silent drop: a category the user
 * cannot see is either someone else's row or a stale form, and both deserve an
 * error instead of a plan filed under nothing.
 */
async function planFields(ownerId: string, form: FormData) {
  const categoryId = str(form, "categoryId") ?? null;
  if (categoryId) {
    const term = await prisma.taxonomyTerm.findFirst({
      where: { id: categoryId, ownerId, kind: "PLAN_CATEGORY" },
      select: { id: true },
    });
    if (!term) return null;
  }

  let checklistValue: unknown;
  try {
    checklistValue = JSON.parse(str(form, "checklist") ?? "[]");
  } catch {
    return null;
  }
  const checklist = planChecklistSchema.safeParse(checklistValue);
  if (!checklist.success) return null;

  const startMinute = parsePlanMinute(str(form, "plannedStartTime"));
  if (!startMinute.ok) return null;
  if (startMinute.value !== null && startMinute.value > PLAN_MINUTE_MAX) return null;

  const duration = parsePlanDuration(str(form, "plannedDurationMinutes"));
  if (!duration.ok) return null;

  const cost = num(form, "estimatedCost");

  // An unreadable day is not an empty one. `plainDate` answers `undefined` to
  // both, and folding them together let a malformed "2026-02-30" save as a
  // plan with no date at all — quietly taking the time and duration with it,
  // and reporting success.
  const plannedForRaw = str(form, "plannedFor");
  const plannedFor = plannedForRaw ? plainDate(form, "plannedFor") : null;
  if (plannedForRaw && !plannedFor) return null;

  return {
    categoryId,
    location: str(form, "location") ?? null,
    address: str(form, "address") ?? null,
    url: str(form, "url") ?? null,
    estimatedCostCents: cost === undefined ? null : Math.round(cost * 100),
    notes: str(form, "notes") ?? null,
    checklist: checklist.data as Prisma.InputJsonValue,
    plannedFor,
    // A time on nothing is not a time. Dropping it rather than refusing the
    // save keeps clearing the day from becoming an error the user has to go
    // and understand, and leaves nothing behind to surface later as an hour
    // against a plan with no date.
    plannedStartMinute: plannedFor ? startMinute.value : null,
    // How long a thing takes is a property of the thing, not of the day you
    // picked for it: "the observatory takes most of an evening" is worth
    // keeping on a plan nobody has scheduled yet. Only the start time needs a
    // day to hang on.
    plannedDurationMinutes: duration.value,
  };
}

export async function createPlan(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const title = str(form, "title");
  if (!title) return fail("What do you want to do?");

  const contactId = str(form, "contactId") ?? null;
  if (contactId && !(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  // Its own message, because "Check the category, checklist and time" names
  // none of the fields this can fail on and the offsets are free text.
  const reminders = planReminderPatch(form);
  if (!reminders.ok) return fail(REMINDER_OFFSETS_INVALID);

  const fields = await planFields(ownerId, form);
  if (!fields) return fail("Check the category, checklist and time.");

  const created = await transact(async (tx) => {
    const place = await resolveLocation(tx, ownerId, fields.location ?? undefined, {
      address: fields.address,
      url: fields.url,
      // Locality, and it has to arrive as one. `resolveLocation` fills a blank
      // city and never overwrites it, while an address given here replaces the
      // place's own — so "Plan this again", carrying a date's remembered
      // "Leeds", would flatten "12 High Street, Leeds" for every record naming
      // that venue if this were passed as an address. Plan has no city column;
      // the value belongs to the place, not to the plan.
      city: str(form, "city"),
    });
    return tx.plan.create({
      data: {
        ownerId, contactId, title, status: planStatusOf(str(form, "status")),
        ...fields, ...(reminders.patch ?? {}), locationId: place?.id ?? null,
      },
    });
  });

  touchPlans(contactId);
  return ok({ id: created.id });
}

export async function updatePlan(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing plan.");

  // Not a closed one. `completePlan` has already copied the title, the venue
  // and the time it happened into an `Interaction`, so rewriting the plan
  // afterwards leaves the history saying one thing and the plan another. This
  // was unreachable while closed plans were never rendered; the Done view
  // reaches them, and the UI dropping the pencil is not the guarantee — the
  // action is a public POST.
  const existing = await prisma.plan.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true, status: true, checklist: true },
  });
  // Ownership and the lock first, and only then the status, so a plan that is
  // not yours still answers "Not found." rather than being confirmed to exist
  // by a more specific refusal. Someone who already passed both checks is told
  // what is actually wrong.
  if (!existing) return fail("Not found.");
  if (existing.status === "DONE" || existing.status === "ARCHIVED") {
    return fail("Put it back on the list before editing it.");
  }

  const title = str(form, "title");
  if (!title) return fail("What do you want to do?");

  // Its own message, because "Check the category, checklist and time" names
  // none of the fields this can fail on and the offsets are free text.
  const reminders = planReminderPatch(form);
  if (!reminders.ok) return fail(REMINDER_OFFSETS_INVALID);

  const fields = await planFields(ownerId, form);
  if (!fields) return fail("Check the category, checklist and time.");

  const checklist = planChecklistPatch(
    form,
    readPlanChecklist(fields.checklist),
    readPlanChecklist(existing.checklist),
  );
  if (checklist.kind === "conflict") {
    return fail("This plan's checklist changed elsewhere. Reopen it to see the current one.");
  }

  await transact(async (tx) => {
    const place = await resolveLocation(tx, ownerId, fields.location ?? undefined, {
      address: fields.address,
      url: fields.url,
    });
    // `checklist` is dropped from the write when the form did not touch it, so
    // a tick that landed while the editor was open survives an unrelated save.
    const { checklist: submitted, ...rest } = fields;
    await tx.plan.update({
      where: { id },
      data: {
        title,
        ...rest,
        ...(checklist.kind === "untouched" ? {} : { checklist: submitted }),
        ...(reminders.patch ?? {}),
        locationId: place?.id ?? null,
      },
    });
  });

  touchPlans(existing.contactId);
  return ok();
}

/**
 * Move a plan along. `usedAt` is stamped on the way to DONE and cleared on the
 * way back, so one marked done by mistake returns to the list clean.
 */
export async function setPlanStatus(id: string, status: PlanStatusValue): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.plan.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  const next = planStatusOf(status);
  await prisma.plan.update({
    where: { id },
    data: {
      status: next,
      usedAt: next === "DONE" ? new Date() : null,
      ...(next === "DONE" ? {} : { usedInInteractionId: null }),
    },
  });

  touchPlans(existing.contactId);
  return ok();
}

/**
 * Tick one preparation item off, from the plan's own row.
 *
 * Positional rather than a `FormData` action because it is a checkbox and not a
 * form: there is no submit, and `updatePlan` cannot stand in — it rewrites every
 * field the form carries, so driving it from a tickbox would post a form that
 * was never filled in.
 *
 * The item is addressed by its id, never by its index. Two tabs looking at the
 * same plan can hold lists of different lengths, and an index would tick
 * whatever had moved into that position.
 */
export async function setPlanChecklistItem(
  planId: string,
  itemId: string,
  completed: boolean,
): Promise<ActionResult> {
  const { ownerId } = await owner();
  // The signature is a promise to other TypeScript, not a runtime check: this
  // is a public POST endpoint and every argument arrives as whatever the caller
  // serialised. `completed` matters most — anything but a boolean lands in the
  // JSON column, and `readPlanChecklist` then rejects the *whole* array on the
  // next read, so one crafted call empties a checklist everywhere it appears.
  if (typeof planId !== "string" || typeof itemId !== "string") {
    return fail("Missing checklist item.");
  }
  if (typeof completed !== "boolean") return fail("Missing checklist item.");
  if (!planId || !itemId) return fail("Missing checklist item.");

  // Visibility first, and by the same fragment every other plan write uses: a
  // plan belonging to a hidden contact must not be reachable while the lock is
  // closed, whatever the page that posted this had on screen.
  const existing = await prisma.plan.findFirst({
    where: {
      id: planId,
      ownerId,
      status: PLAN_STILL_OPEN,
      ...viaOptionalContactPrivacyWhere(await privacyScope()),
    },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  // The checklist is one JSON column, so ticking an item is a read, an edit and
  // a write — and a plain read inside a transaction is a non-locking snapshot
  // read under MariaDB's default isolation, which is how two ticks landing
  // together lose one of each other. `FOR UPDATE` is a current read that waits
  // for a tab still writing, the same reason `promoteAssociate` locks before it
  // decides. The write is scoped by owner as well, so the lock and the update
  // cannot disagree about which row this is.
  const outcome = await prisma.$transaction(async (tx) => {
    const [locked] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM Plan
       WHERE id = ${planId} AND ownerId = ${ownerId}
         AND status NOT IN ('DONE', 'ARCHIVED')
       FOR UPDATE`;
    if (!locked) return "missing" as const;

    // Read through the client rather than pulling `checklist` out of the raw
    // statement above: a JSON column comes back from a raw query as whatever
    // the driver decided, and a string reaching `readPlanChecklist` would parse
    // as empty and take the whole list with it. The row is already locked, so
    // this read sees the latest committed value and nothing can change it
    // underneath.
    const row = await tx.plan.findUnique({
      where: { id: planId },
      select: { checklist: true },
    });
    if (!row) return "missing" as const;

    const items = readPlanChecklist(row.checklist);
    const item = items.find((candidate) => candidate.id === itemId);
    // Deleted in another tab between the page rendering and this tick. Saying
    // so beats writing the item back from a stale copy of the list.
    if (!item) return "gone" as const;
    if (item.completed === completed) return "unchanged" as const;

    const next = items.map((candidate) =>
      candidate.id === itemId ? { ...candidate, completed } : candidate,
    );
    // Parsed once more on the way in. Everything here came back through
    // `readPlanChecklist` so it should already hold, and that is the point of
    // asserting it: what reaches the column is only ever a list the reader will
    // accept, so no write from here can be the one that empties a checklist.
    const validated = planChecklistSchema.safeParse(next);
    if (!validated.success) return "invalid" as const;

    await tx.plan.update({ where: { id: planId }, data: { checklist: validated.data } });
    return "written" as const;
  });

  if (outcome === "missing") return fail("Not found.");
  if (outcome === "gone") return fail("That checklist item is gone.");
  if (outcome === "invalid") return fail("That checklist could not be saved.");
  if (outcome === "written") touchPlans(existing.contactId);
  return ok();
}

/**
 * Whether an editor's checklist may be written, given what it was drawn with.
 *
 * The row's tickboxes made this column a two-writer field. `updatePlan` posts
 * the whole array, so an editor opened before somebody ticked an item — another
 * tab, a phone, the same person a minute earlier — carries the pre-tick list and
 * would put it straight back. `setPlanChecklistItem`'s row lock does not help:
 * it serialises ticks against each other, and this write never joins it.
 *
 * So the form reports what it was drawn with, and the three cases separate:
 *
 * - **untouched** — submitted list equals what was drawn. The user edited other
 *   fields; skip the column and keep whatever ticks landed. This is the common
 *   case and the one the reminder policy already answers the same way.
 * - **safe** — the user edited the checklist and nothing else has moved.
 * - **conflict** — the user edited the checklist *and* it moved underneath
 *   them. Refuse: skipping would silently drop a real edit, and writing would
 *   silently drop a real tick. Only here does anyone need to be told.
 *
 * A submission with no `checklistWas` is treated as safe, so `createPlan` and
 * any form that predates this field behave exactly as before.
 */
function planChecklistPatch(
  form: FormData,
  submitted: PlanChecklistItem[],
  stored: PlanChecklistItem[],
): { kind: "untouched" } | { kind: "safe" } | { kind: "conflict" } {
  const raw = str(form, "checklistWas");
  if (raw === undefined) return { kind: "safe" };

  let drawnValue: unknown;
  try {
    drawnValue = JSON.parse(raw);
  } catch {
    return { kind: "safe" };
  }
  const drawn = readPlanChecklist(drawnValue);

  // Compared as the reader sees them, not as text: key order and whitespace in
  // the JSON are not a change to the checklist.
  const same = (a: PlanChecklistItem[], b: PlanChecklistItem[]) =>
    a.length === b.length &&
    a.every((item, i) => item.id === b[i].id && item.text === b[i].text && item.completed === b[i].completed);

  if (same(submitted, drawn)) return { kind: "untouched" };
  return same(stored, drawn) ? { kind: "safe" } : { kind: "conflict" };
}

/**
 * The state a plan was read in, as a `where` fragment for the write that follows.
 *
 * Every path that arranges or finishes a plan reads the row, spends several
 * awaits deciding — an ownership check, a taxonomy lookup, a transaction — and
 * only then writes. Each of those windows is long enough for another tab to
 * change the row, and a predicate that names only some of what was read lets
 * that change be silently overwritten: the evening filed on a day that had
 * already been replaced, or a person dropped from a plan somebody else had just
 * attached them to.
 *
 * Five separate predicates each had to remember the same three fields, and four
 * rounds of review found four different ones with a field missing. Naming them
 * in one place is the fix: adding a field to the expectation now reaches every
 * site instead of the ones somebody remembered. The status is left to the
 * caller, because the reset below wants exactly `PLANNED` where the claims want
 * "not already closed".
 */
function planAsRead(plan: {
  contactId: string | null;
  plannedFor: Date | null;
  plannedStartMinute: number | null;
}) {
  return {
    contactId: plan.contactId,
    plannedFor: plan.plannedFor,
    plannedStartMinute: plan.plannedStartMinute,
  };
}

/** Not already closed: the status half of every plan claim. */
const PLAN_STILL_OPEN: Prisma.EnumPlanStatusFilter = { notIn: ["DONE", "ARCHIVED"] };

/**
 * The pointers on a plan that are safe to carry onward, and only those.
 *
 * `Plan.place` and `Plan.category` are keyed on the target id alone rather than
 * on `(ownerId, id)` — `SET NULL` needs every column of the key nullable and
 * `ownerId` is not — so a restored or imported plan can point at another
 * account's `Location` or `TaxonomyTerm`. Copying either onward mints a further
 * cross-owner reference: `listPlans` loads both with no owner predicate, so the
 * other account's label, colour and coordinates surface here, and a delete over
 * there reaches through `ON DELETE SET NULL` into this account's rows.
 *
 * Callers keep the free-text `location` name either way. What is dropped is
 * only a foreign key that should never have been stored.
 */
async function ownedPlanRefs(
  ownerId: string,
  plan: { locationId: string | null; categoryId: string | null },
): Promise<{ locationId: string | null; categoryId: string | null }> {
  const [place, category] = await Promise.all([
    plan.locationId
      ? prisma.location.findFirst({
          where: { id: plan.locationId, ownerId },
          select: { id: true },
        })
      : null,
    plan.categoryId
      ? prisma.taxonomyTerm.findFirst({
          where: { id: plan.categoryId, ownerId, kind: "PLAN_CATEGORY" },
          select: { id: true },
        })
      : null,
  ]);
  return { locationId: place?.id ?? null, categoryId: category?.id ?? null };
}

/**
 * Pencil a plan in for a day, and optionally a time and a person.
 *
 * The awkward part is who it is with. `updatePlan` deliberately never moves a
 * plan between people, and a plan saved against nobody is a shared library —
 * `listPlans` offers it on everyone's page — so scheduling one with Robin by
 * writing `contactId` would take "go to the observatory" out of circulation for
 * everybody else.
 *
 * So an attached plan is scheduled where it stands, and an unattached one being
 * given a person is **copied**: the copy is the evening with Robin, the original
 * stays open for the next time. `keepInList` is what the form calls that, and it
 * only has a say when the plan is unattached — there is nothing to keep a copy
 * of otherwise. The copy takes a fresh, unticked checklist: inherited ticks
 * would claim you had already booked.
 */
export async function schedulePlan(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing plan.");

  const existing = await prisma.plan.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
  });
  if (!existing) return fail("Not found.");

  // A plan already carried out is not reschedulable. `usedAt` and
  // `usedInInteractionId` still point at what it became, so putting it back to
  // PLANNED would leave one row both arranged for the future and already done.
  // Refusing keeps that record; clearing it to allow the move would destroy it.
  if (existing.status === "DONE" || existing.status === "ARCHIVED") {
    return fail("That one is already done — save it again as a new plan.");
  }

  const plannedForRaw = str(form, "plannedFor");
  if (!plannedForRaw) return fail("Which day?");
  const plannedFor = plainDate(form, "plannedFor");
  if (!plannedFor) return fail("That is not a day.");

  const startMinute = parsePlanMinute(str(form, "plannedStartTime"));
  if (!startMinute.ok) return fail("That is not a time.");
  // Raw, not just parsed: the parser reads an absent field and a cleared one
  // alike as null, and only one of those is an instruction.
  const durationRaw = str(form, "plannedDurationMinutes");
  const duration = parsePlanDuration(durationRaw);
  if (!duration.ok) return fail("That is not a length.");

  const withContactId = str(form, "contactId") ?? null;
  if (withContactId && !(await ownsContact(ownerId, withContactId))) {
    return fail("Contact not found.");
  }

  // Asked here as well as on the plan form, because this is the moment the
  // question means anything: the scheduler only ever looks at PLANNED rows, so
  // a policy set on an idea nobody has arranged sends nothing until it is.
  const reminders = planReminderPatch(form);
  if (!reminders.ok) return fail(REMINDER_OFFSETS_INVALID);

  const scheduled = {
    plannedFor,
    plannedStartMinute: startMinute.value,
    status: "PLANNED" as const,
    // Same presence rule as the duration below: absent means leave it alone.
    ...(reminders.patch ?? {}),
    // Only when the form actually carried one. The schedule sheet has no
    // duration control, so writing `existing`'s value back would undo another
    // tab's edit to the one field this claim does not watch — and it is the
    // one field that legitimately changes without the evening changing.
    ...(durationRaw === undefined ? {} : { plannedDurationMinutes: duration.value }),
  };

  // The policy this submission read, pinned for the claim below — and only when
  // it actually means to write one, since a submission that leaves the policy
  // alone cannot overwrite it. Deliberately *not* folded into `planAsRead`:
  // `completePlan` never writes the policy, so pinning it there would refuse a
  // completion over a change that cannot affect what completion records.
  const policyAsRead: Prisma.PlanWhereInput = reminders.patch
    ? {
        reminderDaysBefore:
          existing.reminderDaysBefore === null
            ? { equals: Prisma.DbNull }
            : { equals: existing.reminderDaysBefore as Prisma.InputJsonValue },
      }
    : {};

  // Copy only when there is a person to attach and an original worth keeping.
  const copying = existing.contactId === null && withContactId !== null && bool(form, "keepInList");

  if (!copying) {
    // The status goes in the predicate, not only in the check above: several
    // awaits separate that read from this write, and another tab completing
    // the plan in between would otherwise see it restored to PLANNED with
    // `usedAt` and `usedInInteractionId` still pointing at what it became —
    // the contradictory row the check exists to prevent.
    //
    // The contact is in it for the same reason. Two stale forms both read this
    // row as unattached; on status alone both claims match, and the second one
    // overwrites the person the first attached while still reporting success —
    // against the rule, three lines below, that an attached plan never moves
    // between people.
    //
    // And the reminder policy, for the same reason once more: the sheet carries
    // that control, so a sheet opened before another tab switched a reminder on
    // would write its own stale "no reminders" over the newer choice and report
    // success. It is the one field a second tab can change without touching the
    // day, the time or the person, so nothing else in this predicate catches it.
    const moved = await prisma.plan.updateMany({
      where: { id, ownerId, ...planAsRead(existing), ...policyAsRead, status: PLAN_STILL_OPEN },
      data: {
        ...scheduled,
        // The one place a plan changes hands, and only ever from nobody to
        // somebody: an attached plan still never moves between people.
        ...(existing.contactId === null && withContactId ? { contactId: withContactId } : {}),
      },
    });
    // Not "already done" any more: the claim can also miss because the plan
    // changed hands. Say something true of both rather than guessing which.
    if (moved.count === 0) {
      return fail("That plan changed while you were arranging it — open it again.");
    }
    touchPlans(withContactId ?? existing.contactId);
    return ok({ id });
  }

  // The copy path needs no such predicate: it never writes to the original, so
  // the original's status cannot be made contradictory by it. A copy taken
  // from a plan someone finished a moment ago is simply a new evening.

  // Both of the plan's foreign keys are re-checked against the owner before the
  // copy takes them; see `ownedPlanRefs`.
  const refs = await ownedPlanRefs(ownerId, existing);

  const copy = await prisma.plan.create({
    data: {
      ownerId,
      contactId: withContactId,
      title: existing.title,
      categoryId: refs.categoryId,
      location: existing.location,
      locationId: refs.locationId,
      address: existing.address,
      url: existing.url,
      estimatedCostCents: existing.estimatedCostCents,
      currency: existing.currency,
      notes: existing.notes,
      // Deliberately not `existing.checklist`: a copy that arrived with
      // "Reserve or buy tickets" already ticked would be claiming something
      // nobody did for this evening.
      checklist: [],
      ...scheduled,
      // A new row, so there is nothing to undo: it inherits the length unless
      // this submission named one.
      plannedDurationMinutes: duration.value ?? existing.plannedDurationMinutes,
      // Same rule for the reminder policy, and the reason it is spelled out
      // rather than left to `scheduled`: a `Json?` column reads back as `null`
      // and Prisma will not take `null` as a write, so the inherited value has
      // to be turned back into `DbNull` by hand.
      ...(reminders.patch ?? {
        reminderDaysBefore:
          existing.reminderDaysBefore === null
            ? Prisma.DbNull
            : (existing.reminderDaysBefore as Prisma.InputJsonValue),
      }),
    },
  });

  touchPlans(withContactId);
  return ok({ id: copy.id });
}

/**
 * Mark a plan done by recording what it became.
 *
 * `setPlanStatus(id, "DONE")` closes a plan and clears `usedInInteractionId`,
 * which is right for correcting a mistake and wrong for actually doing the
 * thing: until now only `createDateEntry` ever pointed a plan at an
 * interaction, so a hike with a friend ended as a status and nothing else.
 *
 * It writes a plain `Interaction`, never a `DateEntry`, even when the person is
 * someone you are dating. Plans are deliberately not behind the privacy lock —
 * locking them would put your own hiking list behind a PIN — and a `DateEntry`
 * is, so writing one from here would be a way round the lock. Logging a date
 * properly is still the date log's "From a saved idea", which is guarded.
 *
 * A plan with nobody attached and nobody named just closes: an interaction with
 * no participants would sit in the timeline belonging to no one.
 */
export async function completePlan(form: FormData): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing plan.");

  const existing = await prisma.plan.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
  });
  if (!existing) return fail("Not found.");

  // Both claims below carry the status, but the shared-idea path has no claim —
  // it never touches the original — so a stale form or a direct POST against a
  // plan somebody already closed or archived would file a second evening from
  // it. The precondition belongs here, where every path passes through.
  if (existing.status === "DONE" || existing.status === "ARCHIVED") {
    return fail("That one is already done — save it again as a new plan.");
  }

  const named = str(form, "contactId") ?? null;
  if (named && !(await ownsContact(ownerId, named))) return fail("Contact not found.");
  const contactId = existing.contactId ?? named;

  // When it happened, in this order: what the form says, else the day it is
  // scheduled for resolved in the account's timezone, else now. The middle one
  // is the point — a plan carries its own answer, and asking again for a date
  // already on the row is a question with a right answer nobody should retype.
  //
  // Only while the plan is actually PLANNED, though. "Not planned after all"
  // returns it to OPEN and leaves `plannedFor` behind, so trusting the date on
  // an open row would file the evening on a day it was called off — and hand
  // that instant to the cadence, which is the one thing invariant 1 exists to
  // stop. An open plan carrying a date the user still means is one click from
  // being scheduled again, or can say so through `occurredAt`.
  const scheduledAt =
    existing.status === "PLANNED" && existing.plannedFor
      ? planInstant(plainDateFromDb(existing.plannedFor), existing.plannedStartMinute, timezone)
      : null;
  // Never in the future, whichever source won. Marked done before the day it
  // was set for — done early, or tidied up — recording that future instant
  // would badge a finished outing "Upcoming" in the timeline, and
  // `recomputeContactActivity` excludes future interactions, so the cadence
  // would sit stale until some unrelated write happened to recompute it.
  // Nothing schedules that recomputation when the instant arrives.
  const now = new Date();
  // An unreadable override is refused, not ignored. `instant` answers undefined
  // for a value it cannot parse just as it does for one that was never sent, so
  // falling through would file the evening at the scheduled time or at now —
  // irreversibly, and at a moment the caller did not ask for. The same stance
  // `planFields` takes on a malformed day.
  const overrideRaw = str(form, "occurredAt");
  const override = instant(form, "occurredAt", timezone);
  if (overrideRaw && !override) return fail("That is not a date and time.");

  const candidate = override ?? scheduledAt ?? now;
  const occurredAt = candidate > now ? now : candidate;

  // Computed above this branch, not below it. The unattached case returns
  // early, so working it out afterwards stamped `usedAt` with now — a Friday
  // plan for nobody, ticked on Sunday, recorded Sunday, and an explicit
  // `occurredAt` never reached it at all.
  if (!contactId) {
    // `contactId: null` in the predicate for the same reason the other two
    // claims name theirs: another request attaching this shared row to somebody
    // between the read and here would otherwise have its plan marked done with
    // no interaction and no cadence recomputed for the person now on it.
    const claimed = await prisma.plan.updateMany({
      // `usedAt` was derived from the day and time on the row, so a reschedule
      // that landed since the read has to abort this rather than stamp the
      // evening that was replaced.
      where: { id, ownerId, ...planAsRead(existing), status: PLAN_STILL_OPEN },
      data: { status: "DONE", usedAt: occurredAt },
    });
    if (claimed.count === 0) {
      return fail("That plan changed while you were finishing it — open it again.");
    }
    touchPlans(null);
    return ok();
  }

  const hangout = await findTermBySlug(ownerId, "INTERACTION_TYPE", "hangout");

  // `Interaction.place` has the same single-column key, so the outing inherits
  // the problem `ownedPlanRefs` describes: copied unchecked, the timeline drops
  // the mismatched place and the evening loses its venue, and a delete in the
  // other account reaches across `ON DELETE SET NULL` into this one.
  const refs = await ownedPlanRefs(ownerId, existing);

  const interactionData = {
    ownerId,
    typeId: hangout?.id ?? null,
    occurredAt,
    title: existing.title,
    notes: str(form, "notes") ?? null,
    isPrivate: bool(form, "isPrivate"),
    location: existing.location,
    locationId: refs.locationId,
    participants: { create: [{ contactId }] },
  };

  // Finishing a shared idea with somebody copies it, exactly as scheduling one
  // does. `listPlans` offers a contact-less plan on everyone's page, so closing
  // the shared row because one evening happened would take "go to the
  // observatory" off every other person's list too. The copy is the evening
  // with Robin; the original stays open for the next time.
  //
  // `createDateEntry` still consumes in this case. That is pre-existing and
  // deliberately left alone here — changing it would rewrite behaviour that
  // shipped long before this and the e2e assertion built on it.
  const sharedCopy = existing.contactId === null;

  // The copy carries an idempotency key, because there is no original row whose
  // status could guard this path. Derived here rather than minted by the
  // browser: a client token would only stop a literal replay, since two tabs
  // would mint two of them and duplicate anyway. This says "this idea, finished
  // with this person, on this day", so a replay and a second tab both collide
  // on the unique index while going to the observatory with Robin again in July
  // gets a different day and a copy of its own.
  //
  // The day is the one this is being *recorded* on, or the one the form named —
  // deliberately not `occurredAt`, which folds in the plan's own schedule. A
  // Friday plan ticked off on Sunday keyed itself to Friday, and the claim
  // below then cleared that schedule from the source, so a replay read an open
  // plan, fell back to Sunday, and keyed itself somewhere new: the index it was
  // supposed to collide on never saw it, and a further copy could be added
  // every day after. Nothing the completion itself changes can be allowed into
  // the key. Two different past evenings can still be told apart, because the
  // only way to say "this happened then" is the explicit override, and that is
  // what the key reads when it is given.
  const completionKey = sharedCopy
    ? `${existing.id}:${contactId}:${plainDateKey(calendarDateInTz(override ?? now, timezone))}`
    : null;

  const completed = await transact(async (tx) => {
    if (sharedCopy) {
      // Claim the original before writing anything from it — an `UPDATE`, not a
      // `SELECT`, and that is the whole point. This path leaves the shared row
      // in circulation, so there is no status to consume and it would be
      // natural to re-read instead; but a read under REPEATABLE READ takes no
      // lock, so a request archiving the idea a moment later would still let
      // this transaction commit an evening out of it. An `UPDATE` locks every
      // row it matches even when the value it writes is the one already there,
      // and its row count is the refusal when the row moved.
      //
      // A `PLANNED` idea is released back to the list by the same statement.
      // Scheduled through "Nobody yet" it stays `contactId: null` and
      // `PLANNED`; once that evening has happened with somebody, leaving the
      // day on it presents a spent arrangement as an outstanding one on every
      // person's list. The day is not lost — the copy below carries it, with
      // what it became. The duration stays: how long a thing takes belongs to
      // the thing, not to the evening.
      //
      // Before the writes, not after, so a refusal has nothing to undo. On
      // MariaDB 11 a write to a row that moved since the snapshot raises 1020
      // and `transact` starts again; on the 10.11 the container bundles there
      // is no 1020 and the write simply matches nothing, so the count is what
      // has to be read. `listPlans` orders by status and `createdAt`, so
      // holding an open idea with its own status does not move it in anyone's
      // list.
      const claimed = await tx.plan.updateMany({
        where: { id, ownerId, ...planAsRead(existing), status: PLAN_STILL_OPEN },
        data:
          existing.status === "PLANNED"
            ? { status: "OPEN", plannedFor: null, plannedStartMinute: null }
            : { status: existing.status },
      });
      if (claimed.count === 0) return false;

      const interaction = await tx.interaction.create({ data: interactionData });
      await tx.plan.create({
        data: {
          ownerId,
          contactId,
          title: existing.title,
          categoryId: refs.categoryId,
          location: existing.location,
          locationId: refs.locationId,
          address: existing.address,
          url: existing.url,
          estimatedCostCents: existing.estimatedCostCents,
          currency: existing.currency,
          notes: existing.notes,
          checklist: [],
          plannedFor: existing.plannedFor,
          plannedStartMinute: existing.plannedStartMinute,
          plannedDurationMinutes: existing.plannedDurationMinutes,
          status: "DONE",
          usedAt: occurredAt,
          usedInInteractionId: interaction.id,
          completionKey,
        },
      });

      await recomputeContactActivity(tx, [contactId]);
      return true;
    }

    // Claim it first, and only if it is not already done. The checkbox is
    // disabled only while a completion is in flight, so two clicks before the refresh lands
    // — or a replayed POST — would otherwise each create an interaction, the
    // second overwriting `usedInInteractionId` and leaving the first adrift in
    // the timeline with nothing pointing at it. A rolled-back `transact` retry
    // undoes the claim, so restarting re-runs this honestly.
    //
    // The contact is in the predicate as well as the status. Another request
    // scheduling this same row onto somebody else between the read and the
    // claim would otherwise still match: the interaction would name the person
    // read a moment ago while `closePlanAsInteraction` matched nothing against
    // the row as it now is, committing the plan done with no link and leaving
    // that interaction adrift.
    //
    // The day and time are in it too. Another tab rescheduling this plan for
    // the same person changes neither the status nor the contact, so on those
    // alone the claim would still match: the interaction would be filed on the
    // day that was read rather than the day now on the row, and the freshly
    // arranged evening would be marked done before it happened.
    const claimed = await tx.plan.updateMany({
      where: { id, ownerId, ...planAsRead(existing), status: PLAN_STILL_OPEN },
      data: { status: "DONE", usedAt: occurredAt },
    });
    if (claimed.count === 0) return false;

    const interaction = await tx.interaction.create({ data: interactionData });

    await closePlanAsInteraction(tx, {
      ownerId,
      planId: id,
      contactId: existing.contactId,
      interactionId: interaction.id,
      occurredAt,
    });

    // Invariant 1: never assign the date just written. A plan completed with a
    // day in the past must not read as "spoke today".
    await recomputeContactActivity(tx, [contactId]);
    return true;
  }).catch((error: unknown) => {
    // The unique index on `(ownerId, completionKey)` is the shared path's
    // guard, so a violation here means this exact completion already landed —
    // a replayed POST, or a second tab. Note where this is caught: outside
    // `transact`, on a transaction the database has already rolled back.
    // Catching it inside and carrying on is the trap invariant 9 describes, and
    // `transact` itself retries only MariaDB 1020, so nothing loops.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      return "duplicate" as const;
    }
    throw error;
  });

  if (completed === "duplicate") return fail("That one is already marked done.");
  // Same two reasons as the scheduling claim: already finished, or moved to
  // somebody else while this request was in flight.
  if (!completed) return fail("That plan changed while you were finishing it — open it again.");

  touchPlans(contactId);
  revalidatePath("/timeline");
  return ok();
}

export async function deletePlan(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.plan.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.plan.delete({ where: { id } });

  touchPlans(existing.contactId);
  return ok();
}

// --- tasks -----------------------------------------------------------------

export async function createTask(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const title = str(form, "title");
  if (!title) return fail("Give the task a name.");
  const contactId = str(form, "contactId") ?? null;
  if (contactId && !(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const created = await prisma.task.create({
    data: {
      ownerId,
      contactId,
      title,
      notes: str(form, "notes") ?? null,
      dueDate: plainDate(form, "dueDate") ?? null,
      priority: priorityOf(str(form, "priority")),
    },
  });

  touch(contactId);
  revalidatePath("/tasks");
  return ok({ id: created.id });
}

/**
 * Correct a task.
 *
 * The due date is read straight back out of the form, so clearing it in the
 * picker clears it on the row — an edit that could only ever move a date
 * forward would leave "chase this by Friday" hanging over a thing that turned
 * out not to have a deadline at all.
 */
export async function updateTask(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const title = str(form, "title");
  if (!id || !title) return fail("Give the task a name.");

  const existing = await prisma.task.findFirst({
    where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.task.update({
    where: { id },
    data: {
      title,
      notes: str(form, "notes") ?? null,
      dueDate: plainDate(form, "dueDate") ?? null,
      priority: priorityOf(str(form, "priority")),
    },
  });

  touch(existing.contactId);
  revalidatePath("/tasks");
  return ok();
}

export async function setTaskDone(id: string, done: boolean): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.task.findFirst({ where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) }, select: { contactId: true } });
  if (!existing) return fail("Not found.");

  await prisma.task.update({ where: { id }, data: { completedAt: done ? new Date() : null } });
  touch(existing.contactId);
  revalidatePath("/tasks");
  return ok();
}

export async function deleteTask(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.task.findFirst({ where: { id, ownerId, ...viaOptionalContactPrivacyWhere(await privacyScope()) }, select: { contactId: true } });
  if (!existing) return fail("Not found.");
  await prisma.task.delete({ where: { id } });
  touch(existing.contactId);
  revalidatePath("/tasks");
  return ok();
}

// --- gifts -----------------------------------------------------------------

export async function createGift(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const name = str(form, "name");
  if (!name) return fail("What's the gift?");
  if (!contactId) return fail("Choose who it's for.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const price = num(form, "price");
  const occasion = await termFromForm(ownerId, form, "occasionId", "GIFT_OCCASION");
  if (!occasion.ok) return fail(UNKNOWN_TERM);

  const created = await prisma.gift.create({
    data: {
      ownerId,
      contactId,
      name,
      description: str(form, "description") ?? null,
      url: str(form, "url") ?? null,
      priceCents: price === undefined ? null : Math.round(price * 100),
      occasionId: occasion.id,
      status: giftStatusOf(str(form, "status")),
      direction: str(form, "direction") === "INCOMING" ? "INCOMING" : "OUTGOING",
      occurredOn: plainDate(form, "occurredOn") ?? null,
    },
  });

  touch(contactId);
  revalidatePath("/gifts");
  return ok({ id: created.id });
}

/**
 * Correct a gift.
 *
 * `status` is carried in the form and defaults to the stored value, because an
 * edit that reset every gift to IDEA on save would quietly un-give things you
 * have already handed over.
 */
export async function updateGift(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const name = str(form, "name");
  if (!id || !name) return fail("What's the gift?");

  const existing = await prisma.gift.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true, status: true },
  });
  if (!existing) return fail("Not found.");

  const price = num(form, "price");
  const occasion = await termFromForm(ownerId, form, "occasionId", "GIFT_OCCASION");
  if (!occasion.ok) return fail(UNKNOWN_TERM);

  await prisma.gift.update({
    where: { id },
    data: {
      name,
      description: str(form, "description") ?? null,
      url: str(form, "url") ?? null,
      priceCents: price === undefined ? null : Math.round(price * 100),
      occasionId: occasion.id,
      status: giftStatusOf(str(form, "status") ?? existing.status),
      direction: str(form, "direction") === "INCOMING" ? "INCOMING" : "OUTGOING",
      occurredOn: plainDate(form, "occurredOn") ?? null,
    },
  });

  touch(existing.contactId);
  revalidatePath("/gifts");
  return ok();
}

/**
 * Move a gift one step along without opening its form.
 *
 * Only the status and, when it is handed over, the day are written: going
 * through `updateGift` would send the whole form, and a button that posts a
 * copy of the row overwrites whatever another tab corrected since.
 *
 * Marking it given fills in today, in the account's timezone, unless a day is
 * already recorded, because the timeline only shows a given gift that has one.
 * `occurredOn` is for undoing that: the day the gift had before, or null for
 * none. Left out, the stored day is kept.
 */
export async function setGiftStatus(
  id: string,
  status: GiftStatusValue,
  occurredOn?: string | null,
): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  if (typeof id !== "string" || !id || !isGiftStatus(status)) return fail("Not found.");
  const day = typeof occurredOn === "string" ? parsePlainDate(occurredOn) : null;
  if (occurredOn !== undefined && occurredOn !== null && !day) return fail("That date isn't valid.");

  const existing = await prisma.gift.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true, occurredOn: true },
  });
  if (!existing) return fail("Not found.");

  let nextDay = existing.occurredOn;
  if (occurredOn !== undefined) nextDay = day ? plainDateToDb(day) : null;
  else if (status === "GIVEN" && !nextDay) {
    nextDay = plainDateToDb(calendarDateInTz(new Date(), timezone));
  }

  await prisma.gift.update({ where: { id }, data: { status, occurredOn: nextDay } });

  touch(existing.contactId);
  revalidatePath("/gifts");
  return ok();
}

export async function deleteGift(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.gift.findFirst({ where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) }, select: { contactId: true } });
  if (!existing) return fail("Not found.");
  await prisma.gift.delete({ where: { id } });
  touch(existing.contactId);
  revalidatePath("/gifts");
  return ok();
}

// --- debts -----------------------------------------------------------------

export async function createDebt(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId, timezone } = await owner();
  const contactId = str(form, "contactId");
  const description = str(form, "description");
  if (!contactId || !description) return fail("What was lent?");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const amount = num(form, "amount");
  // Most debts are written down as they happen, so an empty date means today
  // rather than an error — in the account's timezone, not the server's.
  const incurredOn =
    plainDate(form, "incurredOn") ?? plainDateToDb(calendarDateInTz(new Date(), timezone));

  const created = await prisma.debt.create({
    data: {
      ownerId,
      contactId,
      direction: debtDirectionOf(str(form, "direction")),
      description,
      // Null keeps a lent object out of the balance rather than valuing it at
      // zero, which would read as a settled debt.
      amountCents: amount === undefined ? null : Math.round(amount * 100),
      currency: str(form, "currency")?.toUpperCase() ?? "USD",
      incurredOn,
      notes: str(form, "notes") ?? null,
      isPrivate: bool(form, "isPrivate"),
    },
  });

  touch(contactId);
  return ok({ id: created.id });
}

/**
 * Correct a debt.
 *
 * `settledOn` is not touched here — settling is its own act, with its own
 * check that the date is not before the debt started, and folding it into a
 * general edit would let a typo in the description quietly re-open something
 * already squared away.
 */
export async function updateDebt(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const description = str(form, "description");
  if (!id || !description) return fail("What was lent?");

  // As with facts: while the lock is closed a private debt is out of reach,
  // not merely hidden.
  const scope = await privacyScope();
  const existing = await prisma.debt.findFirst({
    where: {
      id,
      ownerId,
      ...debtPrivacyWhere(scope),
      ...viaContactPrivacyWhere(scope),
    },
    select: { contactId: true, incurredOn: true, settledOn: true, isPrivate: true },
  });
  if (!existing) return fail("Not found.");

  const marker = await privacyMarker(form, existing.isPrivate);
  if (!marker.ok) return fail(marker.error);

  const incurredOn = plainDate(form, "incurredOn") ?? existing.incurredOn;
  // Same nonsense as settling early, arrived at from the other side: moving
  // the start of a settled debt past the day it was squared up.
  if (existing.settledOn && incurredOn > existing.settledOn) {
    return fail("That's after the debt was settled.");
  }

  const amount = num(form, "amount");

  await prisma.debt.update({
    where: { id },
    data: {
      direction: debtDirectionOf(str(form, "direction")),
      description,
      amountCents: amount === undefined ? null : Math.round(amount * 100),
      currency: str(form, "currency")?.toUpperCase() ?? "USD",
      incurredOn,
      notes: str(form, "notes") ?? null,
      isPrivate: marker.isPrivate,
    },
  });

  touch(existing.contactId);
  return ok();
}

export async function settleDebt(id: string, on: Date | null): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  if (on !== null && !(on instanceof Date && Number.isFinite(on.getTime())))
    return fail("That could not be read. Try again.");
  // `settledOn` is a day, and the button sends a moment. Stored as it came,
  // that moment was filed under the UTC day: tomorrow, for an evening in New
  // York, and yesterday for a morning in Auckland, which the check below then
  // refused as earlier than a debt made that same day.
  const settledOn = on ? plainDateToDb(calendarDateInTz(on, timezone)) : null;
  const scope = await privacyScope();
  const existing = await prisma.debt.findFirst({
    where: {
      id,
      ownerId,
      ...debtPrivacyWhere(scope),
      ...viaContactPrivacyWhere(scope),
    },
    select: { contactId: true, incurredOn: true },
  });
  if (!existing) return fail("Not found.");
  // A debt settled before it was incurred makes nonsense of any later report,
  // and it is far more likely to be a typo than a story worth keeping.
  if (settledOn && settledOn < existing.incurredOn) return fail("That's before the debt started.");

  await prisma.debt.update({ where: { id }, data: { settledOn } });
  touch(existing.contactId);
  return ok();
}

export async function deleteDebt(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const existing = await prisma.debt.findFirst({
    where: {
      id,
      ownerId,
      ...debtPrivacyWhere(scope),
      ...viaContactPrivacyWhere(scope),
    },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");
  await prisma.debt.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

// --- dietary needs ---------------------------------------------------------

export async function createDietaryNeed(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const label = str(form, "label");
  if (!contactId || !label) return fail("What can't they have?");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const duplicate = await prisma.dietaryNeed.findFirst({
    where: { ownerId, contactId, label },
    select: { id: true },
  });
  if (duplicate) return fail("That allergy or dietary need is already recorded.");

  const kind = dietaryKindOf(str(form, "kind"));
  const category = allergyCategoryOf(str(form, "category"));
  if (!validAllergyCombination(kind, category)) return fail("That category is only for allergies.");
  const isAllergy = kind === "ALLERGY";
  const diagnosed = str(form, "professionallyDiagnosed");

  const created = await prisma.dietaryNeed.create({
    data: {
      ownerId,
      contactId,
      kind,
      category,
      label,
      notes: str(form, "notes") ?? null,
      reaction: isAllergy ? str(form, "reaction") ?? null : null,
      carriesEpinephrine: isAllergy && bool(form, "carriesEpinephrine"),
      epinephrineLocation: isAllergy ? str(form, "epinephrineLocation") ?? null : null,
      emergencyInstructions: isAllergy ? str(form, "emergencyInstructions") ?? null : null,
      professionallyDiagnosed: isAllergy
        ? diagnosed === "yes" ? true : diagnosed === "no" ? false : null
        : null,
      lastConfirmedOn: isAllergy ? plainDate(form, "lastConfirmedOn") : null,
    },
  });

  if (isAllergy) {
    await prisma.contact.update({ where: { id: contactId }, data: { allergyStatus: "KNOWN" } });
  }

  touch(contactId);
  return ok({ id: created.id });
}

export async function updateDietaryNeed(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const label = str(form, "label");
  if (!id || !label) return fail("What can't they have?");

  const existing = await prisma.dietaryNeed.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true, kind: true },
  });
  if (!existing) return fail("Not found.");

  const kind = dietaryKindOf(str(form, "kind"));
  const category = allergyCategoryOf(str(form, "category"));
  if (!validAllergyCombination(kind, category)) return fail("That category is only for allergies.");
  const isAllergy = kind === "ALLERGY";
  const diagnosed = str(form, "professionallyDiagnosed");

  await prisma.dietaryNeed.update({
    where: { id },
    data: {
      kind,
      category,
      label,
      notes: str(form, "notes") ?? null,
      reaction: isAllergy ? str(form, "reaction") ?? null : null,
      carriesEpinephrine: isAllergy && bool(form, "carriesEpinephrine"),
      epinephrineLocation: isAllergy ? str(form, "epinephrineLocation") ?? null : null,
      emergencyInstructions: isAllergy ? str(form, "emergencyInstructions") ?? null : null,
      professionallyDiagnosed: isAllergy
        ? diagnosed === "yes" ? true : diagnosed === "no" ? false : null
        : null,
      lastConfirmedOn: isAllergy ? plainDate(form, "lastConfirmedOn") : null,
    },
  });

  if (isAllergy) {
    await prisma.contact.update({ where: { id: existing.contactId }, data: { allergyStatus: "KNOWN" } });
  } else if (existing.kind === "ALLERGY") {
    const remaining = await prisma.dietaryNeed.count({
      where: { ownerId, contactId: existing.contactId, kind: "ALLERGY" },
    });
    if (remaining === 0) {
      await prisma.contact.update({ where: { id: existing.contactId }, data: { allergyStatus: "UNKNOWN" } });
    }
  }

  touch(existing.contactId);
  return ok();
}

export async function deleteDietaryNeed(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.dietaryNeed.findFirst({
    where: { id, ownerId, ...viaContactPrivacyWhere(await privacyScope()) },
    select: { contactId: true, kind: true },
  });
  if (!existing) return fail("Not found.");
  await prisma.dietaryNeed.delete({ where: { id } });
  if (existing.kind === "ALLERGY") {
    const remaining = await prisma.dietaryNeed.count({ where: { ownerId, contactId: existing.contactId, kind: "ALLERGY" } });
    if (remaining === 0) {
      await prisma.contact.update({ where: { id: existing.contactId }, data: { allergyStatus: "UNKNOWN" } });
    }
  }
  touch(existing.contactId);
  return ok();
}

export async function updateAllergyStatus(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId || !(await ownsContact(ownerId, contactId))) return fail("Contact not found.");
  const allergyStatus = allergyStatusOf(str(form, "allergyStatus"));
  if (allergyStatus === "NO_KNOWN") {
    const allergies = await prisma.dietaryNeed.count({
      where: { ownerId, contactId, kind: "ALLERGY" },
    });
    if (allergies > 0) return fail("Remove recorded allergies before choosing no known allergies.");
  }
  await prisma.contact.update({ where: { id: contactId }, data: { allergyStatus } });
  touch(contactId);
  return ok();
}

// --- relationships ---------------------------------------------------------

/**
 * Link two people, writing both directions.
 *
 * Relationship terms carry an `inverseTermId`, so recording "Alice is Bob's
 * parent" also records "Bob is Alice's child". The two rows share a `pairId`
 * so removing one removes both.
 */
export async function createRelationship(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const fromContactId = str(form, "fromContactId");
  const toContactId = str(form, "toContactId");
  const typeId = str(form, "typeId");
  if (!fromContactId || !toContactId || !typeId) return fail("Pick a person and a relationship.");
  if (fromContactId === toContactId) return fail("Someone can't be related to themselves.");

  const [from, to, type] = await Promise.all([
    prisma.contact.findFirst({ where: { id: fromContactId, ownerId, ...contactPrivacyWhere(scope) }, select: { id: true } }),
    prisma.contact.findFirst({ where: { id: toContactId, ownerId, ...contactPrivacyWhere(scope) }, select: { id: true } }),
    prisma.taxonomyTerm.findFirst({
      where: { id: typeId, ownerId, kind: "RELATIONSHIP_TYPE" },
      select: { id: true, inverseTermId: true },
    }),
  ]);
  if (!from || !to) return fail("Contact not found.");
  if (!type) return fail("Unknown relationship type.");

  const notes = str(form, "notes") ?? null;

  await prisma.$transaction((tx) =>
    writeRelationshipPair(tx, {
      ownerId,
      fromContactId,
      toContactId,
      type,
      notes,
    }),
  );

  touch(fromContactId);
  touch(toContactId);
  return ok();
}

/**
 * Fix the word for a link that is already there.
 *
 * Both halves move together, so correcting "Bob is Alice's colleague" to
 * "neighbour" does not leave Alice still filed as Bob's colleague. The `pairId`
 * and whatever notes each half carries survive: the people and the connection
 * were never wrong, only the label on it.
 */
export async function updateRelationship(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  const typeId = str(form, "typeId");
  if (!id || !typeId) return fail("Pick a relationship.");

  const existing = await prisma.relationship.findFirst({
    where: {
      id,
      ownerId,
      fromContact: contactPrivacyWhere(await privacyScope()),
      toContact: contactPrivacyWhere(await privacyScope()),
    },
    select: { pairId: true, fromContactId: true, toContactId: true, notes: true },
  });
  if (!existing) return fail("Not found.");

  const type = await prisma.taxonomyTerm.findFirst({
    where: { id: typeId, ownerId, kind: "RELATIONSHIP_TYPE" },
    select: { id: true, inverseTermId: true },
  });
  if (!type) return fail("Unknown relationship type.");

  const { pairId, fromContactId, toContactId } = existing;
  const inverseTypeId = type.inverseTermId ?? type.id;
  const notes = str(form, "notes") ?? existing.notes;

  const inverse = await prisma.relationship.findFirst({
    where: { ownerId, pairId, fromContactId: toContactId, toContactId: fromContactId },
    select: { notes: true },
  });

  await prisma.$transaction(async (tx) => {
    // Cleared first so the re-typed rows cannot collide with the rows they
    // replace; the pair is then written back exactly as `createRelationship`
    // writes a new one, which also collapses into a row that already carries
    // the target type rather than tripping the uniqueness constraint.
    await tx.relationship.deleteMany({ where: { ownerId, pairId } });

    await tx.relationship.upsert({
      where: {
        fromContactId_toContactId_typeId: { fromContactId, toContactId, typeId: type.id },
      },
      create: { ownerId, fromContactId, toContactId, typeId: type.id, pairId, notes },
      update: { pairId, notes },
    });
    await tx.relationship.upsert({
      where: {
        fromContactId_toContactId_typeId: {
          fromContactId: toContactId,
          toContactId: fromContactId,
          typeId: inverseTypeId,
        },
      },
      create: {
        ownerId,
        fromContactId: toContactId,
        toContactId: fromContactId,
        typeId: inverseTypeId,
        pairId,
        notes: inverse?.notes ?? null,
      },
      update: { pairId, notes: inverse?.notes ?? null },
    });
  });

  touch(fromContactId);
  touch(toContactId);
  return ok();
}

export async function deleteRelationship(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await prisma.relationship.findFirst({
    where: {
      id,
      ownerId,
      fromContact: contactPrivacyWhere(await privacyScope()),
      toContact: contactPrivacyWhere(await privacyScope()),
    },
    select: { pairId: true, fromContactId: true, toContactId: true },
  });
  if (!existing) return fail("Not found.");

  // Remove both halves of the pair, so the reciprocal doesn't linger.
  await prisma.relationship.deleteMany({ where: { ownerId, pairId: existing.pairId } });

  touch(existing.fromContactId);
  touch(existing.toContactId);
  return ok();
}

// --- contact methods -------------------------------------------------------

/**
 * Bounded to the column widths, so an over-long paste comes back as a field
 * error rather than a database rejection thrown out of the action. The forms
 * mirror these with `maxLength`, which stops it happening in the first place
 * without being the thing relied on — a server action is a public POST.
 */
const methodSchema = z.object({
  value: z.string().trim().min(1, "A value is required.").max(255),
  label: z.string().trim().max(96).optional(),
});

const addressSchema = z.object({
  label: z.string().trim().max(96).optional(),
  line1: z.string().trim().max(191).optional(),
  line2: z.string().trim().max(191).optional(),
  city: z.string().trim().max(120).optional(),
  region: z.string().trim().max(120).optional(),
  postalCode: z.string().trim().max(32).optional(),
  country: z.string().trim().max(120).optional(),
  notes: z.string().trim().max(5000).optional(),
  latitude: z.coerce.number().min(-90).max(90).optional(),
  longitude: z.coerce.number().min(-180).max(180).optional(),
  osmType: z.enum(["N", "W", "R"]).optional(),
  osmId: z.string().trim().regex(/^\d+$/).max(20).optional(),
});

/**
 * Phone numbers, email addresses and handles.
 *
 * `ContactMethod` and `Address` carry no `ownerId` and no `isPrivate` — they
 * exist only beneath a contact, and a phone number is not separately hideable
 * from the person it belongs to. Both facts shape every query below: ownership
 * and the privacy lock are checked on the *contact*, so an id remembered from
 * an unlocked session is not a way back into a private person's number.
 */
async function methodParent(
  ownerId: string,
  id: string,
): Promise<{ contactId: string } | null> {
  return prisma.contactMethod.findFirst({
    where: { id, contact: { ownerId, ...contactPrivacyWhere(await privacyScope()) } },
    select: { contactId: true },
  });
}

export async function createContactMethod(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Contact not found.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  // Stored exactly as typed, only trimmed. Reformatting "07700 900461" into
  // "+44 7700 900461" would guess a country nobody gave — the same lie about
  // certainty that DatePrecision exists to prevent.
  const parsed = methodSchema.safeParse({
    value: str(form, "value"),
    label: str(form, "label"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const type = await termFromForm(ownerId, form, "typeId", "CONTACT_METHOD_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  // The contact row is locked first, which is what actually serialises this.
  // A plain read inside a transaction is still a non-locking consistent read
  // under MariaDB's default isolation, so two requests adding the first method
  // for one contact would both see an empty list, both claim primary, and both
  // write sortOrder 0 — and there is no partial unique index to catch it after
  // the fact. Locking the parent is cheaper than serialising the whole
  // transaction and scopes the contention to the one contact.
  const created = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM Contact WHERE id = ${contactId} FOR UPDATE`;

    const existing = await tx.contactMethod.findMany({
      where: { contactId },
      orderBy: { sortOrder: "desc" },
      select: { sortOrder: true },
    });

    return tx.contactMethod.create({
      data: {
        contactId,
        typeId: type.id,
        value: parsed.data.value,
        label: parsed.data.label ?? null,
        // The only method there is, is the one to try first. Leaving it
        // unmarked means the header shows nothing until a button nobody knows
        // about is pressed, which reads as the number not having saved.
        isPrimary: existing.length === 0,
        sortOrder: (existing[0]?.sortOrder ?? -1) + 1,
      },
    });
  });

  touch(contactId);
  return ok({ id: created.id });
}

export async function updateContactMethod(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing method.");
  const existing = await methodParent(ownerId, id);
  if (!existing) return fail("Not found.");

  const parsed = methodSchema.safeParse({
    value: str(form, "value"),
    label: str(form, "label"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const type = await termFromForm(ownerId, form, "typeId", "CONTACT_METHOD_TYPE");
  if (!type.ok) return fail(UNKNOWN_TERM);

  await prisma.contactMethod.update({
    where: { id },
    data: { typeId: type.id, value: parsed.data.value, label: parsed.data.label ?? null },
  });

  touch(existing.contactId);
  return ok();
}

export async function deleteContactMethod(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await methodParent(ownerId, id);
  if (!existing) return fail("Not found.");
  await prisma.contactMethod.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

/**
 * Promote one method to primary, demoting whatever held it.
 *
 * Its own action rather than a checkbox on the form: as a field it is written
 * on every save, so ticking it twice leaves two rows claiming to be primary and
 * the detail page silently picks whichever sorts first. MariaDB has no partial
 * unique index to lean on, so "exactly one" is only ever as true as the
 * transaction that clears the others in the same breath.
 */
export async function setPrimaryContactMethod(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await methodParent(ownerId, id);
  if (!existing) return fail("Not found.");

  await prisma.$transaction(async (tx) => {
    await tx.contactMethod.updateMany({
      where: { contactId: existing.contactId, isPrimary: true },
      data: { isPrimary: false },
    });
    await tx.contactMethod.update({ where: { id }, data: { isPrimary: true } });

    // Promotion moves the row to the front, rather than only flagging it.
    // The list renders primary-first and the arrows step through `sortOrder`,
    // so leaving the two to disagree makes a promoted last method render at
    // the top with a down arrow that finds no greater `sortOrder` and appears
    // to do nothing. One order, and the arrows mean what they show.
    const rest = await tx.contactMethod.findMany({
      where: { contactId: existing.contactId, id: { not: id } },
      orderBy: { sortOrder: "asc" },
      select: { id: true },
    });
    await tx.contactMethod.update({ where: { id }, data: { sortOrder: 0 } });
    for (const [index, row] of rest.entries()) {
      await tx.contactMethod.update({ where: { id: row.id }, data: { sortOrder: index + 1 } });
    }
  });

  touch(existing.contactId);
  return ok();
}

export async function moveContactMethod(
  id: string,
  direction: "up" | "down",
): Promise<ActionResult> {
  const { ownerId } = await owner();
  const current = await prisma.contactMethod.findFirst({
    where: { id, contact: { ownerId, ...contactPrivacyWhere(await privacyScope()) } },
    select: { id: true, contactId: true, sortOrder: true, isPrimary: true },
  });
  if (!current) return fail("Not found.");

  // The list renders primary-first, so the primary row cannot move: swapping
  // its sortOrder leaves it exactly where it was on screen, which reads as the
  // arrow doing nothing. It is pinned by being primary; promoting another
  // method is how it stops being first.
  if (current.isPrimary) return ok();

  const neighbour = await prisma.contactMethod.findFirst({
    where: {
      contactId: current.contactId,
      isPrimary: false,
      sortOrder: direction === "up" ? { lt: current.sortOrder } : { gt: current.sortOrder },
    },
    orderBy: { sortOrder: direction === "up" ? "desc" : "asc" },
    select: { id: true, sortOrder: true },
  });
  // Already at the end — not an error, just nothing to do.
  if (!neighbour) return ok();

  await prisma.$transaction([
    prisma.contactMethod.update({ where: { id: current.id }, data: { sortOrder: neighbour.sortOrder } }),
    prisma.contactMethod.update({ where: { id: neighbour.id }, data: { sortOrder: current.sortOrder } }),
  ]);

  touch(current.contactId);
  return ok();
}

// --- addresses -------------------------------------------------------------

const ADDRESS_PARTS = ["line1", "line2", "city", "region", "postalCode", "country"] as const;

/**
 * An address with nothing in it renders as a row that is only a delete button,
 * so at least one line has to say where.
 */
/**
 * Plain values only, never Prisma's `{ set: … }` update operations, so the same
 * object serves both `create` and `update`.
 */
type AddressData = Omit<Prisma.AddressUncheckedCreateInput, "id" | "contactId">;

type AddressFields =
  | { ok: true; data: AddressData }
  | { ok: false; result: ActionResult<never> };

function addressFields(form: FormData): AddressFields {
  const parsed = addressSchema.safeParse({
    label: str(form, "label"),
    line1: str(form, "line1"),
    line2: str(form, "line2"),
    city: str(form, "city"),
    region: str(form, "region"),
    postalCode: str(form, "postalCode"),
    country: str(form, "country"),
    notes: str(form, "notes"),
    latitude: str(form, "latitude"),
    longitude: str(form, "longitude"),
    osmType: str(form, "osmType"),
    osmId: str(form, "osmId"),
  });
  if (!parsed.success) return { ok: false, result: invalid(parsed.error) };

  if (!ADDRESS_PARTS.some((part) => parsed.data[part])) {
    return { ok: false, result: fieldError("line1", "Fill in at least one line of the address.") };
  }

  // A latitude on its own is not a place — it is a point on the prime meridian.
  // Said out loud rather than silently dropped, because the person typing it
  // meant to place the address and would otherwise never learn they had not.
  const { latitude, longitude } = parsed.data;
  if ((latitude === undefined) !== (longitude === undefined)) {
    return {
      ok: false,
      result: fieldError(
        latitude === undefined ? "latitude" : "longitude",
        "Give both a latitude and a longitude, or neither.",
      ),
    };
  }

  const data: AddressData = {};
  for (const key of [...ADDRESS_PARTS, "label", "notes"] as const) {
    data[key] = parsed.data[key] ?? null;
  }

  data.latitude = latitude ?? null;
  data.longitude = longitude ?? null;
  // The OSM reference only means anything beside the coordinates it came with.
  // Kept without them it would outlive the place it described, and `mapLinkFor`
  // prefers it — so the map would open the venue the address used to be.
  const placed = latitude !== undefined;
  data.osmType = placed ? parsed.data.osmType ?? null : null;
  data.osmId =
    placed && parsed.data.osmType && parsed.data.osmId
      ? BigInt(parsed.data.osmId)
      : null;

  return { ok: true, data };
}

async function addressParent(
  ownerId: string,
  id: string,
): Promise<{ contactId: string } | null> {
  return prisma.address.findFirst({
    where: { id, contact: { ownerId, ...contactPrivacyWhere(await privacyScope()) } },
    select: { contactId: true },
  });
}

export async function createAddress(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Contact not found.");
  if (!(await ownsContact(ownerId, contactId))) return fail("Contact not found.");

  const fields = addressFields(form);
  if (!fields.ok) return fields.result;

  const created = await prisma.address.create({ data: { contactId, ...fields.data } });
  touch(contactId);
  return ok({ id: created.id });
}

export async function updateAddress(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing address.");
  const existing = await addressParent(ownerId, id);
  if (!existing) return fail("Not found.");

  const fields = addressFields(form);
  if (!fields.ok) return fields.result;

  await prisma.address.update({ where: { id }, data: fields.data });
  touch(existing.contactId);
  return ok();
}

export async function deleteAddress(id: string): Promise<ActionResult> {
  const { ownerId } = await owner();
  const existing = await addressParent(ownerId, id);
  if (!existing) return fail("Not found.");
  await prisma.address.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

/**
 * Ask the configured endpoint where an address is. Writes nothing.
 *
 * Refused outright for a private contact. The rule the AI layer already
 * follows — a line naming a private contact never leaves the machine whatever
 * the toggle says — applies here for the same reason: a home address is a
 * stronger identifier than a name, and "off by default" is not the same promise
 * as "never". Their coordinates are typed in by hand instead, which is why the
 * form offers the fields directly.
 *
 * For everyone else only the address itself is sent — the lines, the city, the
 * region, the country. Never the label, never the notes, and never the name of
 * the person who lives there.
 */
export async function lookupContactAddress(
  form: FormData,
): Promise<ActionResult<{ candidates: GeoCandidateView[] }>> {
  const { ownerId } = await owner();

  const contactId = str(form, "contactId");
  if (!contactId) return fail("Contact not found.");

  // Owner-scoped and lock-checked in one query, exactly as every other write
  // here is: an id remembered from an unlocked session is not a way back in.
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, ownerId, ...contactPrivacyWhere(await privacyScope()) },
    select: { isPrivate: true },
  });
  if (!contact) return fail("Contact not found.");
  if (contact.isPrivate) {
    return fail(
      "This person is private, so their address is never sent anywhere. Fill in the coordinates by hand to place it.",
    );
  }

  const query = str(form, "query");
  if (!query) return fail("Fill in the address first, then look it up.");

  const { searchPlaces, LOOKUP_MESSAGES } = await import("@/server/geo/lookup");
  // Whether this came from a pause in typing rather than the button. Claimed by
  // the caller and re-checked in `searchPlaces` against the settings, never
  // trusted: a posted flag cannot grant what an endpoint's operator forbids.
  const outcome = await searchPlaces(query, { interactive: bool(form, "interactive") });
  if (!outcome.ok) return fail(LOOKUP_MESSAGES[outcome.reason]);

  const { toCandidateView } = await import("@/server/geo/providers");
  return ok({ candidates: outcome.candidates.map(toCandidateView) });
}

// --- helpers ---------------------------------------------------------------

/**
 * Write both halves of a relationship, sharing one `pairId`.
 *
 * "Bob is Alice's colleague" also records "Alice is Bob's colleague", so the
 * two rows are created together and removed together — `deleteMany({ pairId })`
 * is what unlinking runs. Extracted because two callers now write a pair, and
 * a second hand-rolled copy is how the reciprocal half goes missing on one path
 * and not the other.
 *
 * A type with no configured inverse falls back to itself, which is right for
 * the symmetric words and is the pre-existing behaviour of this taxonomy.
 */
async function writeRelationshipPair(
  tx: Prisma.TransactionClient,
  {
    ownerId,
    fromContactId,
    toContactId,
    type,
    notes,
  }: {
    ownerId: string;
    fromContactId: string;
    toContactId: string;
    type: { id: string; inverseTermId: string | null };
    notes: string | null;
  },
): Promise<void> {
  const pairId = randomBytes(8).toString("hex");
  const inverseTypeId = type.inverseTermId ?? type.id;

  await tx.relationship.upsert({
    where: {
      fromContactId_toContactId_typeId: { fromContactId, toContactId, typeId: type.id },
    },
    create: { ownerId, fromContactId, toContactId, typeId: type.id, pairId, notes },
    update: { pairId, notes },
  });
  await tx.relationship.upsert({
    where: {
      fromContactId_toContactId_typeId: {
        fromContactId: toContactId,
        toContactId: fromContactId,
        typeId: inverseTypeId,
      },
    },
    create: {
      ownerId,
      fromContactId: toContactId,
      toContactId: fromContactId,
      typeId: inverseTypeId,
      pairId,
      notes,
    },
    update: { pairId, notes },
  });
}

/** Thrown to roll a promotion back when another request claimed the entry first. */
class AlreadyPromoted extends Error {}


/**
 * The `isPrivate` value an edit is allowed to write.
 *
 * Flipping the marker while the lock is closed would make the row vanish with
 * no way back to it — the same reason `setPrivate` refuses — so an edit that
 * tries is rejected rather than quietly dropped. Leaving it where it already is
 * always passes, so fixing a typo on a visible row never asks for the PIN.
 */
async function privacyMarker(
  form: FormData,
  current: boolean,
): Promise<{ ok: true; isPrivate: boolean } | { ok: false; error: string }> {
  const wanted = bool(form, "isPrivate");
  if (wanted === current) return { ok: true, isPrivate: current };

  const scope = await privacyScope();
  if (scope.enabled && !scope.unlocked) {
    return { ok: false, error: "Unlock privacy before changing this." };
  }
  return { ok: true, isPrivate: wanted };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.round(value)));
}

function recurrenceOf(value?: string): "NONE" | "ANNUAL" | "MONTHLY" {
  return value === "NONE" || value === "MONTHLY" ? value : "ANNUAL";
}

function priorityOf(value?: string): "LOW" | "NORMAL" | "HIGH" {
  return value === "LOW" || value === "HIGH" ? value : "NORMAL";
}

function giftStatusOf(value?: string): "IDEA" | "RESERVED" | "PURCHASED" | "GIVEN" {
  return value === "RESERVED" || value === "PURCHASED" || value === "GIVEN" ? value : "IDEA";
}

function debtDirectionOf(value?: string): "THEY_OWE_ME" | "I_OWE_THEM" {
  return value === "I_OWE_THEM" ? "I_OWE_THEM" : "THEY_OWE_ME";
}

function reminderPolicy(
  form: FormData,
): { ok: true; value: number[] | null } | { ok: false; error: string } {
  try {
    return {
      ok: true,
      value: parseReminderDays(str(form, "reminderMode"), str(form, "reminderDaysBefore")),
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Invalid reminder policy." };
  }
}
