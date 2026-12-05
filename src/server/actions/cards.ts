"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/server/db/client";
import {
  CARD_NAME_MAX,
  CARD_POSTAL_MAX,
  CARD_TEXT_MAX,
  CARD_YEAR_MIN,
  LABEL_FONTS,
  LABEL_MAX_IN,
  LABEL_MIN_IN,
  isValidCardYear,
} from "@/lib/cards";
import { confirmPasswordForOwner } from "@/server/auth/reauth";
import { hasRecentReauth, markReauthenticated } from "@/server/auth/recent-reauth";
import { dataKeyAvailable, encryptField } from "@/server/crypto/data-encryption";
import { privacyScope } from "@/server/privacy/filter";
import {
  MAX_LABELS_PER_MARK,
  MAX_RECIPIENT_MEMBERS,
  addHouseholdAsRecipient,
  createRecipient,
  markLabelsPrinted,
  removeRecipient,
  saveSeasonMessage,
  startSeason,
  updateCard,
  updateRecipient,
} from "@/server/services/cards";
import {
  type ActionResult,
  bool,
  fail,
  invalid,
  num,
  ok,
  owner,
  str,
  strList,
} from "./helpers";

/**
 * Holiday cards: the whole write surface the card pages call.
 *
 * Each action is a public POST (invariant 4): the owner comes from the
 * session, the privacy scope is read live for every action that touches a
 * person or a card, input is re-validated here, and the service re-checks
 * ownership and the lock inside its own transaction. Refusals for an id —
 * another account's, hidden by the lock, nonexistent — all read the same.
 *
 * **The blanking rule.** A stored encrypted value that cannot be read (another
 * key, damage) is shown as unreadable and must never be overwritten unless the
 * user chose to. So every action that edits an existing row sends a field to
 * the service only when its key is *present* in the form — `form.has(key)` —
 * and never defaults an absent field to empty. The pages omit or disable the
 * input for an unreadable value, and the stored ciphertext is then left byte
 * for byte as it was. A present but empty field is the user clearing it.
 *
 * Nothing here logs a form value.
 */

const NOT_FOUND = "That wasn't found.";
const KEY_MISSING = "Card data can't be saved because the encryption key isn't configured.";
const REFUSED = "Please check what you entered and try again.";
const REAUTH_NEEDED = "Enter your password again to continue.";

/** A row id's column width. */
const ID_MAX = 191;

function refusal(reason: "not-found" | "key-missing" | "invalid"): ActionResult<never> {
  if (reason === "not-found") return fail(NOT_FOUND);
  if (reason === "key-missing") return fail(KEY_MISSING);
  // Zod passed but the service still refused: e.g. a household with no members.
  return fail(REFUSED);
}

function refresh() {
  revalidatePath("/cards", "layout");
}

// --- form reading ------------------------------------------------------------

/**
 * A field the form carries as edited: undefined when the key is absent, its
 * trimmed text (possibly empty) when present. A non-text value is passed on
 * as-is so the schema refuses it, rather than being read as empty and
 * clearing what is stored.
 */
function edited(form: FormData, key: string): unknown {
  if (!form.has(key)) return undefined;
  const value = form.get(key);
  return typeof value === "string" ? value.trim() : value;
}

/** A reference id: absent leaves it unchanged, present and empty clears it. */
function reference(form: FormData, key: string): unknown {
  const value = edited(form, key);
  return value === "" ? null : value;
}

/** A boolean only when the form carries it, so absent is not read as false. */
function flag(form: FormData, key: string): boolean | undefined {
  return form.has(key) ? bool(form, key) : undefined;
}

/** A size in inches when present; an empty or unreadable value fails the schema. */
function measure(form: FormData, key: string): number | undefined {
  if (!form.has(key)) return undefined;
  const value = form.get(key);
  if (typeof value !== "string" || value.trim() === "") return Number.NaN;
  return Number(value.trim());
}

/** A password as typed: never trimmed. */
function secret(form: FormData, key: string): string | undefined {
  const value = form.get(key);
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** Repeated id fields, de-duplicated with the first occurrence kept. */
function ids(form: FormData, key: string): string[] {
  return [...new Set(strList(form, key))];
}

// --- schemas -----------------------------------------------------------------

const id = z.string().min(1).max(ID_MAX);
const envelopeName = z
  .string({ message: "Enter the name for the envelope." })
  .min(1, "Enter the name for the envelope.")
  .max(CARD_NAME_MAX, `Keep the envelope name to ${CARD_NAME_MAX} characters.`);
const greetingName = z
  .string({ message: "Enter the name for the greeting." })
  .min(1, "Enter the name for the greeting.")
  .max(CARD_NAME_MAX, `Keep the greeting name to ${CARD_NAME_MAX} characters.`);
const longText = z
  .string({ message: "That isn't text." })
  .max(CARD_TEXT_MAX, `Keep this to ${CARD_TEXT_MAX.toLocaleString("en-US")} characters.`);
const fromLine = z
  .string({ message: "That isn't text." })
  .max(CARD_NAME_MAX, `Keep the from line to ${CARD_NAME_MAX} characters.`);
const people = z
  .array(id)
  .min(1, "Choose at least one person.")
  .max(MAX_RECIPIENT_MEMBERS, `One card can name at most ${MAX_RECIPIENT_MEMBERS} people.`);
const optionalReference = id.nullable().optional();

function yearSchema(now: Date, timezone: string) {
  return z
    .number({ message: "Choose a year." })
    .refine((year) => isValidCardYear(year, now, timezone), {
      message: `Choose a year from ${CARD_YEAR_MIN} to next year.`,
    });
}

const createRecipientSchema = z.object({
  contactIds: people,
  envelopeName: envelopeName.optional(),
  greetingName: greetingName.optional(),
  notes: longText.optional(),
  cardTypeId: id.optional(),
  addressId: id.optional(),
});

const updateRecipientSchema = z.object({
  id,
  contactIds: people.optional(),
  envelopeName: envelopeName.optional(),
  greetingName: greetingName.optional(),
  notes: longText.optional(),
  cardTypeId: optionalReference,
  addressId: optionalReference,
  isActive: z.boolean().optional(),
});

const updateCardSchema = z.object({
  id,
  cardTypeId: optionalReference,
  personalNote: longText.optional(),
  fromLine: fromLine.optional(),
  skipped: z.boolean().optional(),
  sent: z.boolean().optional(),
  printed: z.boolean().optional(),
});

const markSchema = z.object({
  cardIds: z
    .array(id)
    .min(1, "Choose at least one label.")
    .max(MAX_LABELS_PER_MARK, `Mark at most ${MAX_LABELS_PER_MARK} labels at a time.`),
});

const labelSize = z
  .number({ message: `Enter a size from ${LABEL_MIN_IN} to ${LABEL_MAX_IN} inches.` })
  .min(LABEL_MIN_IN, `Enter a size from ${LABEL_MIN_IN} to ${LABEL_MAX_IN} inches.`)
  .max(LABEL_MAX_IN, `Enter a size from ${LABEL_MIN_IN} to ${LABEL_MAX_IN} inches.`);
const addressPart = z
  .string({ message: "That isn't text." })
  .max(CARD_NAME_MAX, `Keep this to ${CARD_NAME_MAX} characters.`);

const settingsSchema = z.object({
  cardFromLine: fromLine.optional(),
  returnLine1: addressPart.optional(),
  returnLine2: addressPart.optional(),
  returnCity: addressPart.optional(),
  returnRegion: addressPart.optional(),
  returnPostalCode: z
    .string({ message: "That isn't text." })
    .max(CARD_POSTAL_MAX, `Keep the postal code to ${CARD_POSTAL_MAX} characters.`)
    .optional(),
  returnCountry: addressPart.optional(),
  cardLabelWidthIn: labelSize.optional(),
  cardLabelHeightIn: labelSize.optional(),
  cardLabelFont: z.enum(LABEL_FONTS, { message: "Choose one of the label fonts." }).optional(),
});

/** The return address's form fields, in the stored JSON's order. */
const RETURN_ADDRESS_FIELDS = {
  line1: "returnLine1",
  line2: "returnLine2",
  city: "returnCity",
  region: "returnRegion",
  postalCode: "returnPostalCode",
  country: "returnCountry",
} as const;

// --- recipients --------------------------------------------------------------

/** Add one person, or several, to the card list. Blank names are suggested. */
export async function createRecipientAction(form: FormData): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const scope = await privacyScope();

  const parsed = createRecipientSchema.safeParse({
    contactIds: ids(form, "contactIds"),
    envelopeName: str(form, "envelopeName"),
    greetingName: str(form, "greetingName"),
    notes: str(form, "notes"),
    cardTypeId: str(form, "cardTypeId"),
    addressId: str(form, "addressId"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const result = await createRecipient(ownerId, scope, parsed.data);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok({ id: result.data.id });
}

/**
 * Edit a recipient. Only the fields whose keys the form carries are sent, so
 * an unreadable name or note the page left out survives untouched.
 */
export async function updateRecipientAction(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();

  const parsed = updateRecipientSchema.safeParse({
    id: str(form, "id"),
    contactIds: form.has("contactIds") ? ids(form, "contactIds") : undefined,
    envelopeName: edited(form, "envelopeName"),
    greetingName: edited(form, "greetingName"),
    notes: edited(form, "notes"),
    cardTypeId: reference(form, "cardTypeId"),
    addressId: reference(form, "addressId"),
    isActive: flag(form, "isActive"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const { id: recipientId, ...patch } = parsed.data;
  const result = await updateRecipient(ownerId, scope, recipientId, patch);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok();
}

/** Delete a recipient and its cards in every year. Explicit deletion. */
export async function removeRecipientAction(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();

  const parsed = z.object({ id }).safeParse({ id: str(form, "id") });
  if (!parsed.success) return invalid(parsed.error);

  const result = await removeRecipient(ownerId, scope, parsed.data.id);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok();
}

/** One card for a whole household, its members in the household's order. */
export async function addHouseholdRecipientAction(
  form: FormData,
): Promise<ActionResult<{ id: string }>> {
  const { ownerId } = await owner();
  const scope = await privacyScope();

  const parsed = z.object({ householdId: id }).safeParse({ householdId: str(form, "householdId") });
  if (!parsed.success) return invalid(parsed.error);

  const result = await addHouseholdAsRecipient(ownerId, scope, parsed.data.householdId);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok({ id: result.data.id });
}

// --- seasons -----------------------------------------------------------------

/**
 * Open a year, giving every active recipient a card. Takes no privacy scope —
 * neither does the service, by design — and does not read one. The service's
 * `created` count includes recipients the closed lock hides, so it is not
 * returned: a count that shifts on unlock is itself a disclosure.
 */
export async function startSeasonAction(form: FormData): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  const now = new Date();

  const parsed = z.object({ year: yearSchema(now, timezone) }).safeParse({ year: num(form, "year") });
  if (!parsed.success) return invalid(parsed.error);

  const result = await startSeason(ownerId, parsed.data.year, now, timezone);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok();
}

/**
 * Write the standard message for one card type in one year; an empty body
 * removes it. `body` must be present: an absent one is refused rather than
 * read as empty, which would delete the message.
 */
export async function saveSeasonMessageAction(form: FormData): Promise<ActionResult> {
  const { ownerId, timezone } = await owner();
  const now = new Date();

  const parsed = z
    .object({ year: yearSchema(now, timezone), cardTypeId: id, body: longText })
    .safeParse({
      year: num(form, "year"),
      cardTypeId: str(form, "cardTypeId"),
      body: edited(form, "body"),
    });
  if (!parsed.success) return invalid(parsed.error);

  const { year, cardTypeId, body } = parsed.data;
  const result = await saveSeasonMessage(ownerId, year, cardTypeId, body, now, timezone);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok();
}

// --- cards -------------------------------------------------------------------

/**
 * Edit one year's card. As with recipients, only keys the form carries are
 * sent; `skipped`, `sent` and `printed` are read only when present, so an
 * absent box is not taken as "no". Setting `printed` by hand needs no password
 * re-entry: it reveals no address.
 */
export async function updateCardAction(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();
  const scope = await privacyScope();
  const now = new Date();

  const parsed = updateCardSchema.safeParse({
    id: str(form, "id"),
    cardTypeId: reference(form, "cardTypeId"),
    personalNote: edited(form, "personalNote"),
    fromLine: edited(form, "fromLine"),
    skipped: flag(form, "skipped"),
    sent: flag(form, "sent"),
    printed: flag(form, "printed"),
  });
  if (!parsed.success) return invalid(parsed.error);

  const { id: cardId, ...patch } = parsed.data;
  const result = await updateCard(ownerId, scope, cardId, patch, now);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok();
}

// --- settings ----------------------------------------------------------------

/**
 * The account's from line, return address and label setup.
 *
 * Every field follows the present-key rule. The return address is one
 * encrypted JSON value, so when any of its six fields is present all six are
 * read (an absent one as empty) and the whole value is re-encrypted; all six
 * empty stores NULL; none present leaves the column alone. The encryption key
 * is needed only when an encrypted field is in the form, so the label size and
 * font can still be set without it. Nothing is written unless every field
 * validates.
 */
export async function saveCardSettingsAction(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();

  const returnKeys = Object.values(RETURN_ADDRESS_FIELDS);
  const carriesReturnAddress = returnKeys.some((key) => form.has(key));
  const returnParts: Record<string, unknown> = {};
  for (const key of returnKeys) {
    returnParts[key] = carriesReturnAddress ? (edited(form, key) ?? "") : undefined;
  }

  const parsed = settingsSchema.safeParse({
    cardFromLine: edited(form, "cardFromLine"),
    ...returnParts,
    cardLabelWidthIn: measure(form, "cardLabelWidthIn"),
    cardLabelHeightIn: measure(form, "cardLabelHeightIn"),
    cardLabelFont: edited(form, "cardLabelFont"),
  });
  if (!parsed.success) return invalid(parsed.error);
  const input = parsed.data;

  const carriesFromLine = input.cardFromLine !== undefined;
  if ((carriesFromLine || carriesReturnAddress) && !dataKeyAvailable()) return fail(KEY_MISSING);

  const data: {
    cardFromLine?: string | null;
    cardReturnAddress?: string | null;
    cardLabelWidthIn?: number;
    cardLabelHeightIn?: number;
    cardLabelFont?: string;
  } = {};

  if (input.cardFromLine !== undefined) {
    data.cardFromLine =
      input.cardFromLine === ""
        ? null
        : encryptField(input.cardFromLine, { ownerId, field: "userPreference.cardFromLine" });
  }
  if (carriesReturnAddress) {
    const address = {
      line1: input.returnLine1 || null,
      line2: input.returnLine2 || null,
      city: input.returnCity || null,
      region: input.returnRegion || null,
      postalCode: input.returnPostalCode || null,
      country: input.returnCountry || null,
    };
    data.cardReturnAddress = Object.values(address).some((part) => part !== null)
      ? encryptField(JSON.stringify(address), { ownerId, field: "userPreference.cardReturnAddress" })
      : null;
  }
  // The columns are DECIMAL(4,2); round here rather than leave it to the database.
  if (input.cardLabelWidthIn !== undefined) {
    data.cardLabelWidthIn = Math.round(input.cardLabelWidthIn * 100) / 100;
  }
  if (input.cardLabelHeightIn !== undefined) {
    data.cardLabelHeightIn = Math.round(input.cardLabelHeightIn * 100) / 100;
  }
  if (input.cardLabelFont !== undefined) data.cardLabelFont = input.cardLabelFont;

  if (Object.keys(data).length > 0) {
    // `owner()` goes through `getUserContext`, which creates the account's
    // preference row when it is missing, so in practice this is an update. The
    // create branch is for an account without one all the same (the row
    // removed in between), where a bare update would throw.
    await prisma.userPreference.upsert({
      where: { userId: ownerId },
      create: { userId: ownerId, ...data },
      update: data,
    });
  }
  refresh();
  return ok();
}

// --- labels ------------------------------------------------------------------

/**
 * Re-enter the password to open the label page. Throttled like sign-in by
 * `confirmPasswordForOwner`; only a correct answer opens the window on this
 * session, and a refusal is returned exactly as that function gave it.
 */
export async function confirmLabelAccessAction(form: FormData): Promise<ActionResult> {
  const { ownerId } = await owner();

  const confirmed = await confirmPasswordForOwner(ownerId, secret(form, "currentPassword"));
  if (!confirmed.ok) return confirmed.result;

  await markReauthenticated(ownerId);
  refresh();
  return ok();
}

/**
 * Record that these cards' labels were printed. Needs a password re-entry on
 * this session within the window. The count comes back filtered by the lock,
 * so it is safe to show: an id that cannot be seen is simply not counted.
 */
export async function markLabelsPrintedAction(
  form: FormData,
): Promise<ActionResult<{ marked: number }>> {
  const { ownerId } = await owner();
  const now = new Date();

  // The re-entry window first: without it, nothing else is read.
  if (!(await hasRecentReauth(now))) return fail(REAUTH_NEEDED);
  const scope = await privacyScope();

  const parsed = markSchema.safeParse({ cardIds: ids(form, "cardIds") });
  if (!parsed.success) return invalid(parsed.error);

  const result = await markLabelsPrinted(ownerId, scope, parsed.data.cardIds, now);
  if (!result.ok) return refusal(result.reason);
  refresh();
  return ok({ marked: result.data.marked });
}
