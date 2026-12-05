import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

/**
 * The aggregates on the settings screen.
 *
 * Settings stays reachable while the lock is closed, so a total taken there is
 * a total the lock does not gate. Unfiltered, it answers "how many private
 * people are filed under this" without ever rendering a row — which is why the
 * invariant covers counts and not only records.
 */
const state = vi.hoisted(() => ({ enabled: true, unlocked: false, userId: "" }));

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));

vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({
    pinSet: true,
    enabled: state.enabled,
    unlocked: state.unlocked,
    retryAfterSeconds: 0,
  }),
  recordProtectedReadActivity: async () => ({ ok: true, expiresAt: null }),
}));

vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({
    user: { id: state.userId, role: "ADMIN" },
    timezone: "America/New_York",
    prefs: {},
  }),
}));

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

const { listTaxonomyAdmin } = await import("@/server/queries/taxonomy-admin");
const { valueCountsByDefinition } = await import("@/server/queries/custom-fields");
const { deleteTerm } = await import("@/server/actions/taxonomy");

describe.skipIf(!hasTestDatabase)("settings counts under the lock", () => {
  let ownerId: string;
  let publicId: string;
  let privateId: string;

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;
    state.userId = user.id;
    state.enabled = true;
    state.unlocked = false;

    const [open, secret] = await Promise.all([
      prisma.contact.create({ data: { ownerId, firstName: "Public" } }),
      prisma.contact.create({ data: { ownerId, firstName: "Secret", isPrivate: true } }),
    ]);
    publicId = open.id;
    privateId = secret.id;
  });

  afterAll(() => prisma.$disconnect());

  async function usageFor(termId: string) {
    const groups = await listTaxonomyAdmin(ownerId);
    return groups.flatMap((group) => group.terms).find((term) => term.id === termId)?.usageCount;
  }

  it("counts a taxonomy term only where the row behind it is visible", async () => {
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "CONTACT_METHOD_TYPE", slug: "mobile" },
    });
    await prisma.contactMethod.createMany({
      data: [
        { contactId: publicId, typeId: type.id, value: "555-0100" },
        { contactId: privateId, typeId: type.id, value: "555-0111" },
      ],
    });

    expect(await usageFor(type.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(type.id)).toBe(2);
  });

  it("does the same for facts, which carry a marker of their own", async () => {
    const category = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "FACT_CATEGORY" },
    });
    await prisma.fact.createMany({
      data: [
        { ownerId, contactId: publicId, categoryId: category.id, content: "open" },
        { ownerId, contactId: publicId, categoryId: category.id, content: "marked", isPrivate: true },
        { ownerId, contactId: privateId, categoryId: category.id, content: "hidden person" },
      ],
    });

    // Both routes to a hidden fact: the marker on the row, and the contact.
    expect(await usageFor(category.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(category.id)).toBe(3);
  });

  it("withholds a dating taxonomy whole rather than filtering it", async () => {
    const stage = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "DATING_STAGE" },
    });
    await prisma.romanticProfile.create({
      data: { ownerId, contactId: publicId, stageId: stage.id },
    });

    // The module is hidden entirely while locked, so its counts report nothing
    // rather than a number filtered row by row.
    expect(await usageFor(stage.id)).toBe(0);

    state.unlocked = true;
    expect(await usageFor(stage.id)).toBe(1);
  });

  it("does not count a life event whose participants include a private person", async () => {
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "LIFE_EVENT_TYPE" },
    });
    // Both are filed against the public contact, so an anchor-only filter
    // admits them equally. The second names the private one as a participant,
    // which is what the timeline hides it on.
    await prisma.lifeEvent.create({
      data: {
        ownerId,
        contactId: publicId,
        typeId: type.id,
        title: "Moved house",
        date: new Date("2020-06-01"),
        participants: { create: [{ contactId: publicId }] },
      },
    });
    await prisma.lifeEvent.create({
      data: {
        ownerId,
        contactId: publicId,
        typeId: type.id,
        title: "Married",
        date: new Date("2021-06-01"),
        participants: { create: [{ contactId: publicId }, { contactId: privateId }] },
      },
    });

    expect(await usageFor(type.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(type.id)).toBe(2);
  });

  it("refuses to delete a term without saying how many hidden rows use it", async () => {
    const category = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "FACT_CATEGORY" },
    });
    // Filed against the private contact only, so the settings tally already
    // reports zero for this term while the lock is closed.
    await prisma.fact.create({
      data: { ownerId, contactId: privateId, categoryId: category.id, content: "hidden" },
    });
    expect(await usageFor(category.id)).toBe(0);

    // The guard itself stays unfiltered — deleting would cascade the private
    // row away — but the refusal must not quote the number the lock is holding.
    const locked = await deleteTerm(category.id);
    expect(locked.ok).toBe(false);
    expect(locked.error).toMatch(/^Something still uses this\./);
    expect(locked.error).not.toMatch(/\d/);
    expect(await prisma.taxonomyTerm.count({ where: { id: category.id } })).toBe(1);

    state.unlocked = true;
    const unlocked = await deleteTerm(category.id);
    expect(unlocked.ok).toBe(false);
    expect(unlocked.error).toMatch(/^1 record uses this\./);
  });

  it("refuses to delete a happening type that a happening still uses", async () => {
    // The guard once had no case for this kind and fell through to zero, so the
    // delete went ahead and SET NULL quietly stripped the type off every
    // happening filed under it.
    state.unlocked = true;
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "HAPPENING_TYPE", slug: "trip" },
    });
    const happening = await prisma.happening.create({
      data: {
        ownerId,
        contactId: publicId,
        typeId: type.id,
        title: "Lisbon",
        date: new Date("2026-12-12T00:00:00Z"),
      },
    });

    const result = await deleteTerm(type.id);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^1 record uses this\./);
    expect(await prisma.taxonomyTerm.count({ where: { id: type.id } })).toBe(1);
    expect((await prisma.happening.findUniqueOrThrow({ where: { id: happening.id } })).typeId).toBe(type.id);
  });

  it("counts happening types only where the happening's person is visible", async () => {
    // The tally once had no case for this kind, so every happening type read
    // as unused on the settings screen.
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "HAPPENING_TYPE", slug: "trip" },
    });
    await prisma.happening.createMany({
      data: [
        { ownerId, contactId: publicId, typeId: type.id, title: "Lisbon", date: new Date("2026-12-12T00:00:00Z") },
        { ownerId, contactId: privateId, typeId: type.id, title: "Oslo", date: new Date("2026-12-14T00:00:00Z") },
      ],
    });

    expect(await usageFor(type.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(type.id)).toBe(2);
  });

  it("counts card types by recipient, withholding a recipient with any private member", async () => {
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "CARD_TYPE" },
    });
    // Placeholder names: the encryption layer is not under test here.
    const [open, mixed] = await Promise.all([
      prisma.cardRecipient.create({
        data: { ownerId, envelopeName: "placeholder-a", greetingName: "placeholder-a", cardTypeId: type.id },
      }),
      prisma.cardRecipient.create({
        data: { ownerId, envelopeName: "placeholder-b", greetingName: "placeholder-b", cardTypeId: type.id },
      }),
    ]);
    await prisma.cardRecipientMember.createMany({
      data: [
        { recipientId: open.id, ownerId, contactId: publicId, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: publicId, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: privateId, sortOrder: 1 },
      ],
    });

    expect(await usageFor(type.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(type.id)).toBe(2);
  });

  it("counts a card type held only by past cards or only by a season message", async () => {
    // The delete guard counts these too; a tally that ignored them read "0
    // uses" and then refused the delete.
    const [onCards, onMessage] = await prisma.taxonomyTerm.findMany({
      where: { ownerId, kind: "CARD_TYPE" },
      orderBy: { sortOrder: "asc" },
      take: 2,
    });
    // No usual type on either recipient: only the 2025 cards hold `onCards`.
    const [open, mixed] = await Promise.all([
      prisma.cardRecipient.create({ data: { ownerId, envelopeName: "placeholder-a", greetingName: "placeholder-a" } }),
      prisma.cardRecipient.create({ data: { ownerId, envelopeName: "placeholder-b", greetingName: "placeholder-b" } }),
    ]);
    await prisma.cardRecipientMember.createMany({
      data: [
        { recipientId: open.id, ownerId, contactId: publicId, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: publicId, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: privateId, sortOrder: 1 },
      ],
    });
    const season = await prisma.cardSeason.create({ data: { ownerId, year: 2025 } });
    await prisma.card.createMany({
      data: [
        { ownerId, seasonId: season.id, recipientId: open.id, cardTypeId: onCards.id },
        { ownerId, seasonId: season.id, recipientId: mixed.id, cardTypeId: onCards.id },
      ],
    });
    await prisma.cardSeasonMessage.create({
      data: { ownerId, seasonId: season.id, cardTypeId: onMessage.id, body: "placeholder" },
    });

    // The card to the recipient with a private member is withheld; the
    // message names no one and counts either way.
    expect(await usageFor(onCards.id)).toBe(1);
    expect(await usageFor(onMessage.id)).toBe(1);

    state.unlocked = true;
    expect(await usageFor(onCards.id)).toBe(2);
    expect(await usageFor(onMessage.id)).toBe(1);
  });

  it("refuses to delete a card type that a recipient, a card or a season message uses", async () => {
    state.unlocked = true;
    const [onRecipient, onCard, onMessage] = await prisma.taxonomyTerm.findMany({
      where: { ownerId, kind: "CARD_TYPE" },
      orderBy: { sortOrder: "asc" },
      take: 3,
    });
    const recipient = await prisma.cardRecipient.create({
      data: { ownerId, envelopeName: "placeholder", greetingName: "placeholder", cardTypeId: onRecipient.id },
    });
    await prisma.cardRecipientMember.createMany({
      data: [{ recipientId: recipient.id, ownerId, contactId: publicId, sortOrder: 0 }],
    });
    const season = await prisma.cardSeason.create({ data: { ownerId, year: 2026 } });
    // The card names a different type from its recipient's usual one, so each
    // term is held by exactly one kind of row.
    await prisma.card.create({
      data: { ownerId, seasonId: season.id, recipientId: recipient.id, cardTypeId: onCard.id },
    });
    await prisma.cardSeasonMessage.create({
      data: { ownerId, seasonId: season.id, cardTypeId: onMessage.id, body: "placeholder" },
    });

    for (const term of [onRecipient, onCard, onMessage]) {
      const result = await deleteTerm(term.id);
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/^1 record uses this\./);
      expect(await prisma.taxonomyTerm.count({ where: { id: term.id } })).toBe(1);
    }
    expect(await prisma.cardSeasonMessage.count()).toBe(1);
    expect((await prisma.card.findFirstOrThrow()).cardTypeId).toBe(onCard.id);
  });

  it("refuses to delete a card type while locked, the same whether or not anything uses it", async () => {
    const [used, unused] = await prisma.taxonomyTerm.findMany({
      where: { ownerId, kind: "CARD_TYPE" },
      orderBy: { sortOrder: "asc" },
      take: 2,
    });
    // Used only by a recipient the lock hides: the locked tally reads 0 for both.
    const hidden = await prisma.cardRecipient.create({
      data: { ownerId, envelopeName: "placeholder", greetingName: "placeholder", cardTypeId: used.id },
    });
    await prisma.cardRecipientMember.create({
      data: { recipientId: hidden.id, ownerId, contactId: privateId, sortOrder: 0 },
    });
    expect(await usageFor(used.id)).toBe(0);
    expect(await usageFor(unused.id)).toBe(0);

    const lockedUsed = await deleteTerm(used.id);
    const lockedUnused = await deleteTerm(unused.id);

    expect(lockedUsed).toEqual({ ok: false, error: "Unlock to delete a card type." });
    expect(lockedUnused).toEqual(lockedUsed);
    expect(await prisma.taxonomyTerm.count({ where: { id: { in: [used.id, unused.id] } } })).toBe(2);

    state.unlocked = true;
    const unlockedUsed = await deleteTerm(used.id);
    expect(unlockedUsed.ok).toBe(false);
    expect(unlockedUsed.error).toMatch(/^1 record uses this\./);
    expect(await deleteTerm(unused.id)).toMatchObject({ ok: true });
    expect(await prisma.taxonomyTerm.count({ where: { id: unused.id } })).toBe(0);
    expect(await prisma.taxonomyTerm.count({ where: { id: used.id } })).toBe(1);
  });

  it("still deletes an unused term of another kind while locked", async () => {
    const category = await prisma.taxonomyTerm.create({
      data: { ownerId, kind: "FACT_CATEGORY", slug: "unused-for-test", label: "Unused" },
    });

    expect(await deleteTerm(category.id)).toMatchObject({ ok: true });
    expect(await prisma.taxonomyTerm.count({ where: { id: category.id } })).toBe(0);
  });

  it("counts custom-field values the same way", async () => {
    const [onContacts, onProfiles] = await Promise.all([
      prisma.customFieldDefinition.create({
        data: { ownerId, entity: "CONTACT", key: "origin", label: "Origin", fieldType: "TEXT", sortOrder: 0 },
      }),
      prisma.customFieldDefinition.create({
        data: { ownerId, entity: "ROMANTIC", key: "vibe", label: "Vibe", fieldType: "TEXT", sortOrder: 0 },
      }),
    ]);
    await prisma.customFieldValue.createMany({
      data: [
        { ownerId, definitionId: onContacts.id, entityType: "CONTACT", entityId: publicId, value: "a" },
        { ownerId, definitionId: onContacts.id, entityType: "CONTACT", entityId: privateId, value: "b" },
        { ownerId, definitionId: onProfiles.id, entityType: "ROMANTIC", entityId: privateId, value: "c" },
      ],
    });

    const locked = await valueCountsByDefinition(ownerId, { enabled: true, unlocked: false });
    expect(locked.get(onContacts.id)).toBe(1);
    expect(locked.get(onProfiles.id)).toBeUndefined();

    const unlocked = await valueCountsByDefinition(ownerId, { enabled: true, unlocked: true });
    expect(unlocked.get(onContacts.id)).toBe(2);
    expect(unlocked.get(onProfiles.id)).toBe(1);
  });
});
