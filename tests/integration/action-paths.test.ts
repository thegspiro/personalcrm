import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, prisma, reset } from "./db";

/**
 * Faults found by reading every action and query against what it promises.
 * Each case is one that went wrong with nothing on screen to say so: a row
 * that vanished, a value nobody typed, or a search that found nobody.
 */
const session = vi.hoisted(() => ({
  ownerId: "",
  unlocked: true,
  timezone: "America/New_York",
}));

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({
    user: { id: session.ownerId, role: "ADMIN" },
    prefs: {},
    timezone: session.timezone,
  }),
}));
vi.mock("@/server/privacy/lock", () => ({
  requireUnlocked: async () =>
    session.unlocked ? { ok: true } : { ok: false, error: "locked" },
  getPrivacyState: async () => ({ enabled: !session.unlocked, unlocked: session.unlocked }),
  recordProtectedReadActivity: async () => ({ ok: true }),
}));

const contacts = await import("@/server/actions/contacts");
const details = await import("@/server/actions/details");
const dating = await import("@/server/actions/dating");
const interactions = await import("@/server/actions/interactions");
const { searchPalette } = await import("@/server/actions/quick-add");
const { mergeDuplicate } = await import("@/server/actions/duplicates");
const dashboard = await import("@/server/queries/dashboard");
const { listContacts } = await import("@/server/queries/contacts");
const { buildTimeline } = await import("@/server/queries/timeline");

const NEW_YORK = "America/New_York";

function form(values: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) {
    for (const item of [value].flat()) data.append(key, item);
  }
  return data;
}

function person(data: object = {}) {
  return prisma.contact.create({
    data: { ownerId: session.ownerId, firstName: "Jane", lastName: "Doe", ...data } as never,
  });
}

function logged(contactIds: string[], data: object = {}) {
  return prisma.interaction.create({
    data: {
      ownerId: session.ownerId,
      occurredAt: new Date(),
      participants: { create: contactIds.map((contactId) => ({ contactId })) },
      ...data,
    } as never,
  });
}

function freezeAt(instant: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
}

async function profileOf(contactId: string) {
  return prisma.romanticProfile.findUniqueOrThrow({ where: { contactId } });
}

const day = (value: Date | null) => value?.toISOString().slice(0, 10) ?? null;

beforeEach(async () => {
  vi.useRealTimers();
  await reset();
  session.unlocked = true;
  session.timezone = NEW_YORK;
  session.ownerId = (await createTestUser()).id;
});

describe("patching a person", () => {
  it("writes only the columns the quick controls own", async () => {
    const jane = await person();
    await contacts
      .patchContact(jane.id, {
        isPrivate: true,
        firstName: "Someone else",
        lastInteractionAt: new Date(),
      } as never)
      .catch(() => {});
    const row = await prisma.contact.findUniqueOrThrow({ where: { id: jane.id } });
    expect([row.isPrivate, row.firstName, row.lastInteractionAt]).toEqual([false, "Jane", null]);
  });

  it("still takes the ones they do", async () => {
    const jane = await person();
    expect(await contacts.patchContact(jane.id, { isFavorite: true })).toMatchObject({ ok: true });
    const row = await prisma.contact.findUniqueOrThrow({ where: { id: jane.id } });
    expect(row.isFavorite).toBe(true);
  });
});

describe("deleting a person", () => {
  it("takes what was logged with them alone, and keeps what others shared", async () => {
    const jane = await person();
    const bob = await person({ firstName: "Bob" });
    const alone = await logged([jane.id]);
    const together = await logged([jane.id, bob.id]);
    const field = await prisma.customFieldDefinition.create({
      data: {
        ownerId: session.ownerId,
        entity: "INTERACTION",
        key: "mood",
        label: "Mood",
        fieldType: "TEXT",
      },
    });
    for (const entityId of [alone.id, together.id]) {
      await prisma.customFieldValue.create({
        data: { ownerId: session.ownerId, definitionId: field.id, entityType: "INTERACTION", entityId, value: "good" } as never,
      });
    }

    expect(await contacts.deleteContact(jane.id)).toMatchObject({ ok: true });

    const left = await prisma.interaction.findMany({ select: { id: true } });
    expect(left.map((row) => row.id)).toEqual([together.id]);
    const values = await prisma.customFieldValue.findMany({ select: { entityId: true } });
    expect(values.map((row) => row.entityId)).toEqual([together.id]);
  });
});

describe("merging two people", () => {
  it("keeps the dating profile reachable and the allergy status true", async () => {
    const winner = await person();
    const loser = await person({
      isRomantic: true,
      allergyStatus: "KNOWN",
      romanticProfile: { create: {} },
      dietaryNeeds: { create: { kind: "ALLERGY", label: "Peanuts" } },
    });
    expect(await mergeDuplicate(form({ winnerId: winner.id, loserId: loser.id }))).toMatchObject({
      ok: true,
    });
    const kept = await prisma.contact.findUniqueOrThrow({
      where: { id: winner.id },
      include: { dietaryNeeds: true, romanticProfile: true },
    });
    expect(kept.isRomantic).toBe(true);
    expect(kept.allergyStatus).toBe("KNOWN");
    expect(kept.dietaryNeeds).toHaveLength(1);
    expect(kept.romanticProfile).not.toBeNull();
  });

  it("numbers the dates of both in order, and leaves one primary number", async () => {
    const winner = await person({
      isRomantic: true,
      methods: { create: { value: "555-0100", isPrimary: true } },
    });
    const loser = await person({
      isRomantic: true,
      methods: { create: { value: "555-0199", isPrimary: true } },
    });
    await dating.createDateEntry(form({ contactId: winner.id, occurredAt: "2026-06-20T19:00" }));
    await dating.createDateEntry(form({ contactId: loser.id, occurredAt: "2026-06-10T19:00" }));
    // Two profiles are refused; dates logged before a profile was filled in are not.
    await prisma.romanticProfile.delete({ where: { contactId: loser.id } });

    expect(await mergeDuplicate(form({ winnerId: winner.id, loserId: loser.id }))).toMatchObject({
      ok: true,
    });

    const dates = await prisma.dateEntry.findMany({
      orderBy: { interaction: { occurredAt: "asc" } },
    });
    expect(dates.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(
      await prisma.contactMethod.count({ where: { contactId: winner.id, isPrimary: true } }),
    ).toBe(1);
  });
});

describe("home", () => {
  it("shows tasks and ideas about nobody while the lock is closed", async () => {
    const hidden = await person({ isPrivate: true });
    await prisma.task.createMany({
      data: [
        { ownerId: session.ownerId, title: "Renew passport" },
        { ownerId: session.ownerId, title: "Secret", contactId: hidden.id },
      ],
    });
    await prisma.idea.createMany({
      data: [
        { ownerId: session.ownerId, content: "Learn to bake" },
        { ownerId: session.ownerId, content: "Secret", contactId: hidden.id },
      ],
    });
    session.unlocked = false;

    const tasks = await dashboard.getOpenTasks(session.ownerId);
    const ideas = await dashboard.getOpenIdeas(session.ownerId);
    const stats = await dashboard.getStats(session.ownerId, NEW_YORK);
    expect(tasks.map((task) => task.title)).toEqual(["Renew passport"]);
    expect(ideas.map((idea) => idea.content)).toEqual(["Learn to bake"]);
    expect([stats.openTasks, stats.openIdeas]).toEqual([1, 1]);
  });

  it("starts the month at midnight where the account is", async () => {
    freezeAt("2026-06-15T16:00:00Z");
    // 9pm on 31 May, then 9am on 1 June, in New York.
    await logged([], { occurredAt: new Date("2026-06-01T01:00:00Z") });
    await logged([], { occurredAt: new Date("2026-06-01T13:00:00Z") });
    const stats = await dashboard.getStats(session.ownerId, NEW_YORK);
    expect(stats.interactionsThisMonth).toBe(1);
  });
});

describe("the timeline", () => {
  it("files a late evening under the day it happened", async () => {
    const jane = await person();
    await logged([jane.id], { occurredAt: new Date("2026-06-11T01:00:00Z") });
    const on = async (key: string) => {
      const date = new Date(`${key}T00:00:00Z`);
      return (await buildTimeline(session.ownerId, NEW_YORK, { from: date, to: date })).length;
    };
    expect([await on("2026-06-10"), await on("2026-06-11")]).toEqual([1, 0]);
  });

  it("finds an entry by the place it happened", async () => {
    const jane = await person();
    const cafe = await prisma.location.create({
      data: { ownerId: session.ownerId, name: "Corner Cafe", normalizedName: "corner cafe" },
    });
    await logged([jane.id], { title: "Lunch", locationId: cafe.id });
    expect(await buildTimeline(session.ownerId, NEW_YORK, { search: "corner" })).toHaveLength(1);
  });
});

describe("searching for someone by their full name", () => {
  it("finds them in the palette, the people list, the side pane and the timeline", async () => {
    const jane = await person();
    await person({ firstName: "Jane", lastName: "Smith" });
    await logged([jane.id], { title: "Lunch" });

    const palette = await searchPalette("Jane Doe");
    expect(palette.data?.people.map((row) => row.id)).toEqual([jane.id]);
    const list = await listContacts(session.ownerId, { search: "Jane Doe" }, NEW_YORK);
    expect(list.total).toBe(1);
    expect(JSON.stringify((await contacts.searchPeople("Jane Doe")).data)).toContain(jane.id);
    expect(await buildTimeline(session.ownerId, NEW_YORK, { search: "Jane Doe" })).toHaveLength(1);
  });
});

describe("the first date", () => {
  async function twoDates() {
    const jane = await person({ isRomantic: true });
    const first = await dating.createDateEntry(
      form({ contactId: jane.id, occurredAt: "2026-06-10T19:00" }),
    );
    await dating.createDateEntry(form({ contactId: jane.id, occurredAt: "2026-06-20T19:00" }));
    return { jane, firstId: first.data!.id };
  }

  it("follows the log when its earliest date is corrected or removed", async () => {
    const { jane, firstId } = await twoDates();
    expect(day((await profileOf(jane.id)).firstDateOn)).toBe("2026-06-10");
    await dating.updateDateEntry(form({ id: firstId, occurredAt: "2026-06-12T19:00" }));
    expect(day((await profileOf(jane.id)).firstDateOn)).toBe("2026-06-12");
    await dating.deleteDateEntry(firstId);
    expect(day((await profileOf(jane.id)).firstDateOn)).toBe("2026-06-20");
  });

  it("follows it from the timeline's delete too", async () => {
    const { jane, firstId } = await twoDates();
    const entry = await prisma.dateEntry.findUniqueOrThrow({ where: { id: firstId } });
    await interactions.deleteInteraction(entry.interactionId);
    expect(day((await profileOf(jane.id)).firstDateOn)).toBe("2026-06-20");
  });

  it("leaves one set by hand alone", async () => {
    const jane = await person({
      isRomantic: true,
      romanticProfile: { create: { firstDateOn: new Date("2025-01-05") } },
    });
    await dating.createDateEntry(form({ contactId: jane.id, occurredAt: "2026-06-10T19:00" }));
    expect(day((await profileOf(jane.id)).firstDateOn)).toBe("2025-01-05");
  });
});

describe("a day nobody typed", () => {
  it("ends a relationship today, not tomorrow, in the evening", async () => {
    freezeAt("2026-06-16T02:00:00Z"); // 10pm on the 15th in New York.
    const jane = await person({ isRomantic: true });
    await dating.endRelationship(form({ contactId: jane.id }));
    expect(day((await profileOf(jane.id)).endedOn)).toBe("2026-06-15");
  });

  it("settles a debt on the account's day", async () => {
    freezeAt("2026-06-16T02:00:00Z");
    const jane = await person();
    const debt = await prisma.debt.create({
      data: { ownerId: session.ownerId, contactId: jane.id, description: "Lunch", direction: "I_OWE_THEM", incurredOn: new Date("2026-06-01") } as never,
    });
    await details.settleDebt(debt.id, new Date());
    const row = await prisma.debt.findUniqueOrThrow({ where: { id: debt.id } });
    expect(day(row.settledOn)).toBe("2026-06-15");
  });
});

describe("references a form can carry", () => {
  it("refuses another account's category", async () => {
    const stranger = await createTestUser();
    const term = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId: stranger.id, kind: "CONTACT_CATEGORY" },
    });
    await contacts.createContact(form({ firstName: "Jane", categoryId: term.id }) as never);
    expect(await prisma.contact.count({ where: { categoryId: term.id } })).toBe(0);
  });

  it("refuses a life event on a private person while the lock is closed", async () => {
    const hidden = await person({ isPrivate: true });
    session.unlocked = false;
    const result = await details.createLifeEvent(
      form({ contactId: hidden.id, title: "Moved", date: "2026-01-01" }),
    );
    expect(result.ok).toBe(false);
    expect(await prisma.lifeEvent.count()).toBe(0);
  });
});

describe("editing a shared life event", () => {
  async function shared() {
    const jane = await person();
    const bob = await person({ firstName: "Bob" });
    const created = await details.createLifeEvent(
      form({
        contactId: jane.id,
        title: "Wedding",
        date: "2026-01-01",
        participantsPresent: "1",
        contactIds: bob.id,
      }),
    );
    expect(created.ok).toBe(true);
    const event = await prisma.lifeEvent.findFirstOrThrow();
    const others = async () =>
      (
        await prisma.lifeEventParticipant.findMany({
          where: { lifeEventId: event.id, contactId: { not: jane.id } },
        })
      ).map((row) => row.contactId);
    return { bob, event, others };
  }

  it("keeps everyone on it when the form never asked who was there", async () => {
    const { bob, event, others } = await shared();
    const result = await details.updateLifeEvent(
      form({ id: event.id, title: "The wedding", date: "2026-01-01" }),
    );
    expect(result.ok).toBe(true);
    expect(await others()).toEqual([bob.id]);
  });

  it("removes them when it asked and nobody was picked", async () => {
    const { event, others } = await shared();
    await details.updateLifeEvent(
      form({ id: event.id, title: "Wedding", date: "2026-01-01", participantsPresent: "1" }),
    );
    expect(await others()).toEqual([]);
  });
});
