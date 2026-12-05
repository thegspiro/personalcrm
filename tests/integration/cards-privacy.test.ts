import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";
import { cardRecipientPrivacyWhere, type PrivacyScope } from "@/server/privacy/where";

/**
 * A card recipient with a private member is hidden while the lock is closed.
 *
 * The envelope and greeting names identify the people on the card, so the
 * recipient itself is withheld, and so is every count of recipients. The name
 * columns hold placeholder strings here; the encryption layer is not under test.
 */
const LOCKED: PrivacyScope = { enabled: true, unlocked: false };
const UNLOCKED: PrivacyScope = { enabled: true, unlocked: true };
const OFF: PrivacyScope = { enabled: false, unlocked: true };

describe.skipIf(!hasTestDatabase)("card recipient privacy", () => {
  let ownerId: string;
  let publicOnlyId: string;
  let mixedId: string;

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;

    const open = await prisma.contact.create({
      data: { ownerId, firstName: "Public", isPrivate: false },
    });
    const secret = await prisma.contact.create({
      data: { ownerId, firstName: "Secret", isPrivate: true },
    });

    const publicOnly = await prisma.cardRecipient.create({
      data: {
        ownerId,
        envelopeName: "placeholder-envelope-public",
        greetingName: "placeholder-greeting-public",
      },
    });
    const mixed = await prisma.cardRecipient.create({
      data: {
        ownerId,
        envelopeName: "placeholder-envelope-mixed",
        greetingName: "placeholder-greeting-mixed",
      },
    });
    await prisma.cardRecipientMember.createMany({
      data: [
        { recipientId: publicOnly.id, ownerId, contactId: open.id, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: open.id, sortOrder: 0 },
        { recipientId: mixed.id, ownerId, contactId: secret.id, sortOrder: 1 },
      ],
    });
    publicOnlyId = publicOnly.id;
    mixedId = mixed.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const recipients = (scope: PrivacyScope) =>
    prisma.cardRecipient.findMany({
      where: { ownerId, ...cardRecipientPrivacyWhere(scope) },
      orderBy: { createdAt: "asc" },
    });

  const total = (scope: PrivacyScope) =>
    prisma.cardRecipient.count({ where: { ownerId, ...cardRecipientPrivacyWhere(scope) } });

  it("hides a recipient with a private member while locked", async () => {
    const rows = await recipients(LOCKED);
    expect(rows.map((r) => r.id)).toEqual([publicOnlyId]);
  });

  it("shows every recipient when unlocked", async () => {
    const rows = await recipients(UNLOCKED);
    expect(rows.map((r) => r.id).sort()).toEqual([publicOnlyId, mixedId].sort());
  });

  it("shows every recipient when the lock is switched off", async () => {
    expect(await total(OFF)).toBe(2);
  });

  it("counts through the same fragment, so the total shifts only on unlock", async () => {
    expect(await total(LOCKED)).toBe(1);
    expect(await total(UNLOCKED)).toBe(2);
  });

  it("keeps a recipient with no members while locked", async () => {
    const empty = await prisma.cardRecipient.create({
      data: { ownerId, envelopeName: "placeholder-empty", greetingName: "placeholder-empty" },
    });
    const ids = (await recipients(LOCKED)).map((r) => r.id);
    expect(ids).toContain(empty.id);
  });
});
