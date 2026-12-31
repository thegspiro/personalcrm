"use server";

import { revalidatePath } from "next/cache";
import { prisma } from "@/server/db/client";
import { transact } from "@/server/db/transaction";
import {
  participantsOf,
  recomputeContactActivity,
  resequenceDateEntries,
} from "@/server/services/contact-activity";
import {
  customFieldFailure,
  deleteCustomFieldValues,
  saveCustomFieldValuesOrThrow,
} from "@/server/services/custom-field-values";
import { findTermBySlug } from "@/server/taxonomy/queries";
import { requireUnlocked } from "@/server/privacy/lock";
import { resolveLocation } from "@/server/services/locations";
import {
  PlanAlreadyClosedError,
  claimPlanForDate,
  closePlanAsInteraction,
} from "@/server/services/plans";
import { firstLoggedDay, followFirstDate } from "@/server/services/first-date";
import { sweepWithheldInteractionNotes } from "@/server/services/associates";
import { readLoveLanguages } from "@/lib/love-languages";
import { calendarDateInTz, plainDateFromDb, plainDateKey, plainDateToDb } from "@/lib/dates";
import { resolveEndsOn } from "@/lib/interaction-span";
import { profileLinksSchema, type ProfileLink } from "@/lib/profile-links";
import {
  type ActionResult,
  bool,
  fail,
  fieldError,
  instant,
  num,
  ok,
  owner,
  plainDate,
  str,
  termFromForm,
  UNKNOWN_TERM,
} from "./helpers";

/**
 * The dating layer.
 *
 * The rule that governs everything here: **a date is an interaction**. Each one
 * writes an Interaction (so it lands in the unified timeline beside every other
 * kind of contact) plus a DateEntry for the date-specific fields, then runs the
 * two Phase 2 services:
 *
 *   recomputeContactActivity — logging a date you forgot from two months ago
 *     must not read as "spoke today", which would clear them off the overdue
 *     list.
 *   resequenceDateEntries — `sequence` means "nth date with this person", so
 *     remembering a missed one renumbers the rest by when they happened rather
 *     than appending it as the newest.
 */

function touch(contactId: string) {
  revalidatePath("/");
  revalidatePath("/dating");
  revalidatePath("/dating/compare");
  revalidatePath("/dating/patterns");
  revalidatePath("/ideas");
  revalidatePath("/timeline");
  revalidatePath(`/people/${contactId}`);
}

async function assertOwned(ownerId: string, contactId: string): Promise<boolean> {
  return Boolean(
    await prisma.contact.findFirst({ where: { id: contactId, ownerId }, select: { id: true } }),
  );
}

/**
 * Server actions are public POST endpoints, so each dating write re-checks the
 * lock. Gating only the page would leave the lock bypassable by anyone holding
 * the session cookie.
 */
async function guard(): Promise<string | null> {
  const state = await requireUnlocked();
  return state.ok ? null : state.error;
}

/**
 * The profile links field, which arrives as one JSON string from the editor.
 *
 * A bad URL is refused rather than dropped. The links render as anchors, so
 * silently discarding a `javascript:` one would leave the user believing they
 * had saved a link — and silently discarding a mistyped one would lose it.
 */
function parseProfileLinks(
  raw: string | undefined,
): { ok: true; links: ProfileLink[] } | { ok: false; failure: ActionResult } {
  if (!raw) return { ok: true, links: [] };

  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, failure: fail("Those links could not be read.") };
  }

  const parsed = profileLinksSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      failure: fieldError(
        "profileLinks",
        "Every link needs a label and an address starting http:// or https://.",
      ),
    };
  }
  return { ok: true, links: parsed.data };
}

// --- profile ---------------------------------------------------------------

export async function upsertRomanticProfile(form: FormData): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Missing contact.");
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  const stage = await termFromForm(ownerId, form, "stageId", "DATING_STAGE");
  const source = await termFromForm(ownerId, form, "sourceId", "MEETING_SOURCE");
  if (!stage.ok || !source.ok) return fail(UNKNOWN_TERM);

  const height = num(form, "heightCm");
  const distance = num(form, "distanceKm");
  const birthYear = num(form, "birthYear");
  const rating = num(form, "overallRating");
  const chemistry = num(form, "chemistryScore");
  // Both of these are JSON columns whose control the form may or may not carry,
  // so presence decides whether they are written at all — the same rule
  // `planReminderPatch` applies for a plan's reminder policy, and for the same
  // reason: read by value instead, any submission from a form without the
  // control would land as "none" and quietly clear a stored answer.
  const loveLanguagesPatch = form.has("loveLanguagesPresent")
    ? readLoveLanguages(
        form.getAll("loveLanguages").filter((v): v is string => typeof v === "string"),
      )
    : undefined;

  let profileLinksPatch: ProfileLink[] | undefined;
  if (form.has("profileLinksPresent")) {
    const parsed = parseProfileLinks(str(form, "profileLinks"));
    if (!parsed.ok) return parsed.failure;
    profileLinksPatch = parsed.links;
  }

  try {
    await prisma.$transaction(async (tx) => {
    // Filling in a dating profile implies they belong in the pipeline.
    await tx.contact.update({ where: { id: contactId }, data: { isRomantic: true } });
    await tx.romanticProfile.upsert({
      where: { contactId },
      create: { ownerId, contactId },
      update: {},
    });
    await tx.romanticProfile.update({
      where: { contactId },
      data: {
        stageId: stage.id,
        sourceId: source.id,
        sourceDetail: str(form, "sourceDetail") ?? null,
        matchedOn: plainDate(form, "matchedOn") ?? null,
        firstDateOn: plainDate(form, "firstDateOn") ?? null,
        birthYear: birthYear && birthYear > 1900 ? Math.round(birthYear) : null,
        heightCm: height && height > 0 ? Math.round(height) : null,
        distanceKm: distance && distance >= 0 ? Math.round(distance) : null,
        livingSituation: str(form, "livingSituation") ?? null,
        relationshipStyle: str(form, "relationshipStyle") ?? null,
        wantsKids: kidsPreferenceOf(str(form, "wantsKids")),
        hasKids: form.has("hasKids") ? bool(form, "hasKids") : null,
        religion: str(form, "religion") ?? null,
        politics: str(form, "politics") ?? null,
        smoking: str(form, "smoking") ?? null,
        drinking: str(form, "drinking") ?? null,
        // `undefined` is Prisma for "leave the column alone", which is right
        // when the form did not ask and wrong when it did: writing it for an
        // empty list — as this used to, unconditionally — made a stored answer
        // impossible to clear once given.
        loveLanguages: loveLanguagesPatch,
        profileLinks: profileLinksPatch,
        mbti: str(form, "mbti") ?? null,
        enneagram: str(form, "enneagram") ?? null,
        exclusive: bool(form, "exclusive"),
        overallRating: clampRating(rating),
        chemistryScore: clampRating(chemistry),
        privateNotes: str(form, "privateNotes") ?? null,
      },
    });

    // Keyed by contactId: a romantic profile is one-per-contact, so that is
    // the stable id for its custom field values.
    await saveCustomFieldValuesOrThrow(tx, ownerId, "ROMANTIC", contactId, form);
  });
  } catch (error) {
    const failure = customFieldFailure(error);
    if (failure) return failure;
    throw error;
  }

  touch(contactId);
  return ok();
}

export async function setDatingStage(contactId: string, stageId: string | null): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  if (stageId) {
    const term = await prisma.taxonomyTerm.findFirst({
      where: { id: stageId, ownerId, kind: "DATING_STAGE" },
      select: { id: true },
    });
    if (!term) return fail("Unknown stage.");
  }

  await prisma.$transaction(async (tx) => {
    await tx.contact.update({ where: { id: contactId }, data: { isRomantic: true } });
    await tx.romanticProfile.upsert({
      where: { contactId },
      create: { ownerId, contactId, stageId },
      update: { stageId },
    });
  });

  touch(contactId);
  return ok();
}

/**
 * Wrap something up: the factual reason and the reflection are stored
 * separately, because collapsing them makes both worse.
 */
export async function endRelationship(form: FormData): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId, timezone } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Missing contact.");
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  const endedStage = await findTermBySlug(ownerId, "DATING_STAGE", "ended");

  await prisma.$transaction(async (tx) => {
    await tx.romanticProfile.upsert({
      where: { contactId },
      create: { ownerId, contactId },
      update: {},
    });
    await tx.romanticProfile.update({
      where: { contactId },
      data: {
        // Today where the account is. A bare `new Date()` lands on the UTC day,
        // which in the evening is tomorrow.
        endedOn:
          plainDate(form, "endedOn") ?? plainDateToDb(calendarDateInTz(new Date(), timezone)),
        endedReason: str(form, "endedReason") ?? null,
        retrospective: str(form, "retrospective") ?? null,
        exclusive: false,
        ...(endedStage ? { stageId: endedStage.id } : {}),
      },
    });
  });

  touch(contactId);
  return ok();
}

/**
 * Put someone into the pipeline without opening the full edit form.
 *
 * The mirror of `convertToFriend`, and deliberately as narrow: it sets the one
 * flag the pipeline reads and creates nothing else. Someone re-flagged after a
 * conversion gets their profile, dates and flags back, because a status change
 * never destroyed them in the first place.
 *
 * It goes through the dating guard rather than `patchContact` so a closed lock
 * refuses it. `patchContact` checks ownership only, which is right for a
 * favourite and wrong for the flag that decides whether a page renders
 * someone's private notes.
 *
 * Archived people are refused here, not only hidden from the menu.
 * `fetchRomanticContacts` leaves them out of the pipeline, so setting the flag
 * on one reports a success nobody can see; and a menu that is absent on render
 * is no guarantee, because a second tab archiving them, or a form left open,
 * still reaches this endpoint.
 */
export async function markAsRomantic(contactId: string): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  const contact = await prisma.contact.findFirst({
    where: { id: contactId, ownerId },
    select: { isArchived: true },
  });
  if (!contact) return fail("Contact not found.");
  // Says what to do rather than "not found", which would be a lie: they exist,
  // they are just somewhere the pipeline does not look.
  if (contact.isArchived) return fail("Restore them first — the pipeline leaves archived people out.");

  await prisma.contact.update({ where: { id: contactId }, data: { isRomantic: true } });

  touch(contactId);
  return ok();
}

/**
 * Drop the romantic layer but keep everything logged.
 *
 * Nothing is destroyed by a status change: the profile, every date, every flag
 * and every note survive, so re-flagging them later restores the history. Only
 * `isRomantic` changes, which is what the pipeline filters on.
 */
export async function convertToFriend(contactId: string): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  await prisma.contact.update({ where: { id: contactId }, data: { isRomantic: false } });

  touch(contactId);
  return ok();
}

// --- dates -----------------------------------------------------------------

export async function createDateEntry(form: FormData): Promise<ActionResult<{ id: string }>> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId, timezone } = await owner();
  const contactId = str(form, "contactId");
  if (!contactId) return fail("Missing contact.");
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  const occurredAt = instant(form, "occurredAt", timezone) ?? new Date();
  const ends = resolveEndsOn(str(form, "endsOn"), occurredAt, timezone);
  if (!ends.ok) return fail(ends.error);
  const dateType = await findTermBySlug(ownerId, "INTERACTION_TYPE", "date");
  const cost = num(form, "cost");
  const venue = str(form, "venue");
  const rating = clampRating(num(form, "rating"));
  const wouldDoAgain = str(form, "wouldDoAgain");
  if (wouldDoAgain && wouldDoAgain !== "true" && wouldDoAgain !== "false") {
    return fail("Choose yes or no for the post-date reflection.");
  }
  const activity = await termFromForm(ownerId, form, "activityTypeId", "DATE_ACTIVITY_TYPE");
  if (!activity.ok) return fail(UNKNOWN_TERM);

  let entry: { id: string };
  try {
    entry = await transact(async (tx) => {
    const planId = str(form, "planId");
    if (planId) await claimPlanForDate(tx, { ownerId, planId, contactId, occurredAt });
    await ensureProfileTx(tx, ownerId, contactId);
    // The city the form already carries goes to the place too, not only onto
    // the DateEntry. Without it a place first seen by logging a date was born
    // with a name and nothing else — no locality, so nothing could ever measure
    // or map it. Blank never overwrites, so this cannot clear a city typed on
    // the place's own page.
    const place = await resolveLocation(tx, ownerId, venue, { city: str(form, "city") });

    const interaction = await tx.interaction.create({
      data: {
        ownerId,
        typeId: dateType?.id ?? null,
        occurredAt,
        endsOn: ends.endsOn ? plainDateToDb(ends.endsOn) : null,
        title: venue ? `Date — ${venue}` : "Date",
        notes: str(form, "notes") ?? null,
        location: venue ?? null,
        locationId: place?.id ?? null,
        // A rating maps onto the shared sentiment scale so dates read
        // consistently alongside everything else in the timeline.
        sentiment: rating === null ? null : rating >= 4 ? 2 : rating >= 3 ? 1 : 0,
        isPrivate: bool(form, "isPrivate"),
        // Outlives the DateEntry below, which goes when the contact does.
        wasDate: true,
        participants: { create: [{ contactId }] },
      },
    });

    const firstDayBefore = await firstLoggedDay(tx, contactId, timezone);
    const created = await tx.dateEntry.create({
      data: {
        ownerId,
        contactId,
        interactionId: interaction.id,
        activityTypeId: activity.id,
        venue: venue ?? null,
        city: str(form, "city") ?? null,
        whoPaid: whoPaidOf(str(form, "whoPaid")),
        costCents: cost === undefined ? null : Math.round(cost * 100),
        rating,
        chemistry: clampRating(num(form, "chemistry")),
        conversationQuality: clampRating(num(form, "conversationQuality")),
        notes: str(form, "notes") ?? null,
        wouldDoAgain: wouldDoAgain === undefined ? null : wouldDoAgain === "true",
        nextTimeNotes: str(form, "nextTimeNotes") ?? null,
      },
    });

    // Logging the date closes the plan it came from, pointing at the
    // interaction so "we did this on the 4th" survives. The scoping lives in
    // the service, which `completePlan` shares.
    if (planId) {
      await closePlanAsInteraction(tx, {
        ownerId,
        planId,
        contactId,
        interactionId: interaction.id,
        occurredAt,
      });
    }

    // Order matters only in that both must run: the first keeps the cadence
    // honest when this date is backdated, the second renumbers if it landed
    // between two existing ones.
    await recomputeContactActivity(tx, [contactId]);
    await resequenceDateEntries(tx, contactId);

    await saveCustomFieldValuesOrThrow(tx, ownerId, "DATE_ENTRY", created.id, form);
    // The first date doubles as the profile's firstDateOn unless one was typed.
    await followFirstDate(tx, contactId, timezone, firstDayBefore);
    return created;
    });
  } catch (error) {
    if (error instanceof PlanAlreadyClosedError) {
      return fail("That plan is already finished, so no second date was added.");
    }
    const failure = customFieldFailure(error);
    if (failure) return failure;
    throw error;
  }

  touch(contactId);
  return ok({ id: entry.id });
}

export async function updateDateEntry(form: FormData): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId, timezone } = await owner();
  const id = str(form, "id");
  if (!id) return fail("Missing date.");

  const existing = await prisma.dateEntry.findFirst({
    where: { id, ownerId },
    select: {
      id: true,
      contactId: true,
      interactionId: true,
      interaction: { select: { occurredAt: true, endsOn: true } },
    },
  });
  if (!existing) return fail("Not found.");

  const occurredAt = instant(form, "occurredAt", timezone, existing.interaction.occurredAt);
  // Checked against the start this save leaves behind, and kept when the form
  // does not carry the field — the same two rules as `updateInteraction`.
  const ends = resolveEndsOn(
    form.has("endsOn")
      ? str(form, "endsOn")
      : existing.interaction.endsOn
        ? plainDateKey(plainDateFromDb(existing.interaction.endsOn))
        : undefined,
    occurredAt ?? existing.interaction.occurredAt,
    timezone,
  );
  if (!ends.ok) return fail(ends.error);
  const cost = num(form, "cost");
  const venue = str(form, "venue");
  const rating = clampRating(num(form, "rating"));
  const wouldDoAgain = str(form, "wouldDoAgain");
  if (wouldDoAgain && wouldDoAgain !== "true" && wouldDoAgain !== "false") {
    return fail("Choose yes or no for the post-date reflection.");
  }
  const activity = await termFromForm(ownerId, form, "activityTypeId", "DATE_ACTIVITY_TYPE");
  if (!activity.ok) return fail(UNKNOWN_TERM);

  try {
    await transact(async (tx) => {
    const place = await resolveLocation(tx, ownerId, venue, { city: str(form, "city") });
    const firstDayBefore = await firstLoggedDay(tx, existing.contactId, timezone);
    await tx.dateEntry.update({
      where: { id },
      data: {
        activityTypeId: activity.id,
        venue: venue ?? null,
        city: str(form, "city") ?? null,
        whoPaid: whoPaidOf(str(form, "whoPaid")),
        costCents: cost === undefined ? null : Math.round(cost * 100),
        rating,
        chemistry: clampRating(num(form, "chemistry")),
        conversationQuality: clampRating(num(form, "conversationQuality")),
        notes: str(form, "notes") ?? null,
        wouldDoAgain: wouldDoAgain === undefined ? null : wouldDoAgain === "true",
        nextTimeNotes: str(form, "nextTimeNotes") ?? null,
      },
    });

    await tx.interaction.update({
      where: { id: existing.interactionId },
      data: {
        ...(occurredAt ? { occurredAt } : {}),
        endsOn: ends.endsOn ? plainDateToDb(ends.endsOn) : null,
        title: venue ? `Date — ${venue}` : "Date",
        notes: str(form, "notes") ?? null,
        location: venue ?? null,
        locationId: place?.id ?? null,
        sentiment: rating === null ? null : rating >= 4 ? 2 : rating >= 3 ? 1 : 0,
        // Safe to write here where it is not on a fact or a debt: `guard()`
        // has already established the lock is open, so a row cannot be hidden
        // from a session that would then have no way back to it.
        isPrivate: bool(form, "isPrivate"),
      },
    });

    // Moving a date in time, or changing when it ends, can change both which
    // date it was and whether it is still the most recent contact — for
    // everyone on the interaction, not only the person it is a date with. The
    // timeline's edit sheet can add people to the same interaction, and they
    // would otherwise keep a last contact counted from the old end.
    const participants = await participantsOf(tx, [existing.interactionId]);
    await recomputeContactActivity(tx, [...new Set([existing.contactId, ...participants])]);
    await resequenceDateEntries(tx, existing.contactId);
    await followFirstDate(tx, existing.contactId, timezone, firstDayBefore);

    // The edit form renders these too, so without this every correction to a
    // custom field was submitted, reported as saved, and discarded.
    await saveCustomFieldValuesOrThrow(tx, ownerId, "DATE_ENTRY", existing.id, form);
  });
  } catch (error) {
    const failure = customFieldFailure(error);
    if (failure) return failure;
    throw error;
  }

  touch(existing.contactId);
  return ok();
}

export async function deleteDateEntry(id: string): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId, timezone } = await owner();
  const existing = await prisma.dateEntry.findFirst({
    where: { id, ownerId },
    select: { contactId: true, interactionId: true },
  });
  if (!existing) return fail("Not found.");

  let affected: string[] = [existing.contactId];
  await prisma.$transaction(async (tx) => {
    // Delete through the interaction; the DateEntry cascades from it, so the
    // pair can never be left half-removed. Custom field values do not cascade
    // — entityId is a plain string — so they are swept explicitly.
    await deleteCustomFieldValues(tx, ownerId, [
      { entity: "INTERACTION", entityIds: [existing.interactionId] },
      { entity: "DATE_ENTRY", entityIds: [id] },
    ]);
    // The same sweep `deleteInteraction` makes, for the same reason: a note
    // heard on a date the lock would hide must not outlive what hid it.
    await sweepWithheldInteractionNotes(tx, ownerId, [existing.interactionId]);
    // Read before the delete: the participant rows cascade with the
    // interaction, and afterwards there is nobody left to ask. The timeline's
    // edit sheet can add people to a date's interaction, and one of them left
    // out here kept a last contact from an evening that no longer exists —
    // and so a reminder counted from it — until some unrelated save.
    const participants = await participantsOf(tx, [existing.interactionId]);
    affected = [...new Set([existing.contactId, ...participants])];
    const firstDayBefore = await firstLoggedDay(tx, existing.contactId, timezone);
    await tx.interaction.delete({ where: { id: existing.interactionId } });
    await recomputeContactActivity(tx, affected);
    await resequenceDateEntries(tx, existing.contactId);
    await followFirstDate(tx, existing.contactId, timezone, firstDayBefore);
  });

  for (const contactId of affected) touch(contactId);
  return ok();
}

// --- flags -----------------------------------------------------------------

export async function createFlag(form: FormData): Promise<ActionResult<{ id: string }>> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  const contactId = str(form, "contactId");
  const text = str(form, "text");
  if (!contactId || !text) return fail("Write what you noticed.");
  if (!(await assertOwned(ownerId, contactId))) return fail("Contact not found.");

  const severity = num(form, "severity") ?? 2;
  const created = await prisma.flag.create({
    data: {
      ownerId,
      contactId,
      kind: flagKindOf(str(form, "kind")),
      text,
      severity: Math.max(1, Math.min(3, Math.round(severity))),
      noticedOn: plainDate(form, "noticedOn") ?? null,
    },
  });

  touch(contactId);
  return ok({ id: created.id });
}

export async function updateFlag(form: FormData): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  const id = str(form, "id");
  const text = str(form, "text");
  if (!id || !text) return fail("Write what you noticed.");

  const existing = await prisma.flag.findFirst({
    where: { id, ownerId },
    select: { contactId: true, severity: true },
  });
  if (!existing) return fail("Not found.");

  const severity = num(form, "severity") ?? existing.severity;
  await prisma.flag.update({
    where: { id },
    data: {
      // Green and red are not two spellings of the same note: a second look at
      // something you filed as a red flag may well move it, and re-typing it
      // as a green one is the whole point of being able to edit it.
      kind: flagKindOf(str(form, "kind")),
      text,
      severity: Math.max(1, Math.min(3, Math.round(severity))),
      noticedOn: plainDate(form, "noticedOn") ?? null,
    },
  });

  touch(existing.contactId);
  return ok();
}

export async function deleteFlag(id: string): Promise<ActionResult> {
  const blocked = await guard();
  if (blocked) return fail(blocked);

  const { ownerId } = await owner();
  const existing = await prisma.flag.findFirst({
    where: { id, ownerId },
    select: { contactId: true },
  });
  if (!existing) return fail("Not found.");

  await prisma.flag.delete({ where: { id } });
  touch(existing.contactId);
  return ok();
}

// --- helpers ---------------------------------------------------------------

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function ensureProfileTx(tx: Tx, ownerId: string, contactId: string) {
  await tx.contact.update({ where: { id: contactId }, data: { isRomantic: true } });
  await tx.romanticProfile.upsert({
    where: { contactId },
    create: { ownerId, contactId },
    update: {},
  });
}

function clampRating(value: number | undefined): number | null {
  if (value === undefined || !Number.isFinite(value)) return null;
  return Math.max(1, Math.min(5, Math.round(value)));
}

function whoPaidOf(value?: string): "UNSPECIFIED" | "ME" | "THEM" | "SPLIT" {
  return value === "ME" || value === "THEM" || value === "SPLIT" ? value : "UNSPECIFIED";
}

function flagKindOf(value?: string): "GREEN" | "RED" | "DEALBREAKER" {
  return value === "RED" || value === "DEALBREAKER" ? value : "GREEN";
}

function kidsPreferenceOf(
  value?: string,
): "UNKNOWN" | "WANTS" | "DOES_NOT_WANT" | "OPEN" | "HAS_AND_DONE" {
  const allowed = ["WANTS", "DOES_NOT_WANT", "OPEN", "HAS_AND_DONE"] as const;
  return (allowed as readonly string[]).includes(value ?? "")
    ? (value as (typeof allowed)[number])
    : "UNKNOWN";
}
