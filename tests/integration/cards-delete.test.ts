import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";
import type { PrivacyScope } from "@/server/privacy/where";

/**
 * Deleting a person, as the profile page's delete button does, and what that
 * leaves of the holiday cards they were on.
 *
 * Memberships cascade with the contact. A card left addressed to nobody is
 * deleted with its cards in every season, in the same transaction; a card that
 * still has a member stays, losing its mailing address only if that address was
 * the deleted person's. None of it goes through the lock: a recipient whose
 * remaining member is private must not be read as empty and swept while the
 * lock is closed.
 */
const state = vi.hoisted(() => ({ ownerId: "", enabled: false, unlocked: true }));

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({ user: { id: state.ownerId }, prefs: {}, timezone: "UTC" }),
}));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({
    pinSet: state.enabled,
    enabled: state.enabled,
    unlocked: state.unlocked,
    retryAfterSeconds: 0,
  }),
  recordProtectedReadActivity: async () => ({ ok: true, expiresAt: null }),
}));

const { deleteContact } = await import("@/server/actions/contacts");
const { createRecipient } = await import("@/server/services/cards");

const UNLOCKED: PrivacyScope = { enabled: true, unlocked: true };
const KEY = "a".repeat(32);

let savedKey: string | undefined;

describe.skipIf(!hasTestDatabase)("deleting a person on a holiday card", () => {
  let ownerId: string;
  let otherId: string;

  beforeEach(async () => {
    savedKey = process.env.DATA_ENCRYPTION_KEY;
    process.env.DATA_ENCRYPTION_KEY = KEY;
    await reset();
    ownerId = (await createTestUser()).id;
    otherId = (await createTestUser()).id;
    state.ownerId = ownerId;
    state.enabled = false;
    state.unlocked = true;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const person = (owner: string, firstName: string, isPrivate = false) =>
    prisma.contact.create({ data: { ownerId: owner, firstName, lastName: "Whitfield", isPrivate } });

  const address = (contactId: string) =>
    prisma.address.create({ data: { contactId, line1: "1 Main St", city: "Falls Church" } });

  async function recipient(owner: string, contactIds: string[], addressId?: string): Promise<string> {
    const result = await createRecipient(owner, UNLOCKED, { contactIds, addressId });
    if (!result.ok) throw new Error(`createRecipient refused: ${result.reason}`);
    return result.data.id;
  }

  /** One card for the recipient in each of two seasons. */
  async function cardsFor(owner: string, recipientId: string): Promise<void> {
    for (const year of [2025, 2026]) {
      const season = await prisma.cardSeason.upsert({
        where: { ownerId_year: { ownerId: owner, year } },
        create: { ownerId: owner, year },
        update: {},
      });
      await prisma.card.create({ data: { ownerId: owner, seasonId: season.id, recipientId } });
    }
  }

  it("deletes a card whose only member is deleted, with its cards in every season", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await recipient(ownerId, [tom.id]);
    await cardsFor(ownerId, id);

    expect(await deleteContact(tom.id)).toMatchObject({ ok: true });

    expect(await prisma.cardRecipient.findUnique({ where: { id } })).toBeNull();
    expect(await prisma.card.count({ where: { recipientId: id } })).toBe(0);
    expect(await prisma.cardRecipientMember.count({ where: { recipientId: id } })).toBe(0);
    // The seasons are the account's, not the recipient's.
    expect(await prisma.cardSeason.count({ where: { ownerId } })).toBe(2);
  });

  it("keeps a card that still has a member, with its cards", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const id = await recipient(ownerId, [tom.id, ann.id]);
    await cardsFor(ownerId, id);

    expect(await deleteContact(tom.id)).toMatchObject({ ok: true });

    const row = await prisma.cardRecipient.findUniqueOrThrow({ where: { id }, include: { members: true } });
    expect(row.members.map((m) => m.contactId)).toEqual([ann.id]);
    expect(await prisma.card.count({ where: { recipientId: id } })).toBe(2);
  });

  it("clears the mailing address when it was the deleted person's, and keeps the card", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const tomsHome = await address(tom.id);
    const id = await recipient(ownerId, [tom.id, ann.id], tomsHome.id);

    expect(await deleteContact(tom.id)).toMatchObject({ ok: true });

    const row = await prisma.cardRecipient.findUniqueOrThrow({ where: { id } });
    expect(row.addressId).toBeNull();
  });

  it("keeps the mailing address when it belongs to the member who remains", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const annsHome = await address(ann.id);
    const id = await recipient(ownerId, [tom.id, ann.id], annsHome.id);

    await deleteContact(tom.id);

    expect((await prisma.cardRecipient.findUniqueOrThrow({ where: { id } })).addressId).toBe(annsHome.id);
  });

  it("leaves the person's other cards alone when only one of them empties", async () => {
    const tom = await person(ownerId, "Tom");
    const ann = await person(ownerId, "Ann");
    const alone = await recipient(ownerId, [tom.id]);
    const shared = await recipient(ownerId, [tom.id, ann.id]);
    const unrelated = await recipient(ownerId, [ann.id]);

    await deleteContact(tom.id);

    expect(await prisma.cardRecipient.findUnique({ where: { id: alone } })).toBeNull();
    expect(await prisma.cardRecipient.findUnique({ where: { id: shared } })).not.toBeNull();
    expect(await prisma.cardRecipient.findUnique({ where: { id: unrelated } })).not.toBeNull();
  });

  it("never touches another account's cards", async () => {
    const tom = await person(ownerId, "Tom");
    await recipient(ownerId, [tom.id]);
    const stranger = await person(otherId, "Stranger");
    const theirs = await recipient(otherId, [stranger.id]);
    await cardsFor(otherId, theirs);
    // Another account's recipient left with no members survives the sweep.
    // Two things keep it — the sweep is scoped to this owner, and to the
    // recipients the deleted person was on — and this case does not tell
    // which one did; it only shows that together they keep it.
    const emptied = await recipient(otherId, [stranger.id]);
    await prisma.cardRecipientMember.deleteMany({ where: { recipientId: emptied } });

    await deleteContact(tom.id);

    expect(await prisma.cardRecipient.findUnique({ where: { id: theirs } })).not.toBeNull();
    expect(await prisma.card.count({ where: { recipientId: theirs } })).toBe(2);
    expect(await prisma.cardRecipient.findUnique({ where: { id: emptied } })).not.toBeNull();
  });

  it("refuses another account's contact and removes nothing", async () => {
    const stranger = await person(otherId, "Stranger");
    const theirs = await recipient(otherId, [stranger.id]);

    expect((await deleteContact(stranger.id)).ok).toBe(false);

    expect(await prisma.cardRecipient.findUnique({ where: { id: theirs } })).not.toBeNull();
  });

  it("keeps a card whose remaining member is private when deleting from behind a closed lock", async () => {
    // The trap: counting members through the lock would read this card as
    // empty and delete it — and a private person's card with it.
    const tom = await person(ownerId, "Tom");
    const hidden = await person(ownerId, "Hidden", true);
    const id = await recipient(ownerId, [tom.id, hidden.id]);
    await cardsFor(ownerId, id);
    state.enabled = true;
    state.unlocked = false;

    expect(await deleteContact(tom.id)).toMatchObject({ ok: true });

    const row = await prisma.cardRecipient.findUniqueOrThrow({ where: { id }, include: { members: true } });
    expect(row.members.map((m) => m.contactId)).toEqual([hidden.id]);
    expect(await prisma.card.count({ where: { recipientId: id } })).toBe(2);
  });

  it("keeps a card whose remaining member is private with the lock open, the same way", async () => {
    const tom = await person(ownerId, "Tom");
    const hidden = await person(ownerId, "Hidden", true);
    const id = await recipient(ownerId, [tom.id, hidden.id]);
    state.enabled = true;
    state.unlocked = true;

    await deleteContact(tom.id);

    const row = await prisma.cardRecipient.findUniqueOrThrow({ where: { id }, include: { members: true } });
    expect(row.members.map((m) => m.contactId)).toEqual([hidden.id]);
  });

  it("deletes a private person's only card once unlocked", async () => {
    const hidden = await person(ownerId, "Hidden", true);
    const id = await recipient(ownerId, [hidden.id]);
    await cardsFor(ownerId, id);
    state.enabled = true;
    state.unlocked = true;

    expect(await deleteContact(hidden.id)).toMatchObject({ ok: true });

    expect(await prisma.cardRecipient.findUnique({ where: { id } })).toBeNull();
    expect(await prisma.card.count({ where: { recipientId: id } })).toBe(0);
  });

  it("works without the encryption key: deleting a person reads no card text", async () => {
    const tom = await person(ownerId, "Tom");
    const id = await recipient(ownerId, [tom.id]);
    delete process.env.DATA_ENCRYPTION_KEY;

    expect(await deleteContact(tom.id)).toMatchObject({ ok: true });

    expect(await prisma.cardRecipient.findUnique({ where: { id } })).toBeNull();
  });
});
