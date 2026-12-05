import "server-only";
import { Prisma } from "@prisma/client";
import { transact } from "@/server/db/transaction";
import {
  DataKeyMissingError,
  dataKeyAvailable,
  decryptField,
  encryptField,
  type DataField,
  type FieldContext,
} from "@/server/crypto/data-encryption";
import {
  cardRecipientPrivacyWhere,
  contactPrivacyWhere,
  householdPrivacyWhere,
  type PrivacyScope,
} from "@/server/privacy/where";
import { CARD_NAME_MAX, isValidCardYear, suggestCardNames } from "@/lib/cards";

type Tx = Prisma.TransactionClient;

/**
 * The holiday card list: who a card goes to.
 *
 * Every function takes the owner and the privacy scope as arguments and reads
 * no request context, so it can be driven directly against a database. Each
 * opens its own `transact`: the reads that validate a write and the write
 * itself see one snapshot, and a 1020 restart runs the whole callback again,
 * which is safe because the callback only talks to `tx` (encryption is pure).
 *
 * Every refusal for an id — another account's, one the closed lock hides, or
 * one that does not exist — is the same `not-found`, and is decided before
 * anything is written. A distinguishable answer would confirm that a hidden
 * person or card exists. There is deliberately no "already on your list"
 * check: a person may be on any number of cards, and refusing a duplicate
 * would reveal a card the lock is hiding.
 *
 * The name and note columns are encrypted (`DATA_ENCRYPTION_KEY`). A missing
 * key stops the feature with `key-missing`; it never stores plain text and
 * never blanks a value it could not read. A patch re-encrypts only the fields
 * it carries, so a value written under another key survives an unrelated edit
 * byte for byte. Nothing here logs a name, a note or an address.
 */

export type CardResult<T> =
  | { ok: true; data: T }
  | { ok: false; reason: "not-found" | "key-missing" | "invalid" };

export type Readable = { value: string } | { unreadable: true };

export interface RecipientInput {
  contactIds: string[];
  envelopeName?: string;
  greetingName?: string;
  notes?: string;
  cardTypeId?: string | null;
  addressId?: string | null;
}

/** Enough for any household; a bound so one request cannot fan out without limit. */
export const MAX_RECIPIENT_MEMBERS = 12;

const NOT_FOUND = { ok: false, reason: "not-found" } as const;
const INVALID = { ok: false, reason: "invalid" } as const;
const KEY_MISSING = { ok: false, reason: "key-missing" } as const;

/**
 * Decrypt one stored column for display. `null` when nothing is stored;
 * `{ unreadable: true }` when it cannot be read — a different key, a damaged
 * value, or no key at all. Callers show that state and never write over it.
 */
export function readField(stored: string | null, ctx: FieldContext): Readable | null {
  if (stored === null) return null;
  try {
    const value = decryptField(stored, ctx);
    return value === null ? { unreadable: true } : { value };
  } catch (error) {
    if (error instanceof DataKeyMissingError) return { unreadable: true };
    throw error;
  }
}

function seal(ownerId: string, field: DataField, plaintext: string): string {
  return encryptField(plaintext, { ownerId, field });
}

/**
 * A name that can be stored: not blank, and within the form's limit. A blank
 * envelope name would print a label whose first line is the street; one past
 * the limit is a suggestion for a very large card the form could never edit.
 */
function storableName(name: string): boolean {
  return name !== "" && name.length <= CARD_NAME_MAX;
}

/** De-duplicated, first occurrence kept; null when the list is empty or too long. */
function normalizeContactIds(ids: string[]): string[] | null {
  const unique = [...new Set(ids)];
  if (unique.length === 0 || unique.length > MAX_RECIPIENT_MEMBERS) return null;
  return unique;
}

/** Notes: blank or null clears the column to NULL rather than storing an encrypted "". */
function notesOrNull(notes: string | null | undefined): string | null {
  if (notes === null || notes === undefined) return null;
  const trimmed = notes.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * The owner's contacts for these ids, in the given order, or null if any id is
 * another account's, hidden by the lock, or does not exist.
 */
async function visibleContacts(
  tx: Tx,
  ownerId: string,
  scope: PrivacyScope,
  ids: string[],
): Promise<{ id: string; firstName: string; lastName: string | null }[] | null> {
  const rows = await tx.contact.findMany({
    where: { id: { in: ids }, ownerId, ...contactPrivacyWhere(scope) },
    select: { id: true, firstName: true, lastName: true },
  });
  if (rows.length !== ids.length) return null;
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(id)!);
}

/**
 * A patched reference: undefined when absent or equal to what is stored, so
 * the caller neither validates nor writes it; otherwise the new value, an
 * empty string read as null (cleared).
 */
function changed(patched: string | null | undefined, stored: string | null): string | null | undefined {
  if (patched === undefined) return undefined;
  const value = patched || null;
  return value === stored ? undefined : value;
}

/** The owner's active card type. */
async function cardTypeAdmitted(tx: Tx, ownerId: string, cardTypeId: string): Promise<boolean> {
  const term = await tx.taxonomyTerm.findFirst({
    where: { id: cardTypeId, ownerId, kind: "CARD_TYPE", isActive: true },
    select: { id: true },
  });
  return term !== null;
}

/**
 * An address on one of these members. `Address` has no `ownerId`, so the owner
 * is checked through its contact.
 */
async function addressAdmitted(
  tx: Tx,
  ownerId: string,
  scope: PrivacyScope,
  addressId: string,
  memberIds: string[],
): Promise<boolean> {
  const address = await tx.address.findFirst({
    where: {
      id: addressId,
      contactId: { in: memberIds },
      contact: { ownerId, ...contactPrivacyWhere(scope) },
    },
    select: { id: true },
  });
  return address !== null;
}

async function insertMembers(
  tx: Tx,
  ownerId: string,
  recipientId: string,
  contactIds: string[],
): Promise<void> {
  await tx.cardRecipientMember.createMany({
    data: contactIds.map((contactId, index) => ({
      ownerId,
      recipientId,
      contactId,
      sortOrder: index,
    })),
  });
}

/**
 * Validate and insert a recipient whose members are already resolved.
 * Shared by `createRecipient` and `addHouseholdAsRecipient`.
 */
async function insertRecipient(
  tx: Tx,
  ownerId: string,
  scope: PrivacyScope,
  members: { id: string; firstName: string; lastName: string | null }[],
  input: Omit<RecipientInput, "contactIds">,
): Promise<CardResult<{ id: string }>> {
  const memberIds = members.map((m) => m.id);

  if (input.cardTypeId && !(await cardTypeAdmitted(tx, ownerId, input.cardTypeId))) {
    return NOT_FOUND;
  }
  if (input.addressId && !(await addressAdmitted(tx, ownerId, scope, input.addressId, memberIds))) {
    return NOT_FOUND;
  }

  const suggested = suggestCardNames(members);
  const envelopeName = input.envelopeName?.trim() || suggested.envelopeName;
  const greetingName = input.greetingName?.trim() || suggested.greetingName;
  if (!storableName(envelopeName) || !storableName(greetingName)) return INVALID;
  const notes = notesOrNull(input.notes);

  // No address chosen: when everyone on the card has exactly one address
  // between them, that is the one the card goes to. Two or more is a choice
  // for the user, and none leaves the card unaddressed. The members are
  // already resolved as the owner's and visible, so their addresses are too.
  let addressId = input.addressId || null;
  if (input.addressId === undefined) {
    const addresses = await tx.address.findMany({
      where: { contactId: { in: memberIds } },
      select: { id: true },
      take: 2,
    });
    if (addresses.length === 1) addressId = addresses[0].id;
  }

  const row = await tx.cardRecipient.create({
    data: {
      ownerId,
      envelopeName: seal(ownerId, "cardRecipient.envelopeName", envelopeName),
      greetingName: seal(ownerId, "cardRecipient.greetingName", greetingName),
      notes: notes === null ? null : seal(ownerId, "cardRecipient.notes", notes),
      cardTypeId: input.cardTypeId || null,
      addressId,
    },
    select: { id: true },
  });
  await insertMembers(tx, ownerId, row.id, memberIds);
  return { ok: true, data: { id: row.id } };
}

/**
 * Add someone, or several people, to the card list. Names left out (or blank)
 * are suggested from the members, in the order given. With no `addressId`,
 * a card whose members hold exactly one address between them is addressed to
 * it; an explicit null leaves it unaddressed.
 */
export async function createRecipient(
  ownerId: string,
  scope: PrivacyScope,
  input: RecipientInput,
): Promise<CardResult<{ id: string }>> {
  if (!dataKeyAvailable()) return KEY_MISSING;
  const contactIds = normalizeContactIds(input.contactIds);
  if (!contactIds) return INVALID;

  return transact(async (tx): Promise<CardResult<{ id: string }>> => {
    const members = await visibleContacts(tx, ownerId, scope, contactIds);
    if (!members) return NOT_FOUND;
    return insertRecipient(tx, ownerId, scope, members, input);
  });
}

/**
 * Edit a recipient. Only the fields present in the patch change, and only
 * those are re-encrypted.
 *
 * A new `contactIds` replaces the membership in the order given. It does not
 * re-suggest the names — those are the user's own once written. If the
 * mailing address belonged to someone no longer on the card it is cleared,
 * unless the same patch names a valid one.
 *
 * An `addressId` or `cardTypeId` equal to the stored one is "unchanged": not
 * validated and not written. A form re-submits both with every save, so the
 * old address of someone just taken off the card, or a usual type turned off
 * since the page rendered, must not refuse the save. The address then goes
 * through the same clear-if-orphaned rule as when the key is absent.
 */
export async function updateRecipient(
  ownerId: string,
  scope: PrivacyScope,
  id: string,
  patch: Partial<RecipientInput> & { isActive?: boolean },
): Promise<CardResult<void>> {
  if (!dataKeyAvailable()) return KEY_MISSING;

  let contactIds: string[] | undefined;
  if (patch.contactIds !== undefined) {
    const normalized = normalizeContactIds(patch.contactIds);
    if (!normalized) return INVALID;
    contactIds = normalized;
  }
  const envelopeName = patch.envelopeName?.trim();
  const greetingName = patch.greetingName?.trim();
  if (envelopeName !== undefined && !storableName(envelopeName)) return INVALID;
  if (greetingName !== undefined && !storableName(greetingName)) return INVALID;
  // Widened: an action may hand over a cleared field as null.
  const rawNotes: string | null | undefined = patch.notes;

  return transact(async (tx): Promise<CardResult<void>> => {
    const current = await tx.cardRecipient.findFirst({
      where: { id, ownerId, ...cardRecipientPrivacyWhere(scope) },
      select: { id: true, addressId: true, cardTypeId: true, members: { select: { contactId: true } } },
    });
    if (!current) return NOT_FOUND;

    // Undefined when absent or equal to what is stored: see the comment above.
    const cardTypeId = changed(patch.cardTypeId, current.cardTypeId);
    const addressId = changed(patch.addressId, current.addressId);

    let memberIds = current.members.map((m) => m.contactId);
    if (contactIds) {
      if (!(await visibleContacts(tx, ownerId, scope, contactIds))) return NOT_FOUND;
      memberIds = contactIds;
    }

    const data: Prisma.CardRecipientUncheckedUpdateInput = {};

    if (cardTypeId !== undefined) {
      if (cardTypeId && !(await cardTypeAdmitted(tx, ownerId, cardTypeId))) {
        return NOT_FOUND;
      }
      data.cardTypeId = cardTypeId;
    }

    if (addressId !== undefined) {
      if (addressId && !(await addressAdmitted(tx, ownerId, scope, addressId, memberIds))) {
        return NOT_FOUND;
      }
      data.addressId = addressId;
    } else if (contactIds && current.addressId) {
      const stillOnCard = await tx.address.findFirst({
        where: { id: current.addressId, contactId: { in: memberIds } },
        select: { id: true },
      });
      if (!stillOnCard) data.addressId = null;
    }

    if (envelopeName !== undefined) {
      data.envelopeName = seal(ownerId, "cardRecipient.envelopeName", envelopeName);
    }
    if (greetingName !== undefined) {
      data.greetingName = seal(ownerId, "cardRecipient.greetingName", greetingName);
    }
    if (rawNotes !== undefined) {
      const notes = notesOrNull(rawNotes);
      data.notes = notes === null ? null : seal(ownerId, "cardRecipient.notes", notes);
    }
    if (patch.isActive !== undefined) data.isActive = patch.isActive;

    // Every check has passed; only now does anything change.
    if (contactIds) {
      await tx.cardRecipientMember.deleteMany({ where: { recipientId: id, ownerId } });
      await insertMembers(tx, ownerId, id, contactIds);
    }
    await tx.cardRecipient.update({ where: { id }, data });
    return { ok: true, data: undefined };
  });
}

/**
 * Delete a recipient and, by cascade, its cards in every season. Explicit
 * deletion; taking someone off the list without losing the history is
 * `updateRecipient(..., { isActive: false })`.
 */
export async function removeRecipient(
  ownerId: string,
  scope: PrivacyScope,
  id: string,
): Promise<CardResult<void>> {
  return transact(async (tx): Promise<CardResult<void>> => {
    const current = await tx.cardRecipient.findFirst({
      where: { id, ownerId, ...cardRecipientPrivacyWhere(scope) },
      select: { id: true },
    });
    if (!current) return NOT_FOUND;
    await tx.cardRecipient.delete({ where: { id } });
    return { ok: true, data: undefined };
  });
}

/**
 * Delete those of these recipients that no longer have any member, and with
 * them, by cascade, their cards in every season. Returns how many went.
 *
 * Called by the contact delete path inside its own transaction, after the
 * contact (and so its memberships) is gone: a card addressed to nobody is not
 * a card. A recipient that still has a member stays; if its mailing address
 * was the deleted person's, the database has already cleared `addressId`.
 *
 * It takes no privacy scope, deliberately. Counting members through the lock
 * would read a recipient whose only remaining member is private as empty and
 * delete it from behind a closed lock. It touches no encrypted column, so it
 * needs no key.
 */
export async function removeMemberlessRecipients(
  tx: Tx,
  ownerId: string,
  recipientIds: string[],
): Promise<number> {
  if (recipientIds.length === 0) return 0;
  const result = await tx.cardRecipient.deleteMany({
    where: { ownerId, id: { in: [...new Set(recipientIds)] }, members: { none: {} } },
  });
  return result.count;
}

/**
 * One card for a whole household: its members in the household's order, names
 * suggested from them. Addressed like `createRecipient` with no address given:
 * to the members' one address if they hold exactly one, otherwise left for the
 * user to choose.
 */
export async function addHouseholdAsRecipient(
  ownerId: string,
  scope: PrivacyScope,
  householdId: string,
): Promise<CardResult<{ id: string }>> {
  if (!dataKeyAvailable()) return KEY_MISSING;

  return transact(async (tx): Promise<CardResult<{ id: string }>> => {
    const household = await tx.household.findFirst({
      where: { id: householdId, ownerId, ...householdPrivacyWhere(scope) },
      select: {
        members: {
          orderBy: { sortOrder: "asc" },
          select: { contactId: true },
        },
      },
    });
    if (!household) return NOT_FOUND;

    const contactIds = normalizeContactIds(household.members.map((m) => m.contactId));
    if (!contactIds) return INVALID;

    const members = await visibleContacts(tx, ownerId, scope, contactIds);
    if (!members) return NOT_FOUND;
    return insertRecipient(tx, ownerId, scope, members, {});
  });
}

// ---------------------------------------------------------------- seasons

/**
 * Run a season write, and once more if it lost a race on a unique key.
 *
 * Prisma runs `upsert` on MariaDB as a find then a create, so two first
 * writes to a year (a double-submitted "Start year", two message saves) can
 * both find no season and the second insert meets `(ownerId, year)` — or
 * `(seasonId, cardTypeId)` — as P2002. `transact` restarts only on 1020, and
 * the failed transaction has already rolled back, so the whole callback runs
 * again in a fresh one, which now finds the row the other request wrote. Once
 * only: a second conflict is not a race this explains, and propagates.
 */
async function retryOnUniqueConflict<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
    return work();
  }
}

/**
 * The label of the owner's card type, or null if it is not theirs. Only an
 * active type is admitted for a new choice; `activeOnly: false` reads the live
 * label of a type a card already carries, which may since have been turned off.
 */
async function cardTypeLabel(
  tx: Tx,
  ownerId: string,
  cardTypeId: string,
  activeOnly: boolean,
): Promise<string | null> {
  const term = await tx.taxonomyTerm.findFirst({
    where: { id: cardTypeId, ownerId, kind: "CARD_TYPE", ...(activeOnly ? { isActive: true } : {}) },
    select: { label: true },
  });
  return term?.label ?? null;
}

/**
 * Open a year: create its season if absent, and one card for every active
 * recipient that has none in it yet, starting from the recipient's usual type
 * and a copy of that type's label. A usual type that has been turned off is
 * not copied: the new card starts with no type, and the recipient keeps its
 * own. Running it again creates only what is missing, so a recipient added
 * mid-season can be brought in the same way.
 *
 * It takes no privacy scope, deliberately: a recipient the closed lock hides
 * still gets its card, because a row nobody can read without unlocking
 * discloses nothing — every read of cards is filtered through the recipient.
 * The returned `created` count is NOT filtered: it includes hidden recipients,
 * so it must not be shown to a caller while the lock is closed.
 */
export async function startSeason(
  ownerId: string,
  year: number,
  now: Date,
  timezone: string,
): Promise<CardResult<{ seasonId: string; created: number }>> {
  if (!dataKeyAvailable()) return KEY_MISSING;
  if (!isValidCardYear(year, now, timezone)) return INVALID;

  return retryOnUniqueConflict(() => transact(async (tx): Promise<CardResult<{ seasonId: string; created: number }>> => {
    const season = await tx.cardSeason.upsert({
      where: { ownerId_year: { ownerId, year } },
      create: { ownerId, year },
      update: {},
      select: { id: true },
    });
    const recipients = await tx.cardRecipient.findMany({
      where: { ownerId, isActive: true, cards: { none: { seasonId: season.id } } },
      select: { id: true, cardType: { select: { id: true, label: true, isActive: true } } },
    });
    if (recipients.length === 0) return { ok: true, data: { seasonId: season.id, created: 0 } };

    const result = await tx.card.createMany({
      data: recipients.map((r) => {
        const type = r.cardType?.isActive ? r.cardType : null;
        return {
          ownerId,
          seasonId: season.id,
          recipientId: r.id,
          cardTypeId: type?.id ?? null,
          cardTypeLabel: type?.label ?? null,
        };
      }),
      skipDuplicates: true,
    });
    return { ok: true, data: { seasonId: season.id, created: result.count } };
  }));
}

/**
 * Write the standard message for one card type in one year, creating the
 * season if it does not exist yet. A blank body removes the message.
 *
 * `now` and `timezone` decide which years are valid, in the account's
 * timezone like every other year here.
 */
export async function saveSeasonMessage(
  ownerId: string,
  year: number,
  cardTypeId: string,
  body: string,
  now: Date,
  timezone: string,
): Promise<CardResult<void>> {
  if (!dataKeyAvailable()) return KEY_MISSING;
  if (!isValidCardYear(year, now, timezone)) return INVALID;
  const text = body.trim();

  return retryOnUniqueConflict(() => transact(async (tx): Promise<CardResult<void>> => {
    if (!(await cardTypeAdmitted(tx, ownerId, cardTypeId))) return NOT_FOUND;

    if (text === "") {
      const season = await tx.cardSeason.findUnique({
        where: { ownerId_year: { ownerId, year } },
        select: { id: true },
      });
      if (season) {
        await tx.cardSeasonMessage.deleteMany({ where: { ownerId, seasonId: season.id, cardTypeId } });
      }
      return { ok: true, data: undefined };
    }

    const sealed = seal(ownerId, "cardSeasonMessage.body", text);
    const season = await tx.cardSeason.upsert({
      where: { ownerId_year: { ownerId, year } },
      create: { ownerId, year },
      update: {},
      select: { id: true },
    });
    await tx.cardSeasonMessage.upsert({
      where: { seasonId_cardTypeId: { seasonId: season.id, cardTypeId } },
      create: { ownerId, seasonId: season.id, cardTypeId, body: sealed },
      update: { body: sealed },
    });
    return { ok: true, data: undefined };
  }));
}

/**
 * Edit one year's card. Only the fields present in the patch change, and only
 * those are re-encrypted; a blank note or from line clears the column.
 *
 * `cardTypeLabel` is a copy of the type's name as the card went out, so a
 * later rename does not rewrite history: choosing a type refreshes it, a
 * cleared type clears it, and marking the card sent refreshes it from the live
 * type at that moment. `now` stamps `sentAt`. `sent: true` on a card already
 * sent does nothing — a form re-submitting it beside a note edit must not
 * re-stamp the date or relabel the card after a rename — while the rest of the
 * patch is still saved.
 *
 * A `cardTypeId` equal to the stored one is unchanged — not validated, not
 * written — so a form re-submitting a type turned off since the page rendered
 * does not refuse the rest of the save.
 *
 * `printed` is the hand-set twin of `markLabelsPrinted`: `true` stamps
 * `labelPrintedAt` with `now` only when it is unset (never re-stamps), `false`
 * clears it. It needs no password re-entry: marking reveals no address.
 */
export async function updateCard(
  ownerId: string,
  scope: PrivacyScope,
  cardId: string,
  patch: {
    cardTypeId?: string | null;
    personalNote?: string | null;
    fromLine?: string | null;
    skipped?: boolean;
    sent?: boolean;
    printed?: boolean;
  },
  now: Date,
): Promise<CardResult<void>> {
  if (!dataKeyAvailable()) return KEY_MISSING;

  return transact(async (tx): Promise<CardResult<void>> => {
    const current = await tx.card.findFirst({
      where: { id: cardId, ownerId, recipient: cardRecipientPrivacyWhere(scope) },
      select: { id: true, cardTypeId: true, sentAt: true, labelPrintedAt: true },
    });
    if (!current) return NOT_FOUND;

    const data: Prisma.CardUncheckedUpdateInput = {};
    let effectiveTypeId = current.cardTypeId;
    const cardTypeId = changed(patch.cardTypeId, current.cardTypeId);

    if (cardTypeId !== undefined) {
      if (cardTypeId) {
        const label = await cardTypeLabel(tx, ownerId, cardTypeId, true);
        if (label === null) return NOT_FOUND;
        data.cardTypeId = cardTypeId;
        data.cardTypeLabel = label;
        effectiveTypeId = cardTypeId;
      } else {
        data.cardTypeId = null;
        data.cardTypeLabel = null;
        effectiveTypeId = null;
      }
    }

    if (patch.sent === true && current.sentAt === null) {
      data.sentAt = now;
      data.cardTypeLabel = effectiveTypeId
        ? await cardTypeLabel(tx, ownerId, effectiveTypeId, false)
        : null;
    } else if (patch.sent === false) {
      data.sentAt = null;
    }

    // Widened: an action may hand over a cleared field as null.
    const rawNote: string | null | undefined = patch.personalNote;
    if (rawNote !== undefined) {
      const note = notesOrNull(rawNote);
      data.personalNote = note === null ? null : seal(ownerId, "card.personalNote", note);
    }
    const rawFrom: string | null | undefined = patch.fromLine;
    if (rawFrom !== undefined) {
      const from = notesOrNull(rawFrom);
      data.fromLine = from === null ? null : seal(ownerId, "card.fromLine", from);
    }
    if (patch.skipped !== undefined) data.skipped = patch.skipped;
    if (patch.printed === true && current.labelPrintedAt === null) {
      data.labelPrintedAt = now;
    } else if (patch.printed === false) {
      data.labelPrintedAt = null;
    }

    // Every check has passed; only now does anything change.
    await tx.card.update({ where: { id: cardId }, data });
    return { ok: true, data: undefined };
  });
}

// ---------------------------------------------------------------- labels

/** Most cards one request may mark printed; well beyond any one print run. */
export const MAX_LABELS_PER_MARK = 500;

/**
 * Record that these cards' labels were printed. Only the caller's own cards
 * the lock lets them see are marked; an id that is another account's, hidden
 * or nonexistent is silently not counted and never refused, so neither the
 * answer nor the count can be used to probe ids. A skipped card is not
 * marked, and one already printed keeps its first date: `marked` is the
 * number of cards newly stamped with `now`.
 *
 * It touches no encrypted column, so it does not need the key. It does not
 * check the password re-entry window either: the action calling it does.
 */
export async function markLabelsPrinted(
  ownerId: string,
  scope: PrivacyScope,
  cardIds: string[],
  now: Date,
): Promise<CardResult<{ marked: number }>> {
  const ids = [...new Set(cardIds)];
  if (ids.length === 0 || ids.length > MAX_LABELS_PER_MARK) return INVALID;

  return transact(async (tx): Promise<CardResult<{ marked: number }>> => {
    const result = await tx.card.updateMany({
      where: {
        id: { in: ids },
        ownerId,
        skipped: false,
        labelPrintedAt: null,
        recipient: cardRecipientPrivacyWhere(scope),
      },
      data: { labelPrintedAt: now },
    });
    return { ok: true, data: { marked: result.count } };
  });
}
