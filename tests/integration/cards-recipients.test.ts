import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";
import type { PrivacyScope } from "@/server/privacy/where";
import type { RecipientInput } from "@/server/services/cards";

/**
 * The card recipient service, driven directly with an owner and a scope.
 *
 * Every refusal for an id is `not-found` and writes nothing, whether the id is
 * another account's, hidden by the lock, or simply wrong. The name and note
 * columns must never hold readable text, and a patch must leave the encrypted
 * fields it does not carry byte-identical, even when they were written under a
 * key this process no longer has.
 */
vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));

const {
  addHouseholdAsRecipient,
  createRecipient,
  readField,
  removeRecipient,
  updateRecipient,
  MAX_RECIPIENT_MEMBERS,
} = await import("@/server/services/cards");

const LOCKED: PrivacyScope = { enabled: true, unlocked: false };
const UNLOCKED: PrivacyScope = { enabled: true, unlocked: true };

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);

let savedKey: string | undefined;

describe.skipIf(!hasTestDatabase)("card recipient service", () => {
  let ownerId: string;
  let otherId: string;

  beforeEach(async () => {
    savedKey = process.env.DATA_ENCRYPTION_KEY;
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await reset();
    ownerId = (await createTestUser()).id;
    otherId = (await createTestUser()).id;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const person = (owner: string, firstName: string, lastName: string | null = null, isPrivate = false) =>
    prisma.contact.create({ data: { ownerId: owner, firstName, lastName, isPrivate } });

  const address = (contactId: string, line1 = "1 Main St") =>
    prisma.address.create({ data: { contactId, line1, city: "Falls Church" } });

  const cardType = (owner: string) =>
    prisma.taxonomyTerm.findFirstOrThrow({ where: { ownerId: owner, kind: "CARD_TYPE", isActive: true } });

  const row = (id: string) =>
    prisma.cardRecipient.findUniqueOrThrow({
      where: { id },
      include: { members: { orderBy: { sortOrder: "asc" } } },
    });

  const read = (stored: string | null, field: "envelopeName" | "greetingName" | "notes") =>
    readField(stored, { ownerId, field: `cardRecipient.${field}` });

  async function create(input: RecipientInput, scope: PrivacyScope = UNLOCKED): Promise<string> {
    const result = await createRecipient(ownerId, scope, input);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(`createRecipient refused: ${result.reason}`);
    return result.data.id;
  }

  // ---------------------------------------------------------------- create

  it("creates with suggested names, members in order, and no readable text stored", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");
    const ann = await person(ownerId, "Ann", "Whitfield");

    const id = await create({ contactIds: [tom.id, ann.id], notes: "Moved in spring" });

    const stored = await row(id);
    expect(stored.ownerId).toBe(ownerId);
    for (const column of [stored.envelopeName, stored.greetingName, stored.notes]) {
      expect(column?.startsWith("d1.")).toBe(true);
    }
    expect(stored.envelopeName).not.toContain("Tom and Ann Whitfield");
    expect(stored.greetingName).not.toContain("Tom and Ann");
    expect(stored.notes).not.toContain("Moved in spring");
    expect(read(stored.envelopeName, "envelopeName")).toEqual({ value: "Tom and Ann Whitfield" });
    expect(read(stored.greetingName, "greetingName")).toEqual({ value: "Tom and Ann" });
    expect(read(stored.notes, "notes")).toEqual({ value: "Moved in spring" });
    expect(stored.members.map((m) => [m.contactId, m.sortOrder])).toEqual([
      [tom.id, 0],
      [ann.id, 1],
    ]);
    expect(stored.members.every((m) => m.ownerId === ownerId)).toBe(true);
    expect(stored.isActive).toBe(true);
  });

  it("keeps names that are given, and stores an omitted note as NULL", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");

    const id = await create({ contactIds: [tom.id], envelopeName: "The Whitfields", greetingName: "Tommy" });

    const stored = await row(id);
    expect(read(stored.envelopeName, "envelopeName")).toEqual({ value: "The Whitfields" });
    expect(read(stored.greetingName, "greetingName")).toEqual({ value: "Tommy" });
    expect(stored.notes).toBeNull();
  });

  it("accepts the owner's card type and a member's address", async () => {
    const tom = await person(ownerId, "Tom");
    const home = await address(tom.id);
    const type = await cardType(ownerId);

    const id = await create({ contactIds: [tom.id], cardTypeId: type.id, addressId: home.id });

    const stored = await row(id);
    expect(stored.cardTypeId).toBe(type.id);
    expect(stored.addressId).toBe(home.id);
  });

  it("refuses another account's contact, address and card type as not-found and writes nothing", async () => {
    const mine = await person(ownerId, "Tom");
    const theirs = await person(otherId, "Stranger");
    const theirAddress = await address(theirs.id);
    const theirType = await cardType(otherId);

    const results = [
      await createRecipient(ownerId, UNLOCKED, { contactIds: [mine.id, theirs.id] }),
      await createRecipient(ownerId, UNLOCKED, { contactIds: [mine.id], addressId: theirAddress.id }),
      await createRecipient(ownerId, UNLOCKED, { contactIds: [mine.id], cardTypeId: theirType.id }),
    ];

    expect(results).toEqual([
      { ok: false, reason: "not-found" },
      { ok: false, reason: "not-found" },
      { ok: false, reason: "not-found" },
    ]);
    expect(await prisma.cardRecipient.count()).toBe(0);
    expect(await prisma.cardRecipientMember.count()).toBe(0);
  });

  it("answers a nonexistent id exactly as it answers another account's", async () => {
    const mine = await person(ownerId, "Tom");
    const theirs = await person(otherId, "Stranger");

    const foreign = await createRecipient(ownerId, UNLOCKED, { contactIds: [theirs.id] });
    const missing = await createRecipient(ownerId, UNLOCKED, { contactIds: ["no-such-contact"] });
    const missingAddress = await createRecipient(ownerId, UNLOCKED, {
      contactIds: [mine.id],
      addressId: "no-such-address",
    });

    expect(missing).toEqual(foreign);
    expect(missingAddress).toEqual(foreign);
  });

  it("refuses an address belonging to someone who is not on the card", async () => {
    const tom = await person(ownerId, "Tom");
    const neighbour = await person(ownerId, "Nell");
    const theirHome = await address(neighbour.id);

    const result = await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], addressId: theirHome.id });

    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("refuses a private contact while locked, as not-found, and accepts it unlocked", async () => {
    const secret = await person(ownerId, "Secret", null, true);

    const locked = await createRecipient(ownerId, LOCKED, { contactIds: [secret.id] });
    expect(locked).toEqual({ ok: false, reason: "not-found" });
    expect(await prisma.cardRecipient.count()).toBe(0);

    const unlocked = await createRecipient(ownerId, UNLOCKED, { contactIds: [secret.id] });
    expect(unlocked.ok).toBe(true);
  });

  it("refuses an inactive card type and a term of another kind", async () => {
    const tom = await person(ownerId, "Tom");
    const type = await cardType(ownerId);
    await prisma.taxonomyTerm.update({ where: { id: type.id }, data: { isActive: false } });
    const otherKind = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: { not: "CARD_TYPE" } },
    });

    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], cardTypeId: type.id })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], cardTypeId: otherKind.id })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("lets the same person be on two cards, with identical results locked and unlocked", async () => {
    const tom = await person(ownerId, "Tom");

    const first = await createRecipient(ownerId, LOCKED, { contactIds: [tom.id] });
    const second = await createRecipient(ownerId, LOCKED, { contactIds: [tom.id] });
    const third = await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id] });
    const fourth = await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id] });

    for (const result of [first, second, third, fourth]) expect(result.ok).toBe(true);
    expect(await prisma.cardRecipientMember.count({ where: { contactId: tom.id } })).toBe(4);
  });

  it("de-duplicates contact ids keeping the first occurrence", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");

    const id = await create({ contactIds: [ann.id, tom.id, ann.id] });

    const stored = await row(id);
    expect(stored.members.map((m) => m.contactId)).toEqual([ann.id, tom.id]);
  });

  it("refuses an empty member list and more than the member limit as invalid", async () => {
    const people = await Promise.all(
      Array.from({ length: MAX_RECIPIENT_MEMBERS + 1 }, (_, i) => person(ownerId, `P${i}`)),
    );
    const ids = people.map((p) => p.id);

    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [] })).toEqual({ ok: false, reason: "invalid" });
    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: ids })).toEqual({ ok: false, reason: "invalid" });
    expect(await prisma.cardRecipient.count()).toBe(0);

    const atLimit = await createRecipient(ownerId, UNLOCKED, { contactIds: ids.slice(0, MAX_RECIPIENT_MEMBERS) });
    expect(atLimit.ok).toBe(true);
  });

  it("returns key-missing with the key unset, and inserts nothing", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");
    delete process.env.DATA_ENCRYPTION_KEY;

    const result = await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id] });

    expect(result).toEqual({ ok: false, reason: "key-missing" });
    expect(await prisma.cardRecipient.count()).toBe(0);
    expect(await prisma.cardRecipientMember.count()).toBe(0);
  });

  it("returns key-missing with a key that is too short", async () => {
    const tom = await person(ownerId, "Tom");
    process.env.DATA_ENCRYPTION_KEY = "s".repeat(31);

    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id] })).toEqual({
      ok: false,
      reason: "key-missing",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  // ---------------------------------------------------------------- update

  it("refuses to update a recipient with a private member while locked, as not-found", async () => {
    const open = await person(ownerId, "Open");
    const secret = await person(ownerId, "Secret", null, true);
    const id = await create({ contactIds: [open.id, secret.id] });
    const before = await row(id);

    const result = await updateRecipient(ownerId, LOCKED, id, { isActive: false });

    expect(result).toEqual({ ok: false, reason: "not-found" });
    expect(await updateRecipient(ownerId, LOCKED, "no-such-recipient", { isActive: false })).toEqual(result);
    const after = await row(id);
    expect(after.isActive).toBe(true);
    expect(after.updatedAt).toEqual(before.updatedAt);

    expect(await updateRecipient(ownerId, UNLOCKED, id, { isActive: false })).toEqual({ ok: true, data: undefined });
  });

  it("refuses another account's recipient on update and remove", async () => {
    const theirs = await person(otherId, "Stranger");
    const result = await createRecipient(otherId, UNLOCKED, { contactIds: [theirs.id] });
    if (!result.ok) throw new Error("fixture");

    expect(await updateRecipient(ownerId, UNLOCKED, result.data.id, { isActive: false })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await removeRecipient(ownerId, UNLOCKED, result.data.id)).toEqual({ ok: false, reason: "not-found" });
    expect((await row(result.data.id)).isActive).toBe(true);
  });

  it("leaves a note encrypted under another key byte-identical when only isActive changes", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");
    const id = await create({ contactIds: [tom.id], notes: "Under the old key" });
    const before = await row(id);

    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    expect(read(before.notes, "notes")).toEqual({ unreadable: true });

    const result = await updateRecipient(ownerId, UNLOCKED, id, { isActive: false });

    expect(result).toEqual({ ok: true, data: undefined });
    const after = await row(id);
    expect(after.isActive).toBe(false);
    expect(after.notes).toBe(before.notes);
    expect(after.envelopeName).toBe(before.envelopeName);
    expect(after.greetingName).toBe(before.greetingName);
  });

  it("re-encrypts only the fields a patch carries", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");
    const id = await create({ contactIds: [tom.id], notes: "Keep me" });
    const before = await row(id);

    await updateRecipient(ownerId, UNLOCKED, id, { greetingName: "Tommy and family" });

    const after = await row(id);
    expect(read(after.greetingName, "greetingName")).toEqual({ value: "Tommy and family" });
    expect(after.greetingName.startsWith("d1.")).toBe(true);
    expect(after.greetingName).not.toContain("Tommy and family");
    expect(after.envelopeName).toBe(before.envelopeName);
    expect(after.notes).toBe(before.notes);
  });

  it("returns key-missing on update with the key unset, and changes nothing", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await create({ contactIds: [tom.id] });
    delete process.env.DATA_ENCRYPTION_KEY;

    expect(await updateRecipient(ownerId, UNLOCKED, id, { envelopeName: "New" })).toEqual({
      ok: false,
      reason: "key-missing",
    });
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    expect(read((await row(id)).envelopeName, "envelopeName")).toEqual({ value: "Tom" });
  });

  it("replaces the membership in the given order without re-suggesting the names", async () => {
    const tom = await person(ownerId, "Tom", "Whitfield");
    const ann = await person(ownerId, "Ann", "Whitfield");
    const bo = await person(ownerId, "Bo", "Whitfield");
    const id = await create({ contactIds: [tom.id, ann.id] });
    const before = await row(id);

    const result = await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [bo.id, tom.id] });

    expect(result.ok).toBe(true);
    const after = await row(id);
    expect(after.members.map((m) => [m.contactId, m.sortOrder])).toEqual([
      [bo.id, 0],
      [tom.id, 1],
    ]);
    expect(after.envelopeName).toBe(before.envelopeName);
    expect(after.greetingName).toBe(before.greetingName);
  });

  it("refuses a membership change naming a hidden or foreign contact, and keeps the old members", async () => {
    const tom = await person(ownerId, "Tom");
    const secret = await person(ownerId, "Secret", null, true);
    const stranger = await person(otherId, "Stranger");
    const id = await create({ contactIds: [tom.id] });

    expect(await updateRecipient(ownerId, LOCKED, id, { contactIds: [tom.id, secret.id] })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [stranger.id] })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [] })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect((await row(id)).members.map((m) => m.contactId)).toEqual([tom.id]);
  });

  it("clears the address when its owner leaves the card", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const id = await create({ contactIds: [tom.id, ann.id], addressId: tomsHome.id });

    await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [ann.id] });

    expect((await row(id)).addressId).toBeNull();
  });

  it("keeps the address when its owner stays on the card", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const id = await create({ contactIds: [tom.id, ann.id], addressId: tomsHome.id });

    await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [tom.id] });

    expect((await row(id)).addressId).toBe(tomsHome.id);
  });

  it("takes a new address from the same patch that changes the members", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const annsHome = await address(ann.id, "2 Oak Ave");
    const id = await create({ contactIds: [tom.id], addressId: tomsHome.id });

    const result = await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [ann.id], addressId: annsHome.id });

    expect(result.ok).toBe(true);
    expect((await row(id)).addressId).toBe(annsHome.id);
  });

  it("refuses an address on someone who would no longer be on the card", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    // Added after the card, so it is not the card's address by default: the
    // patch below names it as a change, which is validated.
    const id = await create({ contactIds: [tom.id] });
    const tomsHome = await address(tom.id);

    const result = await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [ann.id], addressId: tomsHome.id });

    expect(result).toEqual({ ok: false, reason: "not-found" });
    const after = await row(id);
    expect(after.members.map((m) => m.contactId)).toEqual([tom.id]);
    expect(after.addressId).toBeNull();
  });

  it("treats the stored address re-sent beside new members as unchanged, and clears it once its owner has left", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const id = await create({ contactIds: [tom.id, ann.id], addressId: tomsHome.id });

    // What the edit form sends: the select still holds the old address.
    const result = await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [ann.id], addressId: tomsHome.id });

    expect(result).toEqual({ ok: true, data: undefined });
    const after = await row(id);
    expect(after.members.map((m) => m.contactId)).toEqual([ann.id]);
    expect(after.addressId).toBeNull();
  });

  it("keeps the stored address re-sent beside new members when its owner stays", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const id = await create({ contactIds: [tom.id], addressId: tomsHome.id });

    expect(await updateRecipient(ownerId, UNLOCKED, id, { contactIds: [tom.id, ann.id], addressId: tomsHome.id })).toEqual({
      ok: true,
      data: undefined,
    });
    expect((await row(id)).addressId).toBe(tomsHome.id);
  });

  it("treats a usual type turned off since as unchanged when re-sent beside a note edit", async () => {
    const tom = await person(ownerId, "Tom");
    const type = await cardType(ownerId);
    const id = await create({ contactIds: [tom.id], cardTypeId: type.id });
    await prisma.taxonomyTerm.update({ where: { id: type.id }, data: { isActive: false } });

    const result = await updateRecipient(ownerId, UNLOCKED, id, { cardTypeId: type.id, notes: "New note" });

    expect(result).toEqual({ ok: true, data: undefined });
    const after = await row(id);
    expect(after.cardTypeId).toBe(type.id);
    expect(read(after.notes, "notes")).toEqual({ value: "New note" });
    // Choosing it afresh on another recipient is still refused.
    const other = await create({ contactIds: [tom.id] });
    expect(await updateRecipient(ownerId, UNLOCKED, other, { cardTypeId: type.id })).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("refuses another account's card type on update and keeps the current one", async () => {
    const tom = await person(ownerId, "Tom");
    const mine = await cardType(ownerId);
    const theirs = await cardType(otherId);
    const id = await create({ contactIds: [tom.id], cardTypeId: mine.id });

    expect(await updateRecipient(ownerId, UNLOCKED, id, { cardTypeId: theirs.id })).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect((await row(id)).cardTypeId).toBe(mine.id);

    expect(await updateRecipient(ownerId, UNLOCKED, id, { cardTypeId: null })).toEqual({ ok: true, data: undefined });
    expect((await row(id)).cardTypeId).toBeNull();
  });

  it("refuses a name past the limit on create and on update, writing nothing", async () => {
    const tom = await person(ownerId, "Tom");
    const long = "x".repeat(192);

    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], envelopeName: long })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], greetingName: long })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);

    const id = await create({ contactIds: [tom.id], envelopeName: "x".repeat(191) });
    const before = await row(id);
    expect(await updateRecipient(ownerId, UNLOCKED, id, { envelopeName: long })).toEqual({ ok: false, reason: "invalid" });
    expect(await updateRecipient(ownerId, UNLOCKED, id, { greetingName: long })).toEqual({ ok: false, reason: "invalid" });
    const after = await row(id);
    expect(after.envelopeName).toBe(before.envelopeName);
    expect(after.greetingName).toBe(before.greetingName);
  });

  it("suggests a name within the limit for a card naming many people", async () => {
    const people = await Promise.all(
      Array.from({ length: MAX_RECIPIENT_MEMBERS }, (_, i) =>
        person(ownerId, `Person${i}`, `Longsurname-Hyphenated${i}`),
      ),
    );

    const id = await create({ contactIds: people.map((p) => p.id) });

    const envelope = read((await row(id)).envelopeName, "envelopeName");
    expect(envelope).toEqual({ value: expect.stringMatching(/^Person0, Person1, .* and Person11$/) });
    if (envelope && "value" in envelope) expect(envelope.value.length).toBeLessThanOrEqual(191);
  });

  it("refuses a card whose names would be blank, rather than store one", async () => {
    // A contact whose first name is only spaces suggests nothing.
    const blank = await person(ownerId, "   ");

    expect(await createRecipient(ownerId, UNLOCKED, { contactIds: [blank.id] })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);
    // A name given for it is used.
    expect((await createRecipient(ownerId, UNLOCKED, { contactIds: [blank.id], envelopeName: "The Neighbours", greetingName: "Neighbours" })).ok).toBe(true);
  });

  it("addresses a new card to the one address its members hold between them", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);

    const id = await create({ contactIds: [tom.id, ann.id] });

    expect((await row(id)).addressId).toBe(tomsHome.id);
  });

  it("leaves a new card unaddressed when its members hold two addresses, or none", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const bo = await person(ownerId, "Bo");
    await address(tom.id);
    await address(ann.id, "2 Oak Ave");

    const two = await create({ contactIds: [tom.id, ann.id] });
    const none = await create({ contactIds: [bo.id] });

    expect((await row(two)).addressId).toBeNull();
    expect((await row(none)).addressId).toBeNull();
  });

  it("does not default the address when the caller says none", async () => {
    const tom = await person(ownerId, "Tom");
    await address(tom.id);

    const id = await create({ contactIds: [tom.id], addressId: null });

    expect((await row(id)).addressId).toBeNull();
  });

  it("refuses an empty name in a patch as invalid", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await create({ contactIds: [tom.id] });
    const before = await row(id);

    expect(await updateRecipient(ownerId, UNLOCKED, id, { envelopeName: "" })).toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(await updateRecipient(ownerId, UNLOCKED, id, { greetingName: "   " })).toEqual({
      ok: false,
      reason: "invalid",
    });
    const after = await row(id);
    expect(after.envelopeName).toBe(before.envelopeName);
    expect(after.greetingName).toBe(before.greetingName);
  });

  it("clears notes to NULL when a patch sets them empty or null", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await create({ contactIds: [tom.id], notes: "Something" });

    await updateRecipient(ownerId, UNLOCKED, id, { notes: "" });
    expect((await row(id)).notes).toBeNull();

    await updateRecipient(ownerId, UNLOCKED, id, { notes: "Again" });
    expect(read((await row(id)).notes, "notes")).toEqual({ value: "Again" });

    // An action may pass a cleared field through as null.
    await updateRecipient(ownerId, UNLOCKED, id, { notes: null } as unknown as Partial<RecipientInput>);
    expect((await row(id)).notes).toBeNull();
  });

  // ---------------------------------------------------------------- remove

  it("removes a recipient with its members and cards", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await create({ contactIds: [tom.id] });
    const season = await prisma.cardSeason.create({ data: { ownerId, year: 2026 } });
    await prisma.card.create({ data: { ownerId, seasonId: season.id, recipientId: id } });

    expect(await removeRecipient(ownerId, UNLOCKED, id)).toEqual({ ok: true, data: undefined });

    expect(await prisma.cardRecipient.count()).toBe(0);
    expect(await prisma.cardRecipientMember.count()).toBe(0);
    expect(await prisma.card.count()).toBe(0);
    expect(await prisma.contact.count({ where: { id: tom.id } })).toBe(1);
  });

  it("refuses to remove a recipient with a private member while locked, as not-found", async () => {
    const secret = await person(ownerId, "Secret", null, true);
    const id = await create({ contactIds: [secret.id] });

    const locked = await removeRecipient(ownerId, LOCKED, id);

    expect(locked).toEqual({ ok: false, reason: "not-found" });
    expect(await removeRecipient(ownerId, LOCKED, "no-such-recipient")).toEqual(locked);
    expect(await prisma.cardRecipient.count()).toBe(1);
  });

  // ---------------------------------------------------------------- household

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

  it("adds a household as one recipient, in household order, with suggested names and its one address", async () => {
    const ann = await person(ownerId, "Ann", "Whitfield");
    const tom = await person(ownerId, "Tom", "Whitfield");
    const tomsHome = await address(tom.id);
    const householdId = await household(ownerId, [tom.id, ann.id]);

    const result = await addHouseholdAsRecipient(ownerId, UNLOCKED, householdId);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const stored = await row(result.data.id);
    expect(stored.members.map((m) => m.contactId)).toEqual([tom.id, ann.id]);
    expect(read(stored.envelopeName, "envelopeName")).toEqual({ value: "Tom and Ann Whitfield" });
    expect(stored.envelopeName.startsWith("d1.")).toBe(true);
    expect(stored.envelopeName).not.toContain("Tom and Ann Whitfield");
    // The one address anyone in the household has (it used to be left unset).
    expect(stored.addressId).toBe(tomsHome.id);
  });

  it("leaves a household card unaddressed when its members hold two addresses", async () => {
    const ann = await person(ownerId, "Ann", "Whitfield");
    const tom = await person(ownerId, "Tom", "Whitfield");
    await address(tom.id);
    await address(ann.id, "2 Oak Ave");
    const householdId = await household(ownerId, [tom.id, ann.id]);

    const result = await addHouseholdAsRecipient(ownerId, UNLOCKED, householdId);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect((await row(result.data.id)).addressId).toBeNull();
  });

  it("refuses another account's household and a household the lock hides, as not-found", async () => {
    const stranger = await person(otherId, "Stranger");
    const theirs = await household(otherId, [stranger.id]);
    const open = await person(ownerId, "Open");
    const secret = await person(ownerId, "Secret", null, true);
    const hidden = await household(ownerId, [open.id, secret.id]);

    expect(await addHouseholdAsRecipient(ownerId, UNLOCKED, theirs)).toEqual({ ok: false, reason: "not-found" });
    expect(await addHouseholdAsRecipient(ownerId, LOCKED, hidden)).toEqual({ ok: false, reason: "not-found" });
    expect(await addHouseholdAsRecipient(ownerId, LOCKED, "no-such-household")).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("refuses a household with no members as invalid", async () => {
    const empty = await household(ownerId, []);

    expect(await addHouseholdAsRecipient(ownerId, UNLOCKED, empty)).toEqual({ ok: false, reason: "invalid" });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  it("returns key-missing for a household with the key unset", async () => {
    const tom = await person(ownerId, "Tom");
    const householdId = await household(ownerId, [tom.id]);
    delete process.env.DATA_ENCRYPTION_KEY;

    expect(await addHouseholdAsRecipient(ownerId, UNLOCKED, householdId)).toEqual({
      ok: false,
      reason: "key-missing",
    });
    expect(await prisma.cardRecipient.count()).toBe(0);
  });

  // ---------------------------------------------------------------- readField

  it("reads a stored field as a value, unreadable, or null", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await create({ contactIds: [tom.id] });
    const stored = await row(id);

    expect(read(null, "notes")).toBeNull();
    expect(read(stored.envelopeName, "envelopeName")).toEqual({ value: "Tom" });
    expect(read("plain text", "envelopeName")).toEqual({ unreadable: true });
    // Bound to the field: an envelope value does not read as a greeting.
    expect(read(stored.envelopeName, "greetingName")).toEqual({ unreadable: true });

    delete process.env.DATA_ENCRYPTION_KEY;
    expect(read(stored.envelopeName, "envelopeName")).toEqual({ unreadable: true });
  });
});
