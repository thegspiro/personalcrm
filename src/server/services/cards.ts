import "server-only";
import type { Prisma } from "@prisma/client";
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
import { suggestCardNames } from "@/lib/cards";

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
  const notes = notesOrNull(input.notes);

  const row = await tx.cardRecipient.create({
    data: {
      ownerId,
      envelopeName: seal(ownerId, "cardRecipient.envelopeName", envelopeName),
      greetingName: seal(ownerId, "cardRecipient.greetingName", greetingName),
      notes: notes === null ? null : seal(ownerId, "cardRecipient.notes", notes),
      cardTypeId: input.cardTypeId || null,
      addressId: input.addressId || null,
    },
    select: { id: true },
  });
  await insertMembers(tx, ownerId, row.id, memberIds);
  return { ok: true, data: { id: row.id } };
}

/**
 * Add someone, or several people, to the card list. Names left out (or blank)
 * are suggested from the members, in the order given.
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
  if (envelopeName === "" || greetingName === "") return INVALID;
  // Widened: an action may hand over a cleared field as null.
  const rawNotes: string | null | undefined = patch.notes;

  return transact(async (tx): Promise<CardResult<void>> => {
    const current = await tx.cardRecipient.findFirst({
      where: { id, ownerId, ...cardRecipientPrivacyWhere(scope) },
      select: { id: true, addressId: true, members: { select: { contactId: true } } },
    });
    if (!current) return NOT_FOUND;

    let memberIds = current.members.map((m) => m.contactId);
    if (contactIds) {
      if (!(await visibleContacts(tx, ownerId, scope, contactIds))) return NOT_FOUND;
      memberIds = contactIds;
    }

    const data: Prisma.CardRecipientUncheckedUpdateInput = {};

    if (patch.cardTypeId !== undefined) {
      if (patch.cardTypeId && !(await cardTypeAdmitted(tx, ownerId, patch.cardTypeId))) {
        return NOT_FOUND;
      }
      data.cardTypeId = patch.cardTypeId || null;
    }

    if (patch.addressId !== undefined) {
      if (patch.addressId && !(await addressAdmitted(tx, ownerId, scope, patch.addressId, memberIds))) {
        return NOT_FOUND;
      }
      data.addressId = patch.addressId || null;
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
 * One card for a whole household: its members in the household's order, names
 * suggested from them. The address is left for the user to choose.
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
