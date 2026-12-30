import { Prisma } from "@prisma/client";
import { computeNextTouchAt } from "@/lib/cadence";
import { endOfDayInTz, plainDateFromDb } from "@/lib/dates";
import { lastContactInstant, spanContactInstant } from "@/lib/interaction-span";

type Tx = Prisma.TransactionClient;

/**
 * Maintains the denormalised activity fields on Contact.
 *
 * This is the only place `lastInteractionAt` and `nextTouchAt` are written, and
 * it always derives them from the full interaction history rather than from
 * whichever row was just touched. That distinction is the whole point:
 *
 *   Logging a coffee you had three months ago must NOT make it look like you
 *   spoke today. Setting `lastInteractionAt = newInteraction.occurredAt` would
 *   do exactly that, and would quietly clear the person off your overdue list.
 *
 * Deleting the most recent interaction has the mirror-image problem — the field
 * has to fall back to the one before it, not stay stale.
 *
 * Future-dated interactions (a dinner you have planned) are excluded: they are
 * something you are going to do, not something you have done.
 *
 * An interaction with an end day (`Interaction.endsOn` — a trip) counts from
 * that day in the owner's timezone (noon of it — see `spanContactInstant`), and does so from the moment it
 * has *started*: while you are away with someone the clock is not running, and
 * it starts when you part. One that has not started is excluded like any other
 * future interaction, end date and all. Nothing here runs when a start arrives
 * on its own, which is what `refreshStartedInteractions` and
 * `refreshStartedSpans` are for.
 */
export async function recomputeContactActivity(
  tx: Tx,
  contactIds: string[],
  now: Date = new Date(),
): Promise<void> {
  const ids = [...new Set(contactIds.filter(Boolean))];
  if (ids.length === 0) return;

  const contacts = await tx.contact.findMany({
    where: { id: { in: ids } },
    select: {
      id: true,
      ownerId: true,
      cadenceDays: true,
      isPartner: true,
      snoozedUntil: true,
      createdAt: true,
      lastInteractionAt: true,
      nextTouchAt: true,
    },
  });

  // MAX(occurredAt) per contact in one grouped query. Prisma's groupBy cannot
  // aggregate across the join to Interaction, so this drops to SQL rather than
  // pulling every interaction into memory to reduce it here.
  //
  // MAX(endsOn) rides along over the same rows — the ones that have started.
  // The two maxima are combined in `lastContactInstant`, in the owner's
  // timezone, because an end day is a calendar day and only becomes an instant
  // once a zone is named; SQL has no account timezone to name.
  const maxRows = await tx.$queryRaw<
    Array<{ contactId: string; lastAt: Date | null; lastEndsOn: Date | null }>
  >`
    SELECT ip.contactId AS contactId, MAX(i.occurredAt) AS lastAt, MAX(i.endsOn) AS lastEndsOn
    FROM InteractionParticipant ip
    JOIN Interaction i ON i.id = ip.interactionId
    WHERE ip.contactId IN (${Prisma.join(ids)})
      AND i.occurredAt <= ${now}
    GROUP BY ip.contactId
  `;

  const timezones = await ownerTimezones(tx, maxRows.some((row) => row.lastEndsOn)
    ? contacts.map((contact) => contact.ownerId)
    : []);
  const ownerOf = new Map(contacts.map((contact) => [contact.id, contact.ownerId]));

  const lastByContact = new Map<string, Date>();
  for (const row of maxRows) {
    const last = lastContactInstant(
      row.lastAt ? new Date(row.lastAt) : null,
      row.lastEndsOn ? plainDateFromDb(new Date(row.lastEndsOn)) : null,
      timezones.get(ownerOf.get(row.contactId) ?? "") ?? FALLBACK_TIMEZONE,
    );
    if (last) lastByContact.set(row.contactId, last);
  }

  for (const contact of contacts) {
    const lastInteractionAt = lastByContact.get(contact.id) ?? null;
    const nextTouchAt = computeNextTouchAt({
      // A partner is never due. Ignored here
      // rather than cleared, because every overdue list, count and reminder
      // reads `nextTouchAt`, and the cadence is there to come back to if they
      // stop being your partner.
      cadenceDays: contact.isPartner ? null : contact.cadenceDays,
      lastInteractionAt,
      snoozedUntil: contact.snoozedUntil,
      createdAt: contact.createdAt,
    });

    // Skip the write when nothing moved — backdating an old interaction leaves
    // most contacts untouched, and this keeps that a no-op.
    if (
      sameInstant(contact.lastInteractionAt, lastInteractionAt) &&
      sameInstant(contact.nextTouchAt, nextTouchAt)
    ) {
      continue;
    }

    await tx.contact.update({
      where: { id: contact.id },
      data: { lastInteractionAt, nextTouchAt },
    });
  }
}

/**
 * The zone an account with no preferences row is given when one is created —
 * see `getUserContext`. Only reached for an account that has never loaded a
 * page, which has no interactions to end on any day.
 */
const FALLBACK_TIMEZONE = process.env.TZ || "America/New_York";

/** Each owner's timezone, for turning an end day into the instant it closes. */
async function ownerTimezones(tx: Tx, ownerIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(ownerIds)];
  if (ids.length === 0) return new Map();
  const rows = await tx.userPreference.findMany({
    where: { userId: { in: ids } },
    select: { userId: true, timezone: true },
  });
  return new Map(rows.map((row) => [row.userId, row.timezone]));
}

/**
 * Bring contacts up to date with an interaction whose time has come since
 * their activity was last worked out.
 *
 * `recomputeContactActivity` leaves out anything still in the future when it
 * runs, and it runs when something is written. Nothing is written when the
 * moment arrives, so a lunch logged the day before never counted at all: the
 * person stayed on the overdue list after it, until some unrelated save
 * recomputed them. Quick add did the same to anything logged before noon.
 *
 * Found by what is stale, not by a time window, so rows stranded before this
 * existed are picked up on the first pass, and a pass that is missed or run
 * twice changes nothing. A stored last contact is never earlier than the
 * newest start that has passed, so every contact found here is wrong and none
 * is found again once recomputed.
 *
 * Starts only. A trip beginning while an earlier one still counts is not
 * visible from its start, which is why `refreshStartedSpans` compares ends.
 *
 * Called from the hourly scheduler; returns how many contacts were stale.
 */
export async function refreshStartedInteractions(tx: Tx, now: Date = new Date()): Promise<number> {
  const stale = await tx.$queryRaw<Array<{ contactId: string }>>`
    SELECT DISTINCT ip.contactId AS contactId
    FROM Interaction i
    JOIN InteractionParticipant ip ON ip.interactionId = i.id
    JOIN Contact c ON c.id = ip.contactId
    WHERE i.occurredAt <= ${now}
      AND (c.lastInteractionAt IS NULL OR c.lastInteractionAt < i.occurredAt)
  `;
  await recomputeContactActivity(tx, stale.map((row) => row.contactId), now);
  return stale.length;
}

/**
 * Bring contacts up to date with an end-dated interaction that has started
 * since their activity was last worked out.
 *
 * `recomputeContactActivity` runs when something is written. A trip logged
 * ahead of time is excluded then — it has not started — and nothing is written
 * on the morning it does, so without this the cadence would go on counting
 * from before the trip until some unrelated save happened to recompute it:
 * someone you are away with would sit on the overdue list for the whole week.
 *
 * Found by what is stale rather than by a time window, so a pass that is
 * missed, late or run twice changes nothing: a contact qualifies while their
 * stored last contact is earlier than what a started span now makes it, and
 * stops qualifying the moment the recompute moves it there.
 *
 * Compared against the span's *end*, not its start. Comparing against the
 * start missed a trip that begins while an earlier one is still counted: the
 * stored last contact is the first trip's end, which is already later than the
 * second trip's start, so the second was never picked up and the reminder came
 * due in the middle of it.
 *
 * The end only becomes an instant in the owner's timezone, which SQL does not
 * have, so the query is a deliberately loose prefilter — two days covers every
 * zone's reading of a calendar day — and the exact comparison is made here.
 *
 * It also repairs what an earlier rule left behind. An end day used to count
 * as its last millisecond rather than its noon, and a contact stored that way
 * is not "earlier than" anything, so the check above passes it by and its
 * reminder stays wherever the old arithmetic put it — a day late when the
 * cadence crosses a spring-forward. A stored last contact sitting on exactly
 * that millisecond is recomputed, but only while its reminder is more than
 * `LEGACY_REPAIR_MARGIN_MS` off: a reminder's delivery key is the full
 * `nextTouchAt` timestamp, so moving one that is due, or already sent, would
 * send it a second time. Being a day late is the smaller harm of the two.
 *
 * Called from the hourly scheduler; returns how many contacts were stale.
 */
export async function refreshStartedSpans(tx: Tx, now: Date = new Date()): Promise<number> {
  const candidates = await tx.$queryRaw<
    Array<{
      contactId: string;
      ownerId: string;
      lastInteractionAt: Date | null;
      nextTouchAt: Date | null;
      endsOn: Date;
    }>
  >`
    SELECT ip.contactId AS contactId, c.ownerId AS ownerId,
           c.lastInteractionAt AS lastInteractionAt, c.nextTouchAt AS nextTouchAt,
           MAX(i.endsOn) AS endsOn
    FROM Interaction i
    JOIN InteractionParticipant ip ON ip.interactionId = i.id
    JOIN Contact c ON c.id = ip.contactId
    WHERE i.endsOn IS NOT NULL
      AND i.occurredAt <= ${now}
      AND (c.lastInteractionAt IS NULL
           OR c.lastInteractionAt < DATE_ADD(i.endsOn, INTERVAL 2 DAY))
    GROUP BY ip.contactId, c.ownerId, c.lastInteractionAt, c.nextTouchAt
  `;
  if (candidates.length === 0) return 0;

  const timezones = await ownerTimezones(tx, candidates.map((row) => row.ownerId));
  const stale = candidates
    .filter((row) => {
      const timeZone = timezones.get(row.ownerId) ?? FALLBACK_TIMEZONE;
      const counted = spanContactInstant(plainDateFromDb(new Date(row.endsOn)), timeZone);
      if (!row.lastInteractionAt) return true;
      const stored = new Date(row.lastInteractionAt).getTime();
      if (stored < counted.getTime()) return true;
      const reminderIsFarOff =
        !row.nextTouchAt ||
        new Date(row.nextTouchAt).getTime() > now.getTime() + LEGACY_REPAIR_MARGIN_MS;
      return reminderIsFarOff && stored === endOfDayInTz(counted, timeZone).getTime();
    })
    .map((row) => row.contactId);

  await recomputeContactActivity(tx, stale, now);
  return stale.length;
}

/**
 * How far ahead a reminder has to be before `refreshStartedSpans` will move it
 * off the old end-of-day rule. A cadence reminder goes out from the start of
 * its local day; two days clears that in every timezone, on a 25-hour day too.
 */
const LEGACY_REPAIR_MARGIN_MS = 2 * 86_400_000;

/**
 * Bring back people an earlier snooze rule pushed out too far.
 *
 * `computeNextTouchAt` used to restart the whole cadence when a snooze ended,
 * so a contact snoozed before that was corrected has a reminder stored a full
 * cadence late, and nothing would move it until some unrelated save recomputed
 * them. The old rule leaves a fingerprint: a stored reminder exactly one
 * cadence after the end of the snooze.
 *
 * Only reminders more than `LEGACY_REPAIR_MARGIN_MS` off are moved, for the
 * reason given on `refreshStartedSpans`: the delivery key is the full
 * timestamp, so moving one that has gone out would send it again.
 *
 * Safe to run at every boot, which also covers a restored older dump: a
 * contact recomputed under the current rule no longer matches, except where
 * both rules agree and there is nothing to change. Returns how many reminders
 * actually moved.
 */
export async function repairSnoozedReminders(tx: Tx, now: Date = new Date()): Promise<number> {
  const farOff = new Date(now.getTime() + LEGACY_REPAIR_MARGIN_MS);
  const stale = await tx.$queryRaw<Array<{ id: string; nextTouchAt: Date }>>`
    SELECT id, nextTouchAt
    FROM Contact
    WHERE snoozedUntil IS NOT NULL
      AND cadenceDays > 0
      AND nextTouchAt > ${farOff}
      AND nextTouchAt = DATE_ADD(snoozedUntil, INTERVAL cadenceDays DAY)
  `;
  if (stale.length === 0) return 0;

  const ids = stale.map((row) => row.id);
  await recomputeContactActivity(tx, ids, now);

  const before = new Map(stale.map((row) => [row.id, new Date(row.nextTouchAt)]));
  const after = await tx.contact.findMany({
    where: { id: { in: ids } },
    select: { id: true, nextTouchAt: true },
  });
  return after.filter((row) => !sameInstant(before.get(row.id), row.nextTouchAt)).length;
}

/** Every contact who took part in the given interactions. */
export async function participantsOf(tx: Tx, interactionIds: string[]): Promise<string[]> {
  if (interactionIds.length === 0) return [];
  const rows = await tx.interactionParticipant.findMany({
    where: { interactionId: { in: interactionIds } },
    select: { contactId: true },
  });
  return [...new Set(rows.map((r) => r.contactId))];
}

/**
 * Renumber a contact's dates by when they happened.
 *
 * `DateEntry.sequence` means "nth date with this person", so remembering a
 * date you forgot to log has to push the later ones up rather than being
 * appended as the newest.
 */
export async function resequenceDateEntries(tx: Tx, contactId: string): Promise<void> {
  const entries = await tx.dateEntry.findMany({
    where: { contactId },
    select: { id: true, sequence: true, interaction: { select: { occurredAt: true } } },
  });

  const ordered = [...entries].sort(
    (a, b) => a.interaction.occurredAt.getTime() - b.interaction.occurredAt.getTime(),
  );

  for (const [index, entry] of ordered.entries()) {
    const sequence = index + 1;
    if (entry.sequence === sequence) continue;
    await tx.dateEntry.update({ where: { id: entry.id }, data: { sequence } });
  }
}

function sameInstant(a: Date | null | undefined, b: Date | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.getTime() === b.getTime();
}
