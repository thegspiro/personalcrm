import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "@/server/auth/password";
import { currentCardYear } from "@/lib/cards";
import type { DataField } from "@/server/crypto/data-encryption";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

/**
 * The card server actions, driven as the forms drive them.
 *
 * A server action is a public POST: these assert that the action itself
 * validates, re-reads the lock and scopes by owner, rather than trusting the
 * page. The most important group is the blanking rule — a form that does not
 * carry an encrypted field's key must leave the stored ciphertext byte for
 * byte as it was, even when it was written under a key this process does not
 * have and so could not be shown or re-encrypted.
 */
const state = vi.hoisted(() => ({
  ownerId: "",
  enabled: false,
  unlocked: true,
  token: null as string | null,
  revalidated: [] as [string, string | undefined][],
}));

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/cache", () => ({
  revalidatePath: (path: string, type?: string) => {
    state.revalidated.push([path, type]);
  },
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (state.token === null ? undefined : { value: state.token }),
    set: () => {},
    delete: () => {},
  }),
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }),
}));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({
    user: { id: state.ownerId },
    prefs: {},
    timezone: "America/New_York",
  }),
}));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({ enabled: state.enabled, unlocked: state.unlocked }),
  recordProtectedReadActivity: async () => ({ ok: true, expiresAt: null }),
}));

const {
  addHouseholdRecipientAction,
  confirmLabelAccessAction,
  createRecipientAction,
  markLabelsPrintedAction,
  removeRecipientAction,
  saveCardSettingsAction,
  saveSeasonMessageAction,
  startSeasonAction,
  updateCardAction,
  updateRecipientAction,
} = await import("@/server/actions/cards");
const { readField } = await import("@/server/services/cards");
const { encryptField } = await import("@/server/crypto/data-encryption");
const { hashSessionToken } = await import("@/server/auth/session");
// In-process counters, so they outlive a test unless cleared.
const { resetLoginAttempts } = await import("@/server/auth/login-throttle");

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);
const TZ = "America/New_York";
const PASSWORD = "CardPassword1!";

const NOT_FOUND = "That wasn't found.";
const KEY_MISSING = "Card data can't be saved because the encryption key isn't configured.";
const REFUSED = "Please check what you entered and try again.";
const REAUTH_NEEDED = "Enter your password again to continue.";

/** Repeated keys are appended in order, as a form with several pickers sends them. */
function form(fields: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const v of Array.isArray(value) ? value : [value]) data.append(key, v);
  }
  return data;
}

let savedKey: string | undefined;

describe.skipIf(!hasTestDatabase)("card actions", () => {
  let ownerId: string;
  let otherId: string;
  const year = () => currentCardYear(new Date(), TZ);

  beforeEach(async () => {
    savedKey = process.env.DATA_ENCRYPTION_KEY;
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await reset();
    resetLoginAttempts();
    ownerId = (await createTestUser()).id;
    otherId = (await createTestUser()).id;
    state.ownerId = ownerId;
    state.enabled = false;
    state.unlocked = true;
    state.token = null;
    state.revalidated = [];
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  // ------------------------------------------------------------- fixtures

  const person = (firstName: string, lastName: string | null = null, extra: { isPrivate?: boolean } = {}, owner = ownerId) =>
    prisma.contact.create({ data: { ownerId: owner, firstName, lastName, ...extra } });

  const address = (contactId: string, line1 = "12 Oak St") =>
    prisma.address.create({ data: { contactId, line1, city: "Falls Church" } });

  const cardTypes = (owner = ownerId) =>
    prisma.taxonomyTerm.findMany({
      where: { ownerId: owner, kind: "CARD_TYPE", isActive: true },
      orderBy: { sortOrder: "asc" },
    });

  const recipientRow = (id: string) =>
    prisma.cardRecipient.findUniqueOrThrow({
      where: { id },
      include: { members: { orderBy: { sortOrder: "asc" } } },
    });

  /** A value encrypted under another key: stored, but unreadable to this process. */
  function underKeyB(plaintext: string, field: DataField, owner = ownerId): string {
    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    try {
      return encryptField(plaintext, { ownerId: owner, field });
    } finally {
      process.env.DATA_ENCRYPTION_KEY = KEY_A;
    }
  }

  async function recipient(fields: Record<string, string | string[]>): Promise<string> {
    const result = await createRecipientAction(form(fields));
    expect(result.ok).toBe(true);
    const id = result.data?.id;
    if (!id) throw new Error("createRecipientAction returned no id");
    return id;
  }

  /** A recipient owned by `owner`, written through the action as that account. */
  async function recipientOf(owner: string, firstName: string): Promise<string> {
    const previous = state.ownerId;
    state.ownerId = owner;
    try {
      const contact = await person(firstName, null, {}, owner);
      return await recipient({ contactIds: contact.id });
    } finally {
      state.ownerId = previous;
    }
  }

  async function startYear(owner = ownerId): Promise<void> {
    const previous = state.ownerId;
    state.ownerId = owner;
    try {
      const result = await startSeasonAction(form({ year: String(year()) }));
      expect(result.ok).toBe(true);
    } finally {
      state.ownerId = previous;
    }
  }

  const cardFor = (recipientId: string) =>
    prisma.card.findFirstOrThrow({ where: { recipientId, season: { year: year() } } });

  let households = 0;
  async function household(owner: string, contactIds: string[]): Promise<string> {
    households += 1;
    const created = await prisma.household.create({ data: { ownerId: owner, name: `Home ${households}` } });
    await prisma.householdMember.createMany({
      data: contactIds.map((contactId, sortOrder) => ({
        ownerId: owner,
        householdId: created.id,
        contactId,
        sortOrder,
      })),
    });
    return created.id;
  }

  const prefs = () => prisma.userPreference.findUnique({ where: { userId: ownerId } });

  /** A signed-in session for the owner, whose cookie the mocked jar returns. */
  async function signIn(): Promise<string> {
    state.token = "card-session-token";
    const session = await prisma.session.create({
      data: {
        userId: ownerId,
        tokenHash: hashSessionToken(state.token),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
      select: { id: true },
    });
    await prisma.user.update({ where: { id: ownerId }, data: { passwordHash: await hashPassword(PASSWORD) } });
    return session.id;
  }

  const reauthenticatedAt = async (sessionId: string) =>
    (await prisma.session.findUniqueOrThrow({ where: { id: sessionId }, select: { reauthenticatedAt: true } }))
      .reauthenticatedAt;

  // ---------------------------------------------------------- validation

  it("returns a field error for an over-long envelope name and creates nothing", async () => {
    const tom = await person("Tom");

    const result = await createRecipientAction(form({ contactIds: tom.id, envelopeName: "x".repeat(192) }));

    expect(result.ok).toBe(false);
    expect(result.fieldErrors?.envelopeName).toBeTruthy();
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("bounds the greeting name and notes on an edit, and leaves the row as it was", async () => {
    const tom = await person("Tom", "Whitfield");
    const id = await recipient({ contactIds: tom.id, notes: "Moved in spring" });
    const before = await recipientRow(id);

    const longName = await updateRecipientAction(form({ id, greetingName: "g".repeat(192) }));
    const longNotes = await updateRecipientAction(form({ id, notes: "n".repeat(2001) }));

    expect(longName.fieldErrors?.greetingName).toBeTruthy();
    expect(longNotes.fieldErrors?.notes).toBeTruthy();
    const after = await recipientRow(id);
    expect(after.greetingName).toBe(before.greetingName);
    expect(after.notes).toBe(before.notes);
  });

  it("keeps people in the order the form sent them and refuses more than twelve", async () => {
    const people = await Promise.all(Array.from({ length: 13 }, (_, i) => person(`P${i}`)));
    const [first, second] = people;

    const id = await recipient({ contactIds: [second.id, first.id] });
    const tooMany = await createRecipientAction(form({ contactIds: people.map((p) => p.id) }));

    expect((await recipientRow(id)).members.map((m) => m.contactId)).toEqual([second.id, first.id]);
    expect(tooMany.ok).toBe(false);
    expect(tooMany.fieldErrors?.contactIds).toBeTruthy();
    expect(await prisma.cardRecipient.count()).toBe(1);
  });

  it("refuses a year outside the valid range with a field error", async () => {
    const tooEarly = await startSeasonAction(form({ year: "1989" }));
    const tooLate = await startSeasonAction(form({ year: String(year() + 2) }));
    const missing = await startSeasonAction(form({}));

    for (const result of [tooEarly, tooLate, missing]) {
      expect(result.ok).toBe(false);
      expect(result.fieldErrors?.year).toBeTruthy();
    }
    expect(await prisma.cardSeason.count()).toBe(0);
  });

  it("refuses a season message form with no body key instead of deleting the message", async () => {
    const [type] = await cardTypes();
    const saved = await saveSeasonMessageAction(
      form({ year: String(year()), cardTypeId: type.id, body: "Warmest wishes" }),
    );
    expect(saved.ok).toBe(true);

    const result = await saveSeasonMessageAction(form({ year: String(year()), cardTypeId: type.id }));

    expect(result.ok).toBe(false);
    expect(result.fieldErrors?.body).toBeTruthy();
    expect(await prisma.cardSeasonMessage.count()).toBe(1);
  });

  // ------------------------------------------------------ result mapping

  it("maps a missing key, a not-found and a service refusal to their messages", async () => {
    const tom = await person("Tom");
    const empty = await household(ownerId, []);

    const notFound = await createRecipientAction(form({ contactIds: "no-such-contact" }));
    const refused = await addHouseholdRecipientAction(form({ householdId: empty }));
    delete process.env.DATA_ENCRYPTION_KEY;
    const keyMissing = await createRecipientAction(form({ contactIds: tom.id }));

    expect(notFound).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(refused).toMatchObject({ ok: false, error: REFUSED });
    expect(keyMissing).toMatchObject({ ok: false, error: KEY_MISSING });
    expect(await prisma.cardRecipient.count()).toBe(0);
    expect(state.revalidated).toEqual([]);
  });

  it("revalidates the card pages after a successful write", async () => {
    const tom = await person("Tom");

    await recipient({ contactIds: tom.id });

    // The layout, so every card page under /cards is refreshed, not only the year view.
    expect(state.revalidated).toEqual([["/cards", "layout"]]);
  });

  // ------------------------------------------------- the blanking rule

  it("leaves envelope name, greeting name and notes byte-identical when the form does not carry them", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id, notes: "Moved in spring" });
    const unreadable = {
      envelopeName: underKeyB("The Whitfields", "cardRecipient.envelopeName"),
      greetingName: underKeyB("Tom", "cardRecipient.greetingName"),
      notes: underKeyB("Moved in spring", "cardRecipient.notes"),
    };
    await prisma.cardRecipient.update({ where: { id }, data: unreadable });
    const [type] = await cardTypes();

    const result = await updateRecipientAction(form({ id, cardTypeId: type.id }));

    expect(result.ok).toBe(true);
    const after = await recipientRow(id);
    expect(after.cardTypeId).toBe(type.id);
    expect(after.envelopeName).toBe(unreadable.envelopeName);
    expect(after.greetingName).toBe(unreadable.greetingName);
    expect(after.notes).toBe(unreadable.notes);
  });

  it("re-encrypts only the one recipient field the form carries", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    const notes = underKeyB("Moved in spring", "cardRecipient.notes");
    const envelopeName = underKeyB("The Whitfields", "cardRecipient.envelopeName");
    await prisma.cardRecipient.update({ where: { id }, data: { notes, envelopeName } });

    const result = await updateRecipientAction(form({ id, greetingName: "Tommy" }));

    expect(result.ok).toBe(true);
    const after = await recipientRow(id);
    expect(after.notes).toBe(notes);
    expect(after.envelopeName).toBe(envelopeName);
    expect(readField(after.greetingName, { ownerId, field: "cardRecipient.greetingName" })).toEqual({ value: "Tommy" });
  });

  it("clears notes when the key is present and empty, and refuses an empty name rather than blank it", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id, notes: "Moved in spring" });
    const before = await recipientRow(id);

    const cleared = await updateRecipientAction(form({ id, notes: "" }));
    const blankName = await updateRecipientAction(form({ id, envelopeName: "  " }));

    expect(cleared.ok).toBe(true);
    expect(blankName.fieldErrors?.envelopeName).toBeTruthy();
    const after = await recipientRow(id);
    expect(after.notes).toBeNull();
    expect(after.envelopeName).toBe(before.envelopeName);
  });

  it("leaves a card's personal note and from line byte-identical when the form does not carry them", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);
    const personalNote = underKeyB("Congratulations on the baby", "card.personalNote");
    const fromLine = underKeyB("Love, Sam", "card.fromLine");
    await prisma.card.update({ where: { id: card.id }, data: { personalNote, fromLine } });

    const result = await updateCardAction(form({ id: card.id, skipped: "true" }));

    expect(result.ok).toBe(true);
    const after = await cardFor(id);
    expect(after.skipped).toBe(true);
    expect(after.personalNote).toBe(personalNote);
    expect(after.fromLine).toBe(fromLine);
  });

  it("re-encrypts only the card field carried, and clears one sent empty", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);
    const fromLine = underKeyB("Love, Sam", "card.fromLine");
    await prisma.card.update({ where: { id: card.id }, data: { fromLine } });

    const written = await updateCardAction(form({ id: card.id, personalNote: "See you in Maryland" }));
    const afterWrite = await cardFor(id);
    const cleared = await updateCardAction(form({ id: card.id, personalNote: "" }));

    expect(written.ok).toBe(true);
    expect(cleared.ok).toBe(true);
    expect(afterWrite.personalNote).not.toContain("Maryland");
    expect(readField(afterWrite.personalNote, { ownerId, field: "card.personalNote" })).toEqual({ value: "See you in Maryland" });
    const after = await cardFor(id);
    expect(after.personalNote).toBeNull();
    expect(after.fromLine).toBe(fromLine);
  });

  it("leaves the settings' from line and return address byte-identical when the form does not carry them, without needing the key", async () => {
    const cardFromLine = underKeyB("Love, Sam", "userPreference.cardFromLine");
    const cardReturnAddress = underKeyB(
      JSON.stringify({ line1: "1 Elm St", line2: null, city: "Falls Church", region: "VA", postalCode: "22046", country: "USA" }),
      "userPreference.cardReturnAddress",
    );
    await prisma.userPreference.create({ data: { userId: ownerId, cardFromLine, cardReturnAddress } });
    delete process.env.DATA_ENCRYPTION_KEY;

    const result = await saveCardSettingsAction(
      form({ cardLabelFont: "garamond", cardLabelWidthIn: "4", cardLabelHeightIn: "2.5" }),
    );

    expect(result.ok).toBe(true);
    const after = await prefs();
    expect(after?.cardLabelFont).toBe("garamond");
    expect(Number(after?.cardLabelWidthIn)).toBe(4);
    expect(Number(after?.cardLabelHeightIn)).toBe(2.5);
    expect(after?.cardFromLine).toBe(cardFromLine);
    expect(after?.cardReturnAddress).toBe(cardReturnAddress);
  });

  it("re-encrypts the from line alone without touching an unreadable return address", async () => {
    const cardReturnAddress = underKeyB(JSON.stringify({ line1: "1 Elm St" }), "userPreference.cardReturnAddress");
    await prisma.userPreference.create({ data: { userId: ownerId, cardReturnAddress } });

    const result = await saveCardSettingsAction(form({ cardFromLine: "Love, the Whitfields" }));

    expect(result.ok).toBe(true);
    const after = await prefs();
    expect(after?.cardReturnAddress).toBe(cardReturnAddress);
    expect(after?.cardFromLine).not.toContain("Whitfields");
    expect(readField(after!.cardFromLine, { ownerId, field: "userPreference.cardFromLine" })).toEqual({
      value: "Love, the Whitfields",
    });
  });

  // ---------------------------------------------------------- settings

  it("stores the return address encrypted, with no readable street text", async () => {
    const result = await saveCardSettingsAction(
      form({
        returnLine1: "742 Evergreen Terrace",
        returnLine2: "Apt 2",
        returnCity: "Falls Church",
        returnRegion: "VA",
        returnPostalCode: "22046",
        returnCountry: "USA",
      }),
    );

    expect(result.ok).toBe(true);
    const stored = (await prefs())?.cardReturnAddress ?? "";
    expect(stored).not.toContain("Evergreen");
    expect(stored).not.toContain("Falls Church");
    const read = readField(stored, { ownerId, field: "userPreference.cardReturnAddress" });
    expect(read && "value" in read ? JSON.parse(read.value) : null).toEqual({
      line1: "742 Evergreen Terrace",
      line2: "Apt 2",
      city: "Falls Church",
      region: "VA",
      postalCode: "22046",
      country: "USA",
    });
  });

  it("re-encrypts the whole return address when any part is present, reading absent parts as empty", async () => {
    await saveCardSettingsAction(
      form({ returnLine1: "1 Elm St", returnCity: "Falls Church", returnCountry: "USA" }),
    );

    const result = await saveCardSettingsAction(form({ returnLine1: "9 Pine Rd" }));

    expect(result.ok).toBe(true);
    const read = readField((await prefs())!.cardReturnAddress, { ownerId, field: "userPreference.cardReturnAddress" });
    expect(read && "value" in read ? JSON.parse(read.value) : null).toEqual({
      line1: "9 Pine Rd",
      line2: null,
      city: null,
      region: null,
      postalCode: null,
      country: null,
    });
  });

  it("stores NULL for an all-empty return address and an empty from line", async () => {
    await saveCardSettingsAction(form({ returnLine1: "1 Elm St", cardFromLine: "Love, Sam" }));

    const result = await saveCardSettingsAction(
      form({
        cardFromLine: "",
        returnLine1: "",
        returnLine2: "",
        returnCity: "",
        returnRegion: "",
        returnPostalCode: "",
        returnCountry: "",
      }),
    );

    expect(result.ok).toBe(true);
    const after = await prefs();
    expect(after?.cardFromLine).toBeNull();
    expect(after?.cardReturnAddress).toBeNull();
  });

  it("needs the key only when an encrypted field is in the form", async () => {
    delete process.env.DATA_ENCRYPTION_KEY;

    const fromLine = await saveCardSettingsAction(form({ cardFromLine: "Love, Sam", cardLabelFont: "plain" }));
    const address = await saveCardSettingsAction(form({ returnCity: "Falls Church" }));

    expect(fromLine).toMatchObject({ ok: false, error: KEY_MISSING });
    expect(address).toMatchObject({ ok: false, error: KEY_MISSING });
    // Refused as a whole: the font in the same form was not saved either.
    expect((await prefs())?.cardLabelFont ?? "script").toBe("script");
  });

  it("rejects a label width of 0.5 and leaves the stored size unchanged", async () => {
    await saveCardSettingsAction(form({ cardLabelWidthIn: "3" }));

    const result = await saveCardSettingsAction(form({ cardLabelWidthIn: "0.5" }));
    const tooTall = await saveCardSettingsAction(form({ cardLabelHeightIn: "9" }));
    const blank = await saveCardSettingsAction(form({ cardLabelHeightIn: "" }));

    expect(result.fieldErrors?.cardLabelWidthIn).toBeTruthy();
    expect(tooTall.fieldErrors?.cardLabelHeightIn).toBeTruthy();
    expect(blank.fieldErrors?.cardLabelHeightIn).toBeTruthy();
    const after = await prefs();
    expect(Number(after?.cardLabelWidthIn)).toBe(3);
    expect(Number(after?.cardLabelHeightIn)).toBe(2);
  });

  it("stores the playfair font, and refuses an unknown font with a field error and no change", async () => {
    const playfair = await saveCardSettingsAction(form({ cardLabelFont: "playfair" }));
    expect(playfair.ok).toBe(true);
    expect((await prefs())?.cardLabelFont).toBe("playfair");

    const comic = await saveCardSettingsAction(form({ cardLabelFont: "comic", cardLabelWidthIn: "4" }));

    expect(comic.ok).toBe(false);
    expect(comic.fieldErrors?.cardLabelFont).toBeTruthy();
    const after = await prefs();
    expect(after?.cardLabelFont).toBe("playfair");
    expect(Number(after?.cardLabelWidthIn)).toBe(3);
  });

  // ------------------------------------------------- password re-entry

  it("refuses a wrong password with the currentPassword field error and opens no window", async () => {
    const sessionId = await signIn();

    const result = await confirmLabelAccessAction(form({ currentPassword: "wrong" }));

    // Returned exactly as confirmPasswordForOwner gave it.
    expect(result).toEqual({
      ok: false,
      error: "Please check the highlighted fields.",
      fieldErrors: { currentPassword: "Current password is incorrect." },
    });
    expect(await reauthenticatedAt(sessionId)).toBeNull();
  });

  it("opens the window on this session for the correct password", async () => {
    const sessionId = await signIn();

    const result = await confirmLabelAccessAction(form({ currentPassword: PASSWORD }));

    expect(result.ok).toBe(true);
    expect(await reauthenticatedAt(sessionId)).toBeInstanceOf(Date);
  });

  // ----------------------------------------------------- marking labels

  it("refuses to mark labels without a recent password re-entry, and marks nothing", async () => {
    await signIn();
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);

    const result = await markLabelsPrintedAction(form({ cardIds: card.id }));

    expect(result).toMatchObject({ ok: false, error: REAUTH_NEEDED });
    expect((await cardFor(id)).labelPrintedAt).toBeNull();
  });

  it("marks the repeated cardIds after a re-entry, and refuses more than 500 ids", async () => {
    await signIn();
    const tom = await person("Tom");
    const ann = await person("Ann");
    const first = await recipient({ contactIds: tom.id });
    const second = await recipient({ contactIds: ann.id });
    await startYear();
    const cards = [await cardFor(first), await cardFor(second)];
    expect((await confirmLabelAccessAction(form({ currentPassword: PASSWORD }))).ok).toBe(true);

    const tooMany = await markLabelsPrintedAction(
      form({ cardIds: [...cards.map((c) => c.id), ...Array.from({ length: 499 }, (_, i) => `id-${i}`)] }),
    );
    expect(tooMany.fieldErrors?.cardIds).toBeTruthy();
    expect((await cardFor(first)).labelPrintedAt).toBeNull();

    const result = await markLabelsPrintedAction(form({ cardIds: cards.map((c) => c.id) }));

    expect(result).toMatchObject({ ok: true, data: { marked: 2 } });
    expect((await cardFor(first)).labelPrintedAt).toBeInstanceOf(Date);
    expect((await cardFor(second)).labelPrintedAt).toBeInstanceOf(Date);
  });

  // ------------------------------------------------------------ seasons

  it("starts a season and returns no count, even with hidden recipients", async () => {
    const tom = await person("Tom");
    const secret = await person("Secret", null, { isPrivate: true });
    await recipient({ contactIds: tom.id });
    await recipient({ contactIds: secret.id });
    state.enabled = true;
    state.unlocked = false;

    const result = await startSeasonAction(form({ year: String(year()) }));

    expect(result.ok).toBe(true);
    expect(result.data).toBeUndefined();
    expect(await prisma.card.count({ where: { ownerId } })).toBe(2);
  });

  // ------------------------------------------------- present-key decisions

  it("replaces people only when the form carries contactIds", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const bo = await person("Bo");
    const id = await recipient({ contactIds: [tom.id, ann.id] });

    await updateRecipientAction(form({ id, greetingName: "Friends" }));
    expect((await recipientRow(id)).members.map((m) => m.contactId)).toEqual([tom.id, ann.id]);

    const replaced = await updateRecipientAction(form({ id, contactIds: [bo.id, tom.id] }));
    expect(replaced.ok).toBe(true);
    expect((await recipientRow(id)).members.map((m) => m.contactId)).toEqual([bo.id, tom.id]);

    const emptied = await updateRecipientAction(form({ id, contactIds: "" }));
    expect(emptied.fieldErrors?.contactIds).toBeTruthy();
    expect((await recipientRow(id)).members.map((m) => m.contactId)).toEqual([bo.id, tom.id]);
  });

  it("clears cardTypeId and addressId when present and empty, and leaves them when absent", async () => {
    const tom = await person("Tom");
    const home = await address(tom.id);
    const [type] = await cardTypes();
    const id = await recipient({ contactIds: tom.id, cardTypeId: type.id, addressId: home.id });

    await updateRecipientAction(form({ id, greetingName: "Tommy" }));
    let row = await recipientRow(id);
    expect(row.cardTypeId).toBe(type.id);
    expect(row.addressId).toBe(home.id);

    const cleared = await updateRecipientAction(form({ id, cardTypeId: "", addressId: "" }));
    expect(cleared.ok).toBe(true);
    row = await recipientRow(id);
    expect(row.cardTypeId).toBeNull();
    expect(row.addressId).toBeNull();
  });

  it("saves a change of people that drops the address's owner, with the old address still in the form, and clears it", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const home = await address(tom.id);
    const id = await recipient({ contactIds: [tom.id, ann.id], addressId: home.id });

    // The edit form as rendered: names, notes, the address select on Tom's address, new people.
    const result = await updateRecipientAction(
      form({ id, envelopeName: "Ann", greetingName: "Ann", notes: "", addressId: home.id, contactIds: ann.id }),
    );

    expect(result.ok).toBe(true);
    const row = await recipientRow(id);
    expect(row.members.map((m) => m.contactId)).toEqual([ann.id]);
    expect(row.addressId).toBeNull();
  });

  it("round-trips a card's own from line through the fromLine key, and clears it when sent empty", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);

    const written = await updateCardAction(form({ id: card.id, fromLine: "  Love, the Whitfields  " }));
    expect(written.ok).toBe(true);
    const stored = (await cardFor(id)).fromLine;
    expect(stored?.startsWith("d1.")).toBe(true);
    expect(stored).not.toContain("the Whitfields");
    expect(readField(stored, { ownerId, field: "card.fromLine" })).toEqual({ value: "Love, the Whitfields" });

    const tooLong = await updateCardAction(form({ id: card.id, fromLine: "x".repeat(192) }));
    expect(tooLong.fieldErrors?.fromLine).toBeTruthy();
    expect((await cardFor(id)).fromLine).toBe(stored);

    expect((await updateCardAction(form({ id: card.id, fromLine: "" }))).ok).toBe(true);
    expect((await cardFor(id)).fromLine).toBeNull();
  });

  it("clears a card's type when present and empty, and leaves it when absent", async () => {
    const tom = await person("Tom");
    const [type] = await cardTypes();
    const id = await recipient({ contactIds: tom.id, cardTypeId: type.id });
    await startYear();
    const card = await cardFor(id);
    expect(card.cardTypeId).toBe(type.id);

    await updateCardAction(form({ id: card.id, skipped: "false" }));
    expect((await cardFor(id)).cardTypeId).toBe(type.id);

    await updateCardAction(form({ id: card.id, cardTypeId: "" }));
    expect((await cardFor(id)).cardTypeId).toBeNull();
  });

  it("reads skipped and sent only when present, and parses them as the bool helper does", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);

    await updateCardAction(form({ id: card.id, skipped: "on" }));
    expect((await cardFor(id)).skipped).toBe(true);

    // Absent is not false.
    await updateCardAction(form({ id: card.id, personalNote: "Hi" }));
    expect((await cardFor(id)).skipped).toBe(true);

    await updateCardAction(form({ id: card.id, skipped: "false", sent: "1" }));
    let after = await cardFor(id);
    expect(after.skipped).toBe(false);
    expect(after.sentAt).toBeInstanceOf(Date);

    await updateCardAction(form({ id: card.id, skipped: "true" }));
    expect((await cardFor(id)).sentAt).toBeInstanceOf(Date);

    await updateCardAction(form({ id: card.id, sent: "false" }));
    after = await cardFor(id);
    expect(after.sentAt).toBeNull();
  });

  it("reads printed only when present, needing no password re-entry", async () => {
    const tom = await person("Tom");
    const id = await recipient({ contactIds: tom.id });
    await startYear();
    const card = await cardFor(id);

    expect((await updateCardAction(form({ id: card.id, printed: "true" }))).ok).toBe(true);
    const stamped = (await cardFor(id)).labelPrintedAt;
    expect(stamped).toBeInstanceOf(Date);

    // Absent is not false.
    await updateCardAction(form({ id: card.id, personalNote: "Hi" }));
    expect((await cardFor(id)).labelPrintedAt).toEqual(stamped);

    await updateCardAction(form({ id: card.id, printed: "false" }));
    expect((await cardFor(id)).labelPrintedAt).toBeNull();
  });

  // ------------------------------------------------------ the lock

  it("re-checks the lock: a recipient hidden behind it reads as not found", async () => {
    const secret = await person("Secret", null, { isPrivate: true });
    const id = await recipient({ contactIds: secret.id });
    const before = await recipientRow(id);
    state.enabled = true;
    state.unlocked = false;

    const update = await updateRecipientAction(form({ id, greetingName: "Renamed" }));
    const remove = await removeRecipientAction(form({ id }));

    expect(update).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(remove).toMatchObject({ ok: false, error: NOT_FOUND });
    expect((await recipientRow(id)).greetingName).toBe(before.greetingName);
  });

  it("re-checks the lock for a card: one whose recipient is hidden reads as not found and is left as it was", async () => {
    const secret = await person("Secret", null, { isPrivate: true });
    const id = await recipient({ contactIds: secret.id });
    await startYear();
    const before = await cardFor(id);
    state.enabled = true;
    state.unlocked = false;

    const result = await updateCardAction(
      form({ id: before.id, skipped: "true", sent: "true", printed: "true", personalNote: "Hello", fromLine: "" }),
    );

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(await updateCardAction(form({ id: "no-such-card", skipped: "true" }))).toEqual(result);
    expect(await cardFor(id)).toEqual(before);
  });

  it("with the lock closed neither marks nor counts a hidden card's label", async () => {
    await signIn();
    const tom = await person("Tom");
    const secret = await person("Secret", null, { isPrivate: true });
    const shown = await recipient({ contactIds: tom.id });
    const hidden = await recipient({ contactIds: secret.id });
    await startYear();
    const shownCard = await cardFor(shown);
    const hiddenCard = await cardFor(hidden);
    expect((await confirmLabelAccessAction(form({ currentPassword: PASSWORD }))).ok).toBe(true);
    state.enabled = true;
    state.unlocked = false;

    const result = await markLabelsPrintedAction(form({ cardIds: [shownCard.id, hiddenCard.id] }));

    expect(result).toMatchObject({ ok: true, data: { marked: 1 } });
    expect((await cardFor(shown)).labelPrintedAt).toBeInstanceOf(Date);
    expect((await cardFor(hidden)).labelPrintedAt).toBeNull();
  });

  // --------------------------------------------------- cross-account

  it("refuses another account's contact when creating a recipient", async () => {
    const theirs = await person("Stranger", null, {}, otherId);

    const result = await createRecipientAction(form({ contactIds: theirs.id }));

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("refuses to update another account's recipient and leaves it untouched", async () => {
    const theirs = await recipientOf(otherId, "Stranger");
    const before = await recipientRow(theirs);

    const result = await updateRecipientAction(form({ id: theirs, greetingName: "Mine now", notes: "" }));

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    const after = await recipientRow(theirs);
    expect(after.greetingName).toBe(before.greetingName);
    expect(after.notes).toBe(before.notes);
  });

  it("refuses to remove another account's recipient", async () => {
    const theirs = await recipientOf(otherId, "Stranger");

    const result = await removeRecipientAction(form({ id: theirs }));

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(await prisma.cardRecipient.count({ where: { id: theirs } })).toBe(1);
  });

  it("refuses another account's household", async () => {
    const stranger = await person("Stranger", null, {}, otherId);
    const theirs = await household(otherId, [stranger.id]);

    const result = await addHouseholdRecipientAction(form({ householdId: theirs }));

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("adds the owner's own household as one recipient", async () => {
    const tom = await person("Tom", "Whitfield");
    const ann = await person("Ann", "Whitfield");
    const mine = await household(ownerId, [ann.id, tom.id]);

    const result = await addHouseholdRecipientAction(form({ householdId: mine }));

    expect(result.ok).toBe(true);
    const row = await recipientRow(result.data!.id);
    expect(row.members.map((m) => m.contactId)).toEqual([ann.id, tom.id]);
  });

  it("refuses another account's card type for a season message", async () => {
    const [theirType] = await cardTypes(otherId);

    const result = await saveSeasonMessageAction(
      form({ year: String(year()), cardTypeId: theirType.id, body: "Hello" }),
    );

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    expect(await prisma.cardSeasonMessage.count()).toBe(0);
  });

  it("refuses to update another account's card and leaves it untouched", async () => {
    const theirs = await recipientOf(otherId, "Stranger");
    await startYear(otherId);
    const card = await cardFor(theirs);

    const result = await updateCardAction(form({ id: card.id, skipped: "true", personalNote: "" }));

    expect(result).toMatchObject({ ok: false, error: NOT_FOUND });
    const after = await cardFor(theirs);
    expect(after.skipped).toBe(false);
    expect(after.personalNote).toBe(card.personalNote);
  });

  it("does not mark another account's card, and counts only its own", async () => {
    await signIn();
    const tom = await person("Tom");
    const mine = await recipient({ contactIds: tom.id });
    const theirs = await recipientOf(otherId, "Stranger");
    await startYear();
    await startYear(otherId);
    const myCard = await cardFor(mine);
    const theirCard = await cardFor(theirs);
    expect((await confirmLabelAccessAction(form({ currentPassword: PASSWORD }))).ok).toBe(true);

    const result = await markLabelsPrintedAction(form({ cardIds: [myCard.id, theirCard.id] }));

    expect(result).toMatchObject({ ok: true, data: { marked: 1 } });
    expect((await cardFor(theirs)).labelPrintedAt).toBeNull();
  });
});
