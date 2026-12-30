import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

/**
 * Quick add run through the action itself, at nine in the morning.
 *
 * A day without a time was stored as noon whatever the clock said, and a
 * conversation in the future is not contact, so what was logged over breakfast
 * left the person overdue until lunch.
 */

const state = vi.hoisted(() => ({ ownerId: "" }));
const TZ = "America/New_York";

vi.mock("@/server/db/client", async () => {
  const { prisma: client } = await import("./db");
  return { prisma: client };
});
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({ user: { id: state.ownerId }, prefs: {}, timezone: TZ }),
}));

const { confirmQuickAdd } = await import("@/server/actions/quick-add");

describe.skipIf(!hasTestDatabase)("a quick add before noon", () => {
  const NINE_AM = new Date("2026-12-30T14:00:00Z");

  beforeEach(async () => {
    await reset();
    state.ownerId = (await createTestUser()).id;
    vi.useFakeTimers({ toFake: ["Date"], now: NINE_AM });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function log(contactId: string, date: string) {
    const form = new FormData();
    form.set("title", "Coffee");
    form.set("date", date);
    form.set("contactIds", contactId);
    expect((await confirmQuickAdd(form)).ok).toBe(true);
    return prisma.contact.findUniqueOrThrow({ where: { id: contactId } });
  }

  it("counts as contact today", async () => {
    const sarah = await prisma.contact.create({ data: { ownerId: state.ownerId, firstName: "Sarah" } });
    expect((await log(sarah.id, "2026-12-30")).lastInteractionAt).toEqual(NINE_AM);
  });

  it("still leaves tomorrow's out", async () => {
    const sarah = await prisma.contact.create({ data: { ownerId: state.ownerId, firstName: "Sarah" } });
    expect((await log(sarah.id, "2026-12-31")).lastInteractionAt).toBeNull();
  });
});
