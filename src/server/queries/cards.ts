import "server-only";
import { prisma } from "@/server/db/client";
import {
  cardRecipientPrivacyWhere,
  householdPrivacyWhere,
  lifeEventPrivacyWhere,
  type PrivacyScope,
} from "@/server/privacy/where";
import { dataKeyAvailable } from "@/server/crypto/data-encryption";
import { readField, type Readable } from "@/server/services/cards";
import {
  isMailable,
  labelLines,
  lifeEventWindowStart,
  resolveLabelFont,
  type LabelAddress,
  type LabelFont,
} from "@/lib/cards";
import { calendarDateInTz, plainDateToDb } from "@/lib/dates";
import type { DatePrecision } from "@/lib/date-precision";
import { displayName } from "@/lib/utils";

/**
 * Reads for the holiday card pages.
 *
 * Every query that lists or counts cards goes through its recipient with
 * `cardRecipientPrivacyWhere`, and every number in a `YearView` is counted in
 * the app from the same filtered rows the list shows. A separate `count()`
 * would be one more predicate to keep in step, and a total that shifts on
 * unlock is a disclosure (docs/privacy.md, "Counts, not only rows").
 *
 * Encrypted columns are decrypted here for display. A value that cannot be
 * read comes back as `{ unreadable: true }` rather than blank, and nothing in
 * this file writes. Nothing here logs a name, a note or an address.
 */

export interface CardRow {
  id: string;
  recipientId: string;
  envelopeName: Readable;
  greetingName: Readable;
  cardTypeId: string | null;
  cardTypeLabel: string | null;
  mailable: boolean;
  hasArchivedMember: boolean;
  personalNote: Readable | null;
  lastYearNote: Readable | null;
  /** `precision` says how much of `date` is real: a year-only event names no month. */
  lifeEvents: { id: string; title: string; date: Date; precision: DatePrecision; contactName: string }[];
  labelPrintedAt: Date | null;
  sentAt: Date | null;
  skipped: boolean;
}

export interface YearView {
  year: number;
  seasonExists: boolean;
  total: number;
  /** A null id is a card with no type, labelled "No card type". */
  byType: { cardTypeId: string | null; label: string; count: number }[];
  addressed: number;
  missingAddress: number;
  printed: number;
  sent: number;
  cards: CardRow[];
}

export interface RecipientRow {
  id: string;
  envelopeName: Readable;
  greetingName: Readable;
  notes: Readable | null;
  cardTypeId: string | null;
  cardTypeLabel: string | null;
  addressId: string | null;
  mailable: boolean;
  isActive: boolean;
  hasArchivedMember: boolean;
  members: {
    contactId: string;
    name: string;
    addresses: { id: string; label: string | null; summary: string }[];
  }[];
}

export const NO_CARD_TYPE_LABEL = "No card type";

/** Most life events shown on one card. */
const LIFE_EVENTS_PER_CARD = 5;

const ADDRESS_SELECT = {
  line1: true,
  line2: true,
  city: true,
  region: true,
  postalCode: true,
  country: true,
} as const;

/** A non-null encrypted column: stored text is always present. */
function readRequired(stored: string, ownerId: string, field: "cardRecipient.envelopeName" | "cardRecipient.greetingName"): Readable {
  return readField(stored, { ownerId, field }) ?? { unreadable: true };
}

/**
 * Mailable only with an address chosen and enough of it to print a label. A
 * recipient left with no members (its last person deleted) is never mailable,
 * whatever pointer it still holds.
 */
function mailableFor(r: { addressId: string | null; address: LabelAddress | null; members: unknown[] }): boolean {
  return r.members.length > 0 && r.addressId !== null && isMailable(r.address);
}

/** "12 Oak St, Falls Church"; whatever parts exist when those two do not. */
function addressSummary(address: LabelAddress): string {
  const primary = [address.line1, address.city].map((p) => (p ?? "").trim()).filter(Boolean);
  if (primary.length > 0) return primary.join(", ");
  return [address.line2, address.region, address.postalCode, address.country]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(", ");
}

/**
 * By decrypted envelope name, ignoring case and accents. Unreadable names sort
 * last, in the order the recipients were added; ties fall back to that order
 * too, so the list is stable.
 */
function byEnvelopeName<T extends { envelopeName: Readable; createdAt: Date; id: string }>(a: T, b: T): number {
  const aName = "value" in a.envelopeName ? a.envelopeName.value : null;
  const bName = "value" in b.envelopeName ? b.envelopeName.value : null;
  if (aName !== null && bName === null) return -1;
  if (aName === null && bName !== null) return 1;
  if (aName !== null && bName !== null) {
    const byName = aName.localeCompare(bName, undefined, { sensitivity: "base" });
    if (byName !== 0) return byName;
  }
  const byCreated = a.createdAt.getTime() - b.createdAt.getTime();
  if (byCreated !== 0) return byCreated;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One year of cards. `year` is chosen by the page (`currentCardYear` for the
 * default). A year with no season reads as empty; a read never creates one.
 *
 * Skipped cards stay in `cards` but are left out of every count.
 */
export async function getYearView(
  ownerId: string,
  scope: PrivacyScope,
  year: number,
  now: Date,
  timezone: string,
): Promise<YearView> {
  const empty: YearView = {
    year,
    seasonExists: false,
    total: 0,
    byType: [],
    addressed: 0,
    missingAddress: 0,
    printed: 0,
    sent: 0,
    cards: [],
  };

  const season = await prisma.cardSeason.findUnique({
    where: { ownerId_year: { ownerId, year } },
    select: { id: true },
  });
  if (!season) return empty;

  const recipientWhere = cardRecipientPrivacyWhere(scope);
  const rows = await prisma.card.findMany({
    where: { ownerId, seasonId: season.id, recipient: recipientWhere },
    select: {
      id: true,
      recipientId: true,
      cardTypeId: true,
      cardTypeLabel: true,
      personalNote: true,
      labelPrintedAt: true,
      sentAt: true,
      skipped: true,
      cardType: { select: { label: true, sortOrder: true } },
      recipient: {
        select: {
          envelopeName: true,
          greetingName: true,
          addressId: true,
          createdAt: true,
          address: { select: ADDRESS_SELECT },
          members: { select: { contactId: true, contact: { select: { isArchived: true } } } },
        },
      },
    },
  });

  const recipientIds = rows.map((r) => r.recipientId);
  const memberIds = [...new Set(rows.flatMap((r) => r.recipient.members.map((m) => m.contactId)))];

  const [lastYear, events] = await Promise.all([
    // An empty `in` matches nothing, so neither needs a guard for an empty year.
    prisma.card.findMany({
      where: {
        ownerId,
        season: { year: year - 1 },
        recipientId: { in: recipientIds },
        recipient: recipientWhere,
      },
      select: { recipientId: true, personalNote: true },
    }),
    // One query for every member of every listed card, not one per card.
    prisma.lifeEvent.findMany({
      where: {
        ownerId,
        date: {
          gte: lifeEventWindowStart(now, timezone),
          lte: plainDateToDb(calendarDateInTz(now, timezone)),
        },
        OR: [
          { contactId: { in: memberIds } },
          { participants: { some: { contactId: { in: memberIds } } } },
        ],
        ...lifeEventPrivacyWhere(scope),
      },
      orderBy: [{ date: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        title: true,
        date: true,
        precision: true,
        contactId: true,
        contact: { select: { firstName: true } },
        participants: { select: { contactId: true } },
      },
    }),
  ]);

  const lastYearNotes = new Map(lastYear.map((c) => [c.recipientId, c.personalNote]));

  const cards = rows
    .map((row) => {
      const members = new Set(row.recipient.members.map((m) => m.contactId));
      const lastNote = lastYearNotes.get(row.recipientId) ?? null;
      const lifeEvents = events
        .filter((e) => members.has(e.contactId) || e.participants.some((p) => members.has(p.contactId)))
        .slice(0, LIFE_EVENTS_PER_CARD)
        .map((e) => ({
          id: e.id,
          title: e.title,
          date: e.date,
          precision: e.precision,
          contactName: e.contact.firstName,
        }));

      const card: CardRow & { createdAt: Date } = {
        id: row.id,
        recipientId: row.recipientId,
        envelopeName: readRequired(row.recipient.envelopeName, ownerId, "cardRecipient.envelopeName"),
        greetingName: readRequired(row.recipient.greetingName, ownerId, "cardRecipient.greetingName"),
        cardTypeId: row.cardTypeId,
        // A sent card keeps the name its type had when it went out.
        cardTypeLabel: row.sentAt ? row.cardTypeLabel : (row.cardType?.label ?? null),
        mailable: mailableFor(row.recipient),
        hasArchivedMember: row.recipient.members.some((m) => m.contact.isArchived),
        personalNote: readField(row.personalNote, { ownerId, field: "card.personalNote" }),
        lastYearNote: readField(lastNote, { ownerId, field: "card.personalNote" }),
        lifeEvents,
        labelPrintedAt: row.labelPrintedAt,
        sentAt: row.sentAt,
        skipped: row.skipped,
        createdAt: row.recipient.createdAt,
      };
      return card;
    })
    .sort(byEnvelopeName)
    .map(({ createdAt: _createdAt, ...card }): CardRow => card);

  // Every number below is counted from `rows`, the same filtered set as `cards`.
  const counted = rows.filter((r) => !r.skipped);
  const types = new Map<string | null, { label: string; sortOrder: number; count: number }>();
  for (const r of counted) {
    const entry = types.get(r.cardTypeId);
    if (entry) {
      entry.count += 1;
    } else {
      types.set(r.cardTypeId, {
        label: r.cardTypeId && r.cardType ? r.cardType.label : NO_CARD_TYPE_LABEL,
        sortOrder: r.cardType?.sortOrder ?? 0,
        count: 1,
      });
    }
  }
  const byType = [...types.entries()]
    .sort(([aId, a], [bId, b]) => {
      if (aId === null && bId !== null) return 1;
      if (aId !== null && bId === null) return -1;
      return a.sortOrder - b.sortOrder || a.label.localeCompare(b.label, undefined, { sensitivity: "base" });
    })
    .map(([cardTypeId, { label, count }]) => ({ cardTypeId, label, count }));

  const addressed = counted.filter((r) => mailableFor(r.recipient)).length;

  return {
    year,
    seasonExists: true,
    total: counted.length,
    byType,
    addressed,
    missingAddress: counted.length - addressed,
    printed: counted.filter((r) => r.labelPrintedAt !== null).length,
    sent: counted.filter((r) => r.sentAt !== null).length,
    cards,
  };
}

/**
 * The standard message for each active card type this year, beside last
 * year's for reference. Message text only: no count of cards, so nothing here
 * depends on the lock.
 */
export async function getSeasonMessages(
  ownerId: string,
  year: number,
): Promise<{ cardTypeId: string; label: string; body: Readable | null; lastYear: Readable | null }[]> {
  const [terms, messages] = await Promise.all([
    prisma.taxonomyTerm.findMany({
      where: { ownerId, kind: "CARD_TYPE", isActive: true },
      orderBy: [{ sortOrder: "asc" }, { label: "asc" }],
      select: { id: true, label: true },
    }),
    prisma.cardSeasonMessage.findMany({
      where: { ownerId, season: { year: { in: [year, year - 1] } } },
      select: { cardTypeId: true, body: true, season: { select: { year: true } } },
    }),
  ]);

  const thisYear = new Map<string, string>();
  const previous = new Map<string, string>();
  for (const m of messages) {
    (m.season.year === year ? thisYear : previous).set(m.cardTypeId, m.body);
  }

  const ctx = { ownerId, field: "cardSeasonMessage.body" } as const;
  return terms.map((term) => ({
    cardTypeId: term.id,
    label: term.label,
    body: readField(thisYear.get(term.id) ?? null, ctx),
    lastYear: readField(previous.get(term.id) ?? null, ctx),
  }));
}

/**
 * The standing card list, inactive recipients included, sorted like the year
 * view. A recipient with a private member is withheld whole while locked. A
 * recipient whose last member was deleted is still listed, with no members,
 * and is not mailable.
 */
export async function listRecipients(ownerId: string, scope: PrivacyScope): Promise<RecipientRow[]> {
  const rows = await prisma.cardRecipient.findMany({
    where: { ownerId, ...cardRecipientPrivacyWhere(scope) },
    select: {
      id: true,
      envelopeName: true,
      greetingName: true,
      notes: true,
      cardTypeId: true,
      addressId: true,
      isActive: true,
      createdAt: true,
      cardType: { select: { label: true } },
      address: { select: ADDRESS_SELECT },
      members: {
        orderBy: { sortOrder: "asc" },
        select: {
          contactId: true,
          contact: {
            select: {
              firstName: true,
              lastName: true,
              nickname: true,
              isArchived: true,
              addresses: { select: { id: true, label: true, ...ADDRESS_SELECT } },
            },
          },
        },
      },
    },
  });

  return rows
    .map((row) => ({
      id: row.id,
      createdAt: row.createdAt,
      envelopeName: readRequired(row.envelopeName, ownerId, "cardRecipient.envelopeName"),
      greetingName: readRequired(row.greetingName, ownerId, "cardRecipient.greetingName"),
      notes: readField(row.notes, { ownerId, field: "cardRecipient.notes" }),
      cardTypeId: row.cardTypeId,
      cardTypeLabel: row.cardType?.label ?? null,
      addressId: row.addressId,
      mailable: mailableFor(row),
      isActive: row.isActive,
      hasArchivedMember: row.members.some((m) => m.contact.isArchived),
      members: row.members.map((m) => ({
        contactId: m.contactId,
        name: displayName(m.contact),
        addresses: m.contact.addresses.map((a) => ({ id: a.id, label: a.label, summary: addressSummary(a) })),
      })),
    }))
    .sort(byEnvelopeName)
    .map(({ createdAt: _createdAt, ...row }): RecipientRow => row);
}

// ---------------------------------------------------------------- labels

export interface LabelSheet {
  labels: { cardId: string; lines: string[] }[];
  skipped: { cardId: string; envelopeName: Readable }[];
  widthIn: number;
  heightIn: number;
  font: LabelFont;
}

/** The column defaults, for an account that has never saved a preference row. */
const DEFAULT_LABEL_WIDTH_IN = 3;
const DEFAULT_LABEL_HEIGHT_IN = 2;

/**
 * The country of the account's return address, so a label to the same
 * country leaves it off. Null when there is no return address or it cannot be
 * read: every label then prints its country, which is never wrong on mail.
 */
function homeCountryFrom(stored: string | null, ownerId: string): string | null {
  const read = readField(stored, { ownerId, field: "userPreference.cardReturnAddress" });
  if (!read || !("value" in read)) return null;
  try {
    const parsed: unknown = JSON.parse(read.value);
    if (parsed && typeof parsed === "object" && "country" in parsed) {
      const country = (parsed as { country: unknown }).country;
      return typeof country === "string" ? country : null;
    }
  } catch {
    // A value that decrypts but is not the JSON shape reads as no address.
  }
  return null;
}

/**
 * One sheet of mailing labels for a year, in the year view's order.
 *
 * `"unprinted"` is every card of the year not skipped and not yet printed.
 * `{ cardIds }` is those ids among the caller's visible, non-skipped cards of
 * that year — already-printed ones included, so a label can be reprinted. An
 * id that is another account's, hidden by the lock, of another year or does
 * not exist is silently absent, so the sheet cannot be used to probe ids.
 *
 * A card whose recipient is not mailable, or whose envelope name cannot be
 * read, is listed in `skipped` instead of printing a broken label. A skipped
 * card (`Card.skipped`) is in neither list. Without the encryption key both
 * lists are empty — the page shows the operator message — and this never
 * throws for it. The size and font are filled in whatever else is empty.
 */
export async function getLabelSheet(
  ownerId: string,
  scope: PrivacyScope,
  year: number,
  selection: "unprinted" | { cardIds: string[] },
): Promise<LabelSheet> {
  const pref = await prisma.userPreference.findUnique({
    where: { userId: ownerId },
    select: {
      cardLabelWidthIn: true,
      cardLabelHeightIn: true,
      cardLabelFont: true,
      cardReturnAddress: true,
    },
  });
  const sheet: LabelSheet = {
    labels: [],
    skipped: [],
    widthIn: pref ? Number(pref.cardLabelWidthIn) : DEFAULT_LABEL_WIDTH_IN,
    heightIn: pref ? Number(pref.cardLabelHeightIn) : DEFAULT_LABEL_HEIGHT_IN,
    font: resolveLabelFont(pref?.cardLabelFont),
  };
  if (!dataKeyAvailable()) return sheet;

  const season = await prisma.cardSeason.findUnique({
    where: { ownerId_year: { ownerId, year } },
    select: { id: true },
  });
  if (!season) return sheet;

  const rows = await prisma.card.findMany({
    where: {
      ownerId,
      seasonId: season.id,
      skipped: false,
      recipient: cardRecipientPrivacyWhere(scope),
      // An empty `in` matches nothing, so an empty selection is an empty sheet.
      ...(selection === "unprinted" ? { labelPrintedAt: null } : { id: { in: [...new Set(selection.cardIds)] } }),
    },
    select: {
      id: true,
      recipient: {
        select: {
          envelopeName: true,
          addressId: true,
          createdAt: true,
          address: { select: ADDRESS_SELECT },
          members: { select: { contactId: true } },
        },
      },
    },
  });

  const homeCountry = homeCountryFrom(pref?.cardReturnAddress ?? null, ownerId);

  const sorted = rows
    .map((row) => ({
      id: row.id,
      createdAt: row.recipient.createdAt,
      envelopeName: readRequired(row.recipient.envelopeName, ownerId, "cardRecipient.envelopeName"),
      recipient: row.recipient,
    }))
    .sort(byEnvelopeName);

  for (const card of sorted) {
    const address = card.recipient.address;
    if ("value" in card.envelopeName && address && mailableFor(card.recipient)) {
      sheet.labels.push({ cardId: card.id, lines: labelLines(card.envelopeName.value, address, homeCountry) });
    } else {
      sheet.skipped.push({ cardId: card.id, envelopeName: card.envelopeName });
    }
  }
  return sheet;
}

// ---------------------------------------------------------------- settings

export interface CardReturnAddress {
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

export interface CardSettings {
  fromLine: Readable | null;
  /** Null when none is stored; unreadable when it cannot be decrypted. */
  returnAddress: { value: CardReturnAddress } | { unreadable: true } | null;
  widthIn: number;
  heightIn: number;
  font: LabelFont;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/**
 * The account's card settings for the settings form. A stored value that
 * cannot be read comes back unreadable, so the form can leave its inputs out
 * rather than offer an empty one that would blank it on save.
 */
export async function getCardSettings(ownerId: string): Promise<CardSettings> {
  const pref = await prisma.userPreference.findUnique({
    where: { userId: ownerId },
    select: {
      cardFromLine: true,
      cardReturnAddress: true,
      cardLabelWidthIn: true,
      cardLabelHeightIn: true,
      cardLabelFont: true,
    },
  });

  let returnAddress: CardSettings["returnAddress"] = null;
  const stored = readField(pref?.cardReturnAddress ?? null, {
    ownerId,
    field: "userPreference.cardReturnAddress",
  });
  if (stored && "value" in stored) {
    try {
      const parsed: unknown = JSON.parse(stored.value);
      const o = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      returnAddress = {
        value: {
          line1: text(o.line1),
          line2: text(o.line2),
          city: text(o.city),
          region: text(o.region),
          postalCode: text(o.postalCode),
          country: text(o.country),
        },
      };
    } catch {
      returnAddress = { unreadable: true };
    }
  } else if (stored) {
    returnAddress = stored;
  }

  return {
    fromLine: readField(pref?.cardFromLine ?? null, { ownerId, field: "userPreference.cardFromLine" }),
    returnAddress,
    widthIn: pref ? Number(pref.cardLabelWidthIn) : DEFAULT_LABEL_WIDTH_IN,
    heightIn: pref ? Number(pref.cardLabelHeightIn) : DEFAULT_LABEL_HEIGHT_IN,
    font: resolveLabelFont(pref?.cardLabelFont),
  };
}

/**
 * Households that can be added as one card. Filtered like every household
 * read: one with a private member is absent while the lock is closed, since
 * its name and members would identify that person.
 */
export async function listCardHouseholdOptions(
  ownerId: string,
  scope: PrivacyScope,
): Promise<{ id: string; name: string }[]> {
  return prisma.household.findMany({
    where: { ownerId, ...householdPrivacyWhere(scope) },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
}
