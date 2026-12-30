import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

const state = vi.hoisted(() => ({ ownerId: "", unlocked: true }));

vi.mock("@/server/db/client", async () => {
  const { prisma: client } = await import("./db");
  return { prisma: client };
});
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({ enabled: !state.unlocked, unlocked: state.unlocked }),
  recordProtectedReadActivity: async () => ({ ok: true, expiresAt: null }),
}));
vi.mock("@/server/actions/helpers", async () => {
  const actual = await vi.importActual<typeof import("@/server/actions/helpers")>(
    "@/server/actions/helpers",
  );
  return { ...actual, owner: async () => ({ ownerId: state.ownerId, timezone: "UTC" }) };
});

const { getPeoplePane } = await import("@/server/queries/contacts");
const { searchPeople } = await import("@/server/actions/contacts");

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

describe.skipIf(!hasTestDatabase)("the list beside a person", () => {
  beforeEach(async () => {
    await reset();
    state.unlocked = true;
    state.ownerId = (await createTestUser()).id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("counts everyone due, past the rows it sends, and keeps coming up apart", async () => {
    await prisma.contact.createMany({
      data: [
        ...Array.from({ length: 53 }, (_, index) => ({
          ownerId: state.ownerId,
          firstName: `Due ${index}`,
          cadenceDays: 7,
          nextTouchAt: inDays(-index - 1),
        })),
        { ownerId: state.ownerId, firstName: "Soon", cadenceDays: 7, nextTouchAt: inDays(2) },
      ],
    });

    const pane = await getPeoplePane(state.ownerId, "UTC");
    expect(pane.dueTotal).toBe(53);
    expect(pane.soonTotal).toBe(1);
    expect(pane.due).toHaveLength(50);
    expect(pane.due[0]).toMatchObject({ firstName: "Due 52", due: "53d overdue" });
  });

  it("splits who is due from who is coming up", async () => {
    await prisma.contact.createMany({
      data: [
        { ownerId: state.ownerId, firstName: "Late", cadenceDays: 7, nextTouchAt: inDays(-3) },
        { ownerId: state.ownerId, firstName: "Soon", cadenceDays: 7, nextTouchAt: inDays(2) },
        { ownerId: state.ownerId, firstName: "Later", cadenceDays: 90, nextTouchAt: inDays(60) },
      ],
    });
    const pane = await getPeoplePane(state.ownerId, "UTC");
    expect(pane.due.map((person) => [person.firstName, person.due])).toEqual([["Late", "3d overdue"]]);
    expect(pane.soon.map((person) => [person.firstName, person.due])).toEqual([["Soon", "in 2 days"]]);
  });

  it("neither lists, counts nor finds a private person while the lock is closed", async () => {
    await prisma.contact.create({
      data: {
        ownerId: state.ownerId,
        firstName: "Hidden",
        occupation: "Falconer",
        isPrivate: true,
        cadenceDays: 7,
        nextTouchAt: inDays(-3),
      },
    });
    expect((await getPeoplePane(state.ownerId, "UTC")).dueTotal).toBe(1);
    expect((await searchPeople("falconer")).data?.total).toBe(1);

    state.unlocked = false;
    const pane = await getPeoplePane(state.ownerId, "UTC");
    expect(pane).toEqual({ due: [], soon: [], dueTotal: 0, soonTotal: 0 });
    expect((await searchPeople("falconer")).data).toEqual({ people: [], total: 0 });
  });

  it("does not find someone through a private fact while the lock is closed", async () => {
    await prisma.contact.create({
      data: {
        ownerId: state.ownerId,
        firstName: "Open",
        facts: { create: { content: "Keeps bees", isPrivate: true } },
      },
    });
    expect((await searchPeople("bees")).data?.total).toBe(1);
    state.unlocked = false;
    expect((await searchPeople("bees")).data?.total).toBe(0);
  });

  it("searches only this account, and treats blank or malformed input as no search", async () => {
    const other = await createTestUser();
    await prisma.contact.create({ data: { ownerId: other.id, firstName: "Stranger" } });
    await prisma.contact.create({
      data: { ownerId: state.ownerId, firstName: "Mine", occupation: "Baker", city: "Arlington" },
    });
    expect((await searchPeople("stranger")).data?.total).toBe(0);
    expect((await searchPeople("mine")).data?.people[0]).toMatchObject({
      firstName: "Mine",
      detail: "Baker · Arlington",
    });
    expect((await searchPeople("   ")).data).toEqual({ people: [], total: 0 });
    expect((await searchPeople({ evil: true } as unknown as string)).data).toEqual({
      people: [],
      total: 0,
    });
  });
});
