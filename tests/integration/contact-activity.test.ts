import { afterAll, beforeEach, describe, expect, it } from "vitest";
import {
  createTestUser,
  daysAgo,
  daysFromNow,
  hasTestDatabase,
  prisma,
  reset,
} from "./db";
import {
  participantsOf,
  recomputeContactActivity,
  refreshStartedInteractions,
  refreshStartedSpans,
  repairSnoozedReminders,
  resequenceDateEntries,
} from "@/server/services/contact-activity";

/**
 * The rules that make historical entry safe.
 *
 * Logging something you did three months ago must not look like you spoke
 * today — that would quietly clear the person off the overdue list, which is
 * the one thing this app exists to get right.
 */
describe.skipIf(!hasTestDatabase)("recomputeContactActivity", () => {
  let ownerId: string;

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function makeContact(overrides: Partial<{ cadenceDays: number | null; createdAt: Date }> = {}) {
    return prisma.contact.create({
      data: {
        ownerId,
        firstName: "Sam",
        cadenceDays: overrides.cadenceDays === undefined ? 30 : overrides.cadenceDays,
        createdAt: overrides.createdAt ?? daysAgo(400),
      },
    });
  }

  async function logInteraction(contactIds: string[], occurredAt: Date) {
    const interaction = await prisma.interaction.create({
      data: {
        ownerId,
        occurredAt,
        title: `logged for ${occurredAt.toISOString()}`,
        participants: { create: contactIds.map((contactId) => ({ contactId })) },
      },
    });
    await prisma.$transaction((tx) => recomputeContactActivity(tx, contactIds));
    return interaction;
  }

  const read = (id: string) =>
    prisma.contact.findUniqueOrThrow({
      where: { id },
      select: { lastInteractionAt: true, nextTouchAt: true },
    });

  it("sets last contact from the only interaction", async () => {
    const contact = await makeContact();
    const when = daysAgo(10);
    await logInteraction([contact.id], when);

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(when.getTime());
  });

  it("does NOT move last contact backwards when you backfill an older interaction", async () => {
    const contact = await makeContact();
    const recent = daysAgo(5);
    await logInteraction([contact.id], recent);

    // The regression this whole service exists to prevent.
    await logInteraction([contact.id], daysAgo(90));

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(recent.getTime());
  });

  it("keeps an overdue contact overdue after backfilling old history", async () => {
    const contact = await makeContact({ cadenceDays: 30 });
    await logInteraction([contact.id], daysAgo(60));
    const before = await read(contact.id);
    expect(before.nextTouchAt!.getTime()).toBeLessThan(Date.now());

    await logInteraction([contact.id], daysAgo(200));

    const after = await read(contact.id);
    expect(after.nextTouchAt!.getTime()).toBeLessThan(Date.now());
    expect(after.nextTouchAt!.getTime()).toBe(before.nextTouchAt!.getTime());
  });

  it("advances last contact when the new interaction really is the newest", async () => {
    const contact = await makeContact();
    await logInteraction([contact.id], daysAgo(90));
    const newest = daysAgo(2);
    await logInteraction([contact.id], newest);

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(newest.getTime());
  });

  it("falls back to the previous interaction when the newest is deleted", async () => {
    const contact = await makeContact();
    const older = daysAgo(40);
    await logInteraction([contact.id], older);
    const newest = await logInteraction([contact.id], daysAgo(3));

    await prisma.interaction.delete({ where: { id: newest.id } });
    await prisma.$transaction((tx) => recomputeContactActivity(tx, [contact.id]));

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(older.getTime());
  });

  it("clears last contact when every interaction is gone", async () => {
    const contact = await makeContact();
    const only = await logInteraction([contact.id], daysAgo(10));

    await prisma.interaction.delete({ where: { id: only.id } });
    await prisma.$transaction((tx) => recomputeContactActivity(tx, [contact.id]));

    const after = await read(contact.id);
    expect(after.lastInteractionAt).toBeNull();
  });

  it("ignores future-dated interactions — a planned dinner is not a past one", async () => {
    const contact = await makeContact();
    const past = daysAgo(20);
    await logInteraction([contact.id], past);
    await logInteraction([contact.id], daysFromNow(7));

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(past.getTime());
  });

  it("leaves last contact null when the only interaction is in the future", async () => {
    const contact = await makeContact();
    await logInteraction([contact.id], daysFromNow(3));

    const after = await read(contact.id);
    expect(after.lastInteractionAt).toBeNull();
  });

  it("updates every participant of a group interaction", async () => {
    const a = await makeContact();
    const b = await makeContact();
    const when = daysAgo(6);
    await logInteraction([a.id, b.id], when);

    expect((await read(a.id)).lastInteractionAt?.getTime()).toBe(when.getTime());
    expect((await read(b.id)).lastInteractionAt?.getTime()).toBe(when.getTime());
  });

  it("does not leak activity between contacts who share nothing", async () => {
    const a = await makeContact();
    const b = await makeContact();
    await logInteraction([a.id], daysAgo(4));

    expect((await read(b.id)).lastInteractionAt).toBeNull();
  });

  it("leaves nextTouchAt null when the contact has no cadence", async () => {
    const contact = await makeContact({ cadenceDays: null });
    await logInteraction([contact.id], daysAgo(5));

    const after = await read(contact.id);
    expect(after.lastInteractionAt).not.toBeNull();
    expect(after.nextTouchAt).toBeNull();
  });

  it("counts the cadence forward from the real last interaction", async () => {
    const contact = await makeContact({ cadenceDays: 30 });
    const last = daysAgo(10);
    await logInteraction([contact.id], last);

    const after = await read(contact.id);
    expect(after.nextTouchAt!.getTime()).toBe(last.getTime() + 30 * 86_400_000);
  });

  it("is a no-op when nothing changed, so re-running is safe", async () => {
    const contact = await makeContact();
    await logInteraction([contact.id], daysAgo(9));
    const first = await read(contact.id);

    await prisma.$transaction((tx) => recomputeContactActivity(tx, [contact.id]));
    const second = await read(contact.id);

    expect(second.lastInteractionAt?.getTime()).toBe(first.lastInteractionAt?.getTime());
    expect(second.nextTouchAt?.getTime()).toBe(first.nextTouchAt?.getTime());
  });

  it("tolerates an empty or unknown id list", async () => {
    await expect(
      prisma.$transaction((tx) => recomputeContactActivity(tx, [])),
    ).resolves.toBeUndefined();
    await expect(
      prisma.$transaction((tx) => recomputeContactActivity(tx, ["does-not-exist"])),
    ).resolves.toBeUndefined();
  });

  it("participantsOf returns each contact once", async () => {
    const a = await makeContact();
    const b = await makeContact();
    const one = await logInteraction([a.id, b.id], daysAgo(3));
    const two = await logInteraction([a.id], daysAgo(2));

    const ids = await prisma.$transaction((tx) => participantsOf(tx, [one.id, two.id]));
    expect([...ids].sort()).toEqual([a.id, b.id].sort());
  });
});

describe.skipIf(!hasTestDatabase)("resequenceDateEntries", () => {
  let ownerId: string;

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("renumbers by when the date happened, not when it was entered", async () => {
    const contact = await prisma.contact.create({
      data: { ownerId, firstName: "Robin", isRomantic: true },
    });

    async function addDate(occurredAt: Date, sequence: number) {
      const interaction = await prisma.interaction.create({
        data: { ownerId, occurredAt, participants: { create: [{ contactId: contact.id }] } },
      });
      return prisma.dateEntry.create({
        data: { ownerId, contactId: contact.id, interactionId: interaction.id, sequence },
      });
    }

    const first = await addDate(daysAgo(30), 1);
    const second = await addDate(daysAgo(10), 2);
    // A date remembered later, but which actually happened between the two.
    const forgotten = await addDate(daysAgo(20), 3);

    await prisma.$transaction((tx) => resequenceDateEntries(tx, contact.id));

    const sequences = Object.fromEntries(
      (
        await prisma.dateEntry.findMany({
          where: { contactId: contact.id },
          select: { id: true, sequence: true },
        })
      ).map((d) => [d.id, d.sequence]),
    );

    expect(sequences[first.id]).toBe(1);
    expect(sequences[forgotten.id]).toBe(2);
    expect(sequences[second.id]).toBe(3);
  });
});

/**
 * Interactions with an end day — a trip, a weekend away.
 *
 * The end is what the cadence counts from, from the moment the interaction has
 * started. Every case below is a way that could move a reminder to the wrong
 * day: counting a trip that has not begun, reading the end day in the wrong
 * zone, or never noticing that a trip logged ahead of time has now started.
 */
describe.skipIf(!hasTestDatabase)("recomputeContactActivity with an end date", () => {
  /** Ahead of UTC, so a day here ends *before* it does in UTC or New York. */
  const TZ = "Pacific/Auckland";
  const NOW = new Date("2026-12-09T15:00:00.000Z");
  const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

  let ownerId: string;

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;
    await prisma.userPreference.create({ data: { userId: ownerId, timezone: TZ } });
  });

  async function makeContact(cadenceDays: number | null = 30) {
    return prisma.contact.create({
      data: { ownerId, firstName: "Sam", cadenceDays, createdAt: new Date("2025-01-01T00:00:00.000Z") },
    });
  }

  async function log(contactIds: string[], occurredAt: Date, endsOn: string | null = null) {
    return prisma.interaction.create({
      data: {
        ownerId,
        occurredAt,
        endsOn: endsOn ? day(endsOn) : null,
        participants: { create: contactIds.map((contactId) => ({ contactId })) },
      },
    });
  }

  const recompute = (ids: string[], now = NOW) =>
    prisma.$transaction((tx) => recomputeContactActivity(tx, ids, now));

  const read = (id: string) =>
    prisma.contact.findUniqueOrThrow({
      where: { id },
      select: { lastInteractionAt: true, nextTouchAt: true },
    });

  it("counts a finished trip from its last day, in the owner's zone", async () => {
    const contact = await makeContact(30);
    await log([contact.id], new Date("2026-11-20T02:00:00.000Z"), "2026-11-27");
    await recompute([contact.id]);

    const after = await read(contact.id);
    // Noon on the 27th in Auckland (UTC+13 in November) is 23:00 UTC on the 26th.
    expect(after.lastInteractionAt?.toISOString()).toBe("2026-11-26T23:00:00.000Z");
    expect(after.nextTouchAt?.toISOString()).toBe("2026-12-26T23:00:00.000Z");
  });

  it("counts the end of a trip that is still under way", async () => {
    const contact = await makeContact(30);
    await log([contact.id], new Date("2026-12-07T02:00:00.000Z"), "2026-12-14");
    await recompute([contact.id]);

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.toISOString()).toBe("2026-12-13T23:00:00.000Z");
    // Not overdue while away together, and not until a cadence after parting.
    expect(after.nextTouchAt!.getTime()).toBeGreaterThan(NOW.getTime() + 30 * 86_400_000);
  });

  it("does not count a trip that has not started, end date and all", async () => {
    const contact = await makeContact(30);
    const before = new Date("2026-11-01T02:00:00.000Z");
    await log([contact.id], before);
    await log([contact.id], new Date("2026-12-20T02:00:00.000Z"), "2026-12-27");
    await recompute([contact.id]);

    expect((await read(contact.id)).lastInteractionAt?.getTime()).toBe(before.getTime());
  });

  it("keeps a later single interaction over an older trip's end", async () => {
    const contact = await makeContact();
    await log([contact.id], new Date("2026-11-20T02:00:00.000Z"), "2026-11-27");
    const coffee = new Date("2026-12-05T02:00:00.000Z");
    await log([contact.id], coffee);
    await recompute([contact.id]);

    expect((await read(contact.id)).lastInteractionAt?.getTime()).toBe(coffee.getTime());
  });

  it("falls back to the interaction before it when the trip is deleted", async () => {
    const contact = await makeContact();
    const older = new Date("2026-10-01T02:00:00.000Z");
    await log([contact.id], older);
    const trip = await log([contact.id], new Date("2026-11-20T02:00:00.000Z"), "2026-11-27");
    await recompute([contact.id]);

    await prisma.interaction.delete({ where: { id: trip.id } });
    await recompute([contact.id]);

    expect((await read(contact.id)).lastInteractionAt?.getTime()).toBe(older.getTime());
  });

  it("leaves an interaction with no end exactly where it was", async () => {
    const contact = await makeContact(30);
    const when = new Date("2026-11-20T02:00:00.000Z");
    await log([contact.id], when);
    await recompute([contact.id]);

    const after = await read(contact.id);
    expect(after.lastInteractionAt?.getTime()).toBe(when.getTime());
    expect(after.nextTouchAt?.getTime()).toBe(when.getTime() + 30 * 86_400_000);
  });

  it("gives each participant of a shared trip the same end", async () => {
    const a = await makeContact();
    const b = await makeContact();
    await log([a.id, b.id], new Date("2026-11-20T02:00:00.000Z"), "2026-11-27");
    await log([b.id], new Date("2026-12-01T02:00:00.000Z"));
    await recompute([a.id, b.id]);

    expect((await read(a.id)).lastInteractionAt?.toISOString()).toBe("2026-11-26T23:00:00.000Z");
    expect((await read(b.id)).lastInteractionAt?.toISOString()).toBe("2026-12-01T02:00:00.000Z");
  });

  describe("refreshStartedInteractions", () => {
    const refresh = (now = NOW) =>
      prisma.$transaction((tx) => refreshStartedInteractions(tx, now));

    it("counts something logged ahead once its time has come", async () => {
      // A quick add at nine in the morning, stored as that day's noon.
      const contact = await makeContact(30);
      const before = new Date("2026-10-01T02:00:00.000Z");
      const noon = new Date("2026-12-08T17:00:00.000Z");
      const nine = new Date("2026-12-08T14:00:00.000Z");
      await log([contact.id], before);
      await log([contact.id], noon);
      await recompute([contact.id], nine);

      // Not before its time.
      expect(await refresh(nine)).toBe(0);
      expect((await read(contact.id)).lastInteractionAt).toEqual(before);

      expect(await refresh(noon)).toBe(1);
      const after = await read(contact.id);
      expect(after.lastInteractionAt).toEqual(noon);
      expect(after.nextTouchAt?.getTime()).toBe(noon.getTime() + 30 * 86_400_000);
      expect(await refresh(noon)).toBe(0);
    });

    it("counts it for somebody with nothing logged before", async () => {
      const contact = await makeContact(30);
      const when = new Date("2026-12-08T17:00:00.000Z");
      await log([contact.id], when);
      await recompute([contact.id], new Date("2026-12-08T14:00:00.000Z"));
      expect((await read(contact.id)).lastInteractionAt).toBeNull();

      expect(await refresh()).toBe(1);
      expect((await read(contact.id)).lastInteractionAt).toEqual(when);
    });

    it("leaves a backdated log and a trip under way alone", async () => {
      const contact = await makeContact(30);
      await log([contact.id], new Date("2026-12-07T02:00:00.000Z"), "2026-12-14");
      await log([contact.id], new Date("2026-03-01T02:00:00.000Z"));
      await recompute([contact.id]);
      const before = await read(contact.id);

      expect(await refresh()).toBe(0);
      expect(await read(contact.id)).toEqual(before);
    });
  });

  describe("refreshStartedSpans", () => {
    it("picks up a trip logged ahead of time once it has started", async () => {
      const contact = await makeContact(30);
      const before = new Date("2026-10-01T02:00:00.000Z");
      await log([contact.id], before);
      await log([contact.id], new Date("2026-12-08T02:00:00.000Z"), "2026-12-15");
      // Worked out while the trip was still ahead, as the save would have.
      await recompute([contact.id], new Date("2026-12-01T00:00:00.000Z"));
      expect((await read(contact.id)).lastInteractionAt?.getTime()).toBe(before.getTime());

      const refreshed = await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW));

      expect(refreshed).toBe(1);
      expect((await read(contact.id)).lastInteractionAt?.toISOString()).toBe(
        "2026-12-14T23:00:00.000Z",
      );
    });

    it("picks up a trip that starts while an earlier one is still counted", async () => {
      // 1-8 December already counted, 5-12 December logged ahead. The stored
      // last contact is the 8th, which is *after* the second trip's start, so
      // a check against the start never fired and a three-day cadence came due
      // on the 11th, in the middle of the second trip.
      const contact = await makeContact(3);
      await log([contact.id], new Date("2026-12-01T02:00:00.000Z"), "2026-12-08");
      await log([contact.id], new Date("2026-12-05T02:00:00.000Z"), "2026-12-12");
      await recompute([contact.id], new Date("2026-12-03T00:00:00.000Z"));
      expect((await read(contact.id)).lastInteractionAt?.toISOString()).toBe(
        "2026-12-07T23:00:00.000Z",
      );

      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(1);

      const after = await read(contact.id);
      expect(after.lastInteractionAt?.toISOString()).toBe("2026-12-11T23:00:00.000Z");
      expect(after.nextTouchAt?.toISOString()).toBe("2026-12-14T23:00:00.000Z");
      // And the pass after that has nothing left to do.
      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
    });

    it("does not count a contact whose later single interaction already stands", async () => {
      // Inside the loose SQL window, outside the exact one: the coffee on the
      // 8th is later than the trip's end on the 7th.
      const contact = await makeContact();
      await log([contact.id], new Date("2026-12-01T02:00:00.000Z"), "2026-12-07");
      await log([contact.id], new Date("2026-12-08T02:00:00.000Z"));
      await recompute([contact.id]);

      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
    });

    it("finds nothing to do on the next pass", async () => {
      const contact = await makeContact();
      await log([contact.id], new Date("2026-12-08T02:00:00.000Z"), "2026-12-15");
      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(1);
      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
    });

    it("leaves alone a trip that has not started and a contact already up to date", async () => {
      const ahead = await makeContact();
      await log([ahead.id], new Date("2026-12-20T02:00:00.000Z"), "2026-12-27");
      const current = await makeContact();
      await log([current.id], new Date("2026-11-20T02:00:00.000Z"), "2026-11-27");
      await recompute([current.id]);

      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
      expect((await read(ahead.id)).lastInteractionAt).toBeNull();
    });

    describe("a last contact stored under the old end-of-day rule", () => {
      // A trip ending 1 December in Auckland (UTC+13): the old rule stored its
      // last millisecond, the current one its noon.
      const LEGACY = new Date("2026-12-01T10:59:59.999Z");
      const NOON = "2026-11-30T23:00:00.000Z";

      async function legacyContact(cadenceDays: number) {
        const contact = await makeContact(cadenceDays);
        await log([contact.id], new Date("2026-11-25T02:00:00.000Z"), "2026-12-01");
        const nextTouchAt = new Date(LEGACY.getTime() + cadenceDays * 86_400_000);
        await prisma.contact.update({
          where: { id: contact.id },
          data: { lastInteractionAt: LEGACY, nextTouchAt },
        });
        return { contact, nextTouchAt };
      }

      it("is moved to noon while the reminder is still well ahead", async () => {
        const { contact } = await legacyContact(30);

        expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(1);

        const after = await read(contact.id);
        expect(after.lastInteractionAt?.toISOString()).toBe(NOON);
        expect(after.nextTouchAt?.toISOString()).toBe("2026-12-30T23:00:00.000Z");
        expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
      });

      it("is left alone once the reminder is due, so it is not sent twice", async () => {
        // The delivery key is the full nextTouchAt timestamp: moving one that
        // has gone out would make it a new reminder.
        const now = new Date("2026-12-10T00:00:00.000Z");
        const { contact, nextTouchAt } = await legacyContact(7);

        expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, now))).toBe(0);

        const after = await read(contact.id);
        expect(after.lastInteractionAt?.getTime()).toBe(LEGACY.getTime());
        expect(after.nextTouchAt?.getTime()).toBe(nextTouchAt.getTime());
      });

      it("is left alone when the reminder is inside the two-day margin", async () => {
        const now = new Date("2026-12-07T00:00:00.000Z");
        const { contact } = await legacyContact(7);

        expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, now))).toBe(0);
        expect((await read(contact.id)).lastInteractionAt?.getTime()).toBe(LEGACY.getTime());
      });
    });

    it("does not go looking for interactions that have no end", async () => {
      // A future-dated single interaction arriving is the gap that existed
      // before end dates and is deliberately not widened into here.
      const contact = await makeContact();
      await log([contact.id], new Date("2026-12-08T02:00:00.000Z"));

      expect(await prisma.$transaction((tx) => refreshStartedSpans(tx, NOW))).toBe(0);
    });
  });
});

describe.skipIf(!hasTestDatabase)("repairSnoozedReminders", () => {
  const NOW = new Date("2026-06-15T16:00:00.000Z");
  const DAY = 86_400_000;
  let ownerId: string;

  beforeEach(async () => {
    await reset();
    ownerId = (await createTestUser()).id;
  });

  /** A contact as the old rule stored them: due a cadence after the snooze. */
  async function snoozed(cadenceDays: number, snoozedUntil: Date, lastSpoke: Date) {
    const contact = await prisma.contact.create({
      data: {
        ownerId,
        firstName: "Sam",
        cadenceDays,
        snoozedUntil,
        lastInteractionAt: lastSpoke,
        nextTouchAt: new Date(snoozedUntil.getTime() + cadenceDays * DAY),
      },
    });
    await prisma.interaction.create({
      data: {
        ownerId,
        occurredAt: lastSpoke,
        title: "Coffee",
        participants: { create: [{ contactId: contact.id }] },
      },
    });
    return contact;
  }

  const repair = () => prisma.$transaction((tx) => repairSnoozedReminders(tx, NOW));
  const nextTouch = async (id: string) =>
    (await prisma.contact.findUniqueOrThrow({ where: { id } })).nextTouchAt?.toISOString();

  it("moves a reminder back to the end of the snooze, once", async () => {
    const contact = await snoozed(
      90, new Date("2026-06-20T04:00:00.000Z"), new Date("2026-03-01T12:00:00.000Z"),
    );

    expect(await repair()).toBe(1);
    expect(await nextTouch(contact.id)).toBe("2026-06-20T04:00:00.000Z");
    expect(await repair()).toBe(0);
  });

  it("makes someone due when their snooze has already ended", async () => {
    const contact = await snoozed(
      90, new Date("2026-06-01T04:00:00.000Z"), new Date("2026-02-01T12:00:00.000Z"),
    );

    expect(await repair()).toBe(1);
    expect(await nextTouch(contact.id)).toBe("2026-06-01T04:00:00.000Z");
  });

  it("leaves a reminder that is due or nearly due, so it is not sent twice", async () => {
    // Stored reminders of 14 June (passed) and 16 June (inside the margin).
    const passed = await snoozed(
      7, new Date("2026-06-07T04:00:00.000Z"), new Date("2026-05-01T12:00:00.000Z"),
    );
    const near = await snoozed(
      7, new Date("2026-06-09T04:00:00.000Z"), new Date("2026-05-01T12:00:00.000Z"),
    );

    expect(await repair()).toBe(0);
    expect(await nextTouch(passed.id)).toBe("2026-06-14T04:00:00.000Z");
    expect(await nextTouch(near.id)).toBe("2026-06-16T04:00:00.000Z");
  });
});
