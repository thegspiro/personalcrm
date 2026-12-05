import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

/**
 * The holiday card tables, checked against the database itself.
 *
 * `20261204120000_add_holiday_cards` was written by hand rather than generated,
 * so these assert the parts of it a typo would quietly break: the seeds every
 * account gets, the one-card-per-recipient-per-year key, what deleting a
 * person, an address or a card type does to the rows that point at them, the
 * same-owner key on a card's members, and the preference defaults.
 *
 * The text columns hold ciphertext in the application. Nothing here encrypts —
 * it is the schema under test, not the service — so the fixtures write an
 * opaque placeholder rather than anything that reads like a name.
 */

const SEALED = "fixture-ciphertext";

describe.skipIf(!hasTestDatabase)("holiday card schema", () => {
  beforeEach(async () => {
    await reset();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function recipientFor(ownerId: string, contactId: string, addressId?: string) {
    const recipient = await prisma.cardRecipient.create({
      data: {
        ownerId,
        envelopeName: SEALED,
        greetingName: SEALED,
        addressId: addressId ?? null,
      },
    });
    await prisma.cardRecipientMember.createMany({
      data: [{ recipientId: recipient.id, ownerId, contactId, sortOrder: 0 }],
    });
    return recipient;
  }

  it("provisions exactly the three starting card types", async () => {
    const user = await createTestUser();
    const terms = await prisma.taxonomyTerm.findMany({
      where: { ownerId: user.id, kind: "CARD_TYPE" },
      orderBy: { sortOrder: "asc" },
      select: { slug: true },
    });
    expect(terms.map((term) => term.slug)).toEqual([
      "merry-christmas",
      "happy-holidays",
      "happy-hanukkah",
    ]);
  });

  it("refuses a second card for the same recipient in the same season", async () => {
    const user = await createTestUser();
    const contact = await prisma.contact.create({ data: { ownerId: user.id, firstName: "Dana" } });
    const recipient = await recipientFor(user.id, contact.id);
    const season = await prisma.cardSeason.create({ data: { ownerId: user.id, year: 2026 } });

    await prisma.card.create({ data: { ownerId: user.id, seasonId: season.id, recipientId: recipient.id } });
    await expect(
      prisma.card.create({ data: { ownerId: user.id, seasonId: season.id, recipientId: recipient.id } }),
    ).rejects.toThrow();
    expect(await prisma.card.count({ where: { ownerId: user.id } })).toBe(1);
  });

  it("removes a deleted person's memberships", async () => {
    const user = await createTestUser();
    const [dana, sam] = await Promise.all([
      prisma.contact.create({ data: { ownerId: user.id, firstName: "Dana" } }),
      prisma.contact.create({ data: { ownerId: user.id, firstName: "Sam" } }),
    ]);
    const recipient = await recipientFor(user.id, dana.id);
    await prisma.cardRecipientMember.create({
      data: { ownerId: user.id, recipientId: recipient.id, contactId: sam.id, sortOrder: 1 },
    });

    await prisma.contact.delete({ where: { id: dana.id } });

    const left = await prisma.cardRecipientMember.findMany({ where: { recipientId: recipient.id } });
    expect(left.map((member) => member.contactId)).toEqual([sam.id]);
  });

  it("clears the mailing address when that address is deleted", async () => {
    const user = await createTestUser();
    const contact = await prisma.contact.create({ data: { ownerId: user.id, firstName: "Dana" } });
    const address = await prisma.address.create({
      data: { contactId: contact.id, line1: "1 Main St", city: "Falls Church" },
    });
    const recipient = await recipientFor(user.id, contact.id, address.id);

    await prisma.address.delete({ where: { id: address.id } });

    const after = await prisma.cardRecipient.findUniqueOrThrow({ where: { id: recipient.id } });
    expect(after.addressId).toBeNull();
  });

  it("refuses a member whose owner is not the contact's owner", async () => {
    const [owner, stranger] = [await createTestUser(), await createTestUser()];
    const [mine, theirs] = await Promise.all([
      prisma.contact.create({ data: { ownerId: owner.id, firstName: "Dana" } }),
      prisma.contact.create({ data: { ownerId: stranger.id, firstName: "Nobody" } }),
    ]);
    const recipient = await recipientFor(owner.id, mine.id);

    await expect(
      prisma.cardRecipientMember.create({
        data: { ownerId: owner.id, recipientId: recipient.id, contactId: theirs.id },
      }),
    ).rejects.toThrow();
    expect(await prisma.cardRecipientMember.count({ where: { recipientId: recipient.id } })).toBe(1);
  });

  it("clears a deleted card type from recipients and cards, and removes its messages", async () => {
    const user = await createTestUser();
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId: user.id, kind: "CARD_TYPE", slug: "happy-holidays" },
    });
    const contact = await prisma.contact.create({ data: { ownerId: user.id, firstName: "Dana" } });
    const recipient = await prisma.cardRecipient.create({
      data: {
        ownerId: user.id,
        envelopeName: SEALED,
        greetingName: SEALED,
        cardTypeId: type.id,
      },
    });
    await prisma.cardRecipientMember.createMany({
      data: [{ recipientId: recipient.id, ownerId: user.id, contactId: contact.id, sortOrder: 0 }],
    });
    const season = await prisma.cardSeason.create({ data: { ownerId: user.id, year: 2026 } });
    const card = await prisma.card.create({
      data: {
        ownerId: user.id,
        seasonId: season.id,
        recipientId: recipient.id,
        cardTypeId: type.id,
        cardTypeLabel: type.label,
      },
    });
    await prisma.cardSeasonMessage.create({
      data: { ownerId: user.id, seasonId: season.id, cardTypeId: type.id, body: SEALED },
    });

    await prisma.taxonomyTerm.delete({ where: { id: type.id } });

    expect((await prisma.cardRecipient.findUniqueOrThrow({ where: { id: recipient.id } })).cardTypeId).toBeNull();
    const after = await prisma.card.findUniqueOrThrow({ where: { id: card.id } });
    expect(after.cardTypeId).toBeNull();
    // The saved label is what keeps history reading as it was.
    expect(after.cardTypeLabel).toBe("Happy Holidays");
    expect(await prisma.cardSeasonMessage.count({ where: { seasonId: season.id } })).toBe(0);
  });

  it("gives a new preference row the default label settings", async () => {
    const user = await createTestUser();
    const preference = await prisma.userPreference.create({ data: { userId: user.id } });

    expect(preference.cardLabelFont).toBe("script");
    expect(preference.cardLabelWidthIn.toNumber()).toBe(3);
    expect(preference.cardLabelHeightIn.toNumber()).toBe(2);
    expect(preference.cardFromLine).toBeNull();
    expect(preference.cardReturnAddress).toBeNull();
  });
});
