import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

// The app's client, pointed at the throwaway database the rest of the suite
// uses. Without this the service writes to the development database, where the
// user this test just made does not exist.
vi.mock("@/server/db/client", async () => {
  const { prisma: client } = await import("./db");
  return { prisma: client };
});

const session = vi.hoisted(() => ({ ownerId: "" }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({
    user: { id: session.ownerId },
    prefs: {},
    timezone: "America/New_York",
  }),
}));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({ enabled: false, unlocked: true }),
  recordProtectedReadActivity: async () => {},
  requireUnlocked: async () => ({ ok: true }),
}));

const { createDateEntry } = await import("@/server/actions/dating");
const { deleteContact } = await import("@/server/actions/contacts");
const { buildCalendarFeed } = await import("@/server/queries/calendar-feed");
const { getFeedStatus, hashFeedToken, issueFeedToken, resolveFeed, revokeFeed } = await import(
  "@/server/services/calendar-feed"
);

/**
 * The calendar subscription, driven against real rows.
 *
 * The feed is fetched by Google or Apple with no session, so it can never be
 * unlocked. Everything below asserts the consequence: what a permanently
 * closed lock leaves in the document, and what it must never leave in it.
 */
describe.skipIf(!hasTestDatabase)("calendar subscription feed", () => {
  const TZ = "America/New_York";
  let ownerId: string;

  async function contact(over: Record<string, unknown> = {}) {
    return prisma.contact.create({
      data: {
        ownerId,
        firstName: "Robin",
        lastName: "Vale",
        birthDate: new Date(Date.UTC(1990, 8, 20)),
        birthDatePrecision: "DAY",
        ...over,
      },
    });
  }

  function feedFor(id = ownerId) {
    return buildCalendarFeed(id, TZ, new Date("2026-09-06T12:00:00Z"));
  }

  beforeEach(async () => {
    await reset();
    const user = await createTestUser();
    ownerId = user.id;
    session.ownerId = ownerId;
    await prisma.userPreference.create({ data: { userId: ownerId, timezone: TZ } });
  });
  afterAll(() => prisma.$disconnect());

  describe("what the lock keeps out", () => {
    it("carries an ordinary contact's birthday", async () => {
      await contact();
      expect(await feedFor()).toContain("Robin Vale");
    });

    it("never carries a private contact's birthday", async () => {
      await contact({ isPrivate: true });
      const document = await feedFor();
      expect(document).not.toContain("Robin Vale");
      expect(document).not.toContain("Robin");
    });

    it("never carries a plan saved against a private contact", async () => {
      const hidden = await contact({ isPrivate: true });
      await prisma.plan.create({
        data: {
          ownerId,
          contactId: hidden.id,
          title: "Secret dinner",
          status: "PLANNED",
          plannedFor: new Date(Date.UTC(2026, 8, 20)),
        },
      });
      expect(await feedFor()).not.toContain("Secret dinner");
    });

    it("carries a plan saved against nobody", async () => {
      await prisma.plan.create({
        data: {
          ownerId,
          title: "Open evening",
          status: "PLANNED",
          plannedFor: new Date(Date.UTC(2026, 8, 20)),
        },
      });
      expect(await feedFor()).toContain("Open evening");
    });

    it("never carries a follow-up about a private contact", async () => {
      const hidden = await contact({ isPrivate: true });
      await prisma.task.create({
        data: {
          ownerId,
          contactId: hidden.id,
          title: "Quietly check in",
          dueDate: new Date(Date.UTC(2026, 8, 20)),
        },
      });
      expect(await feedFor()).not.toContain("Quietly check in");
    });

    it("never carries what a private contact has on", async () => {
      const hidden = await contact({ isPrivate: true });
      await prisma.happening.create({
        data: {
          ownerId,
          contactId: hidden.id,
          title: "Away for a fortnight",
          date: new Date(Date.UTC(2026, 8, 10)),
          precision: "DAY",
          endDate: new Date(Date.UTC(2026, 8, 20)),
          endPrecision: "DAY",
        },
      });
      expect(await feedFor()).not.toContain("Away for a fortnight");
    });

    it("is identical whether or not a browser session happens to be unlocked", async () => {
      // The proof that the feed does not read request state: there is no
      // session here at all, and marking the account's lock on changes nothing.
      await contact();
      const before = await feedFor();
      await prisma.user.update({ where: { id: ownerId }, data: { privacyPinHash: "pin" } });
      expect(await feedFor()).toBe(before);
    });
  });

  describe("the dating layer", () => {
    it("never carries a date log entry, nor the interaction beneath it", async () => {
      // A DateEntry hangs off an Interaction, which is what carries the title —
      // so the thing to prove absent is that interaction.
      const person = await contact({ isRomantic: true });
      const interaction = await prisma.interaction.create({
        data: { ownerId, title: "Third date", occurredAt: new Date("2026-09-18T23:00:00Z") },
      });
      await prisma.interactionParticipant.create({
        data: { interactionId: interaction.id, ownerId, contactId: person.id },
      });
      await prisma.dateEntry.create({
        data: { ownerId, contactId: person.id, interactionId: interaction.id },
      });
      expect(await feedFor()).not.toContain("Third date");
    });

    it("never carries a date log entry that ran for several days either", async () => {
      // The case the rule above has to survive: an interaction with an end
      // day is a feed source, and a weekend away logged as a date is one of
      // those. The same trip with no date entry on it is carried, which is
      // what proves the entry is the reason and not the fixture.
      const person = await contact({ isRomantic: true });
      for (const [title, isDate] of [["Weekend at the coast", true], ["Weekend in the hills", false]] as const) {
        const interaction = await prisma.interaction.create({
          data: {
            ownerId,
            title,
            occurredAt: new Date("2026-09-18T23:00:00Z"),
            endsOn: new Date(Date.UTC(2026, 8, 20)),
          },
        });
        await prisma.interactionParticipant.create({
          data: { interactionId: interaction.id, ownerId, contactId: person.id },
        });
        if (isDate) {
          await prisma.dateEntry.create({
            data: { ownerId, contactId: person.id, interactionId: interaction.id },
          });
        }
      }
      const document = await feedFor();
      expect(document).not.toContain("Weekend at the coast");
      expect(document).toContain("Weekend in the hills");
    });

    it("does not start carrying a date once the person it was with is deleted", async () => {
      // Deleting a contact cascades the date log entry and the participant
      // row; the interaction survives with nobody on it and nothing left to
      // say it was a date. It must not become a feed event at that moment.
      const person = await contact({ isRomantic: true });
      const interaction = await prisma.interaction.create({
        data: {
          ownerId,
          title: "Weekend at the coast",
          occurredAt: new Date("2026-09-18T23:00:00Z"),
          endsOn: new Date(Date.UTC(2026, 8, 20)),
        },
      });
      await prisma.interactionParticipant.create({
        data: { interactionId: interaction.id, ownerId, contactId: person.id },
      });
      await prisma.dateEntry.create({
        data: { ownerId, contactId: person.id, interactionId: interaction.id },
      });
      await prisma.contact.delete({ where: { id: person.id } });
      expect(await prisma.interaction.count({ where: { id: interaction.id } })).toBe(1);

      expect(await feedFor()).not.toContain("Weekend at the coast");
    });

    it("does not start carrying a date that somebody else was on too", async () => {
      // The second person keeps the interaction looking ordinary once the
      // first is deleted, so only `wasDate` still says what it was. Logged and
      // deleted through the real actions, since setting the mark is their job.
      const person = await contact({ isRomantic: true });
      const friend = await contact({ firstName: "Sam" });
      const form = new FormData();
      form.set("contactId", person.id);
      form.set("occurredAt", "2026-09-18T19:00");
      form.set("endsOn", "2026-09-20");
      form.set("venue", "Coast");
      expect(await createDateEntry(form)).toMatchObject({ ok: true });
      const { id } = await prisma.interaction.findFirstOrThrow({ where: { ownerId } });
      await prisma.interactionParticipant.create({
        data: { interactionId: id, ownerId, contactId: friend.id },
      });

      expect(await deleteContact(person.id)).toMatchObject({ ok: true });
      expect(await prisma.dateEntry.count()).toBe(0);
      expect(await prisma.interactionParticipant.count({ where: { interactionId: id } })).toBe(1);

      expect(await feedFor()).not.toContain("Coast");
    });

    it("does carry a plan naming a romantic contact, as the page does", async () => {
      // Documented rather than incidental: plans are deliberately not behind
      // the lock, and a romantic contact is not a private one. Marking the
      // person private is what removes them, which the next case proves.
      const person = await contact({ isRomantic: true });
      await prisma.plan.create({
        data: {
          ownerId,
          contactId: person.id,
          title: "Dinner out",
          status: "PLANNED",
          plannedFor: new Date(Date.UTC(2026, 8, 18)),
        },
      });
      expect(await feedFor()).toContain("Dinner out");
    });

    it("drops that same plan once the person is marked private", async () => {
      const person = await contact({ isRomantic: true, isPrivate: true });
      await prisma.plan.create({
        data: {
          ownerId,
          contactId: person.id,
          title: "Dinner out",
          status: "PLANNED",
          plannedFor: new Date(Date.UTC(2026, 8, 18)),
        },
      });
      expect(await feedFor()).not.toContain("Dinner out");
    });
  });

  describe("owner scoping", () => {
    it("never carries another account's entries", async () => {
      const other = await createTestUser();
      await prisma.contact.create({
        data: { ownerId: other.id, firstName: "Someone", lastName: "Else", birthDate: new Date(Date.UTC(1988, 2, 3)), birthDatePrecision: "DAY" },
      });
      expect(await feedFor()).not.toContain("Someone Else");
    });
  });

  describe("the document", () => {
    it("is a well-formed calendar even with nothing in it", async () => {
      const document = await feedFor();
      expect(document.startsWith("BEGIN:VCALENDAR")).toBe(true);
      expect(document.trimEnd().endsWith("END:VCALENDAR")).toBe(true);
      expect(document).toContain("X-WR-CALNAME:Personal CRM");
      // CRLF line endings, as RFC 5545 requires.
      expect(document).toContain("\r\n");
    });

    it("leaves out a single conversation, which has already happened", async () => {
      const person = await contact();
      const interaction = await prisma.interaction.create({
        data: { ownerId, title: "Coffee last week", occurredAt: new Date("2026-09-01T15:00:00Z") },
      });
      await prisma.interactionParticipant.create({
        data: { interactionId: interaction.id, ownerId, contactId: person.id },
      });
      expect(await feedFor()).not.toContain("Coffee last week");
    });

    it("carries an interaction with an end day as one all-day span", async () => {
      const person = await contact();
      const interaction = await prisma.interaction.create({
        data: {
          ownerId,
          title: "Lisbon",
          // 19:00 on the 10th in New York.
          occurredAt: new Date("2026-09-10T23:00:00Z"),
          endsOn: new Date(Date.UTC(2026, 8, 14)),
        },
      });
      await prisma.interactionParticipant.create({
        data: { interactionId: interaction.id, ownerId, contactId: person.id },
      });
      const document = await feedFor();
      expect(document).toContain("SUMMARY:Lisbon — Robin Vale");
      expect(document).toContain(`UID:personalcrm-interaction:${interaction.id}`);
      expect(document).toContain("DTSTART;VALUE=DATE:20260910");
      // Exclusive: the day after the last day it covers.
      expect(document).toContain("DTEND;VALUE=DATE:20260915");
      expect(document.match(/SUMMARY:Lisbon/g)).toHaveLength(1);
    });

    it("leaves out an interaction that ended the day it started", async () => {
      await prisma.interaction.create({
        data: {
          ownerId,
          title: "Day at the lake",
          occurredAt: new Date("2026-09-10T15:00:00Z"),
          endsOn: new Date(Date.UTC(2026, 8, 10)),
        },
      });
      expect(await feedFor()).not.toContain("Day at the lake");
    });

    it("never carries a span that is private, or that a private contact was on", async () => {
      const hidden = await contact({ firstName: "Hidden", isPrivate: true });
      const span = { occurredAt: new Date("2026-09-10T15:00:00Z"), endsOn: new Date(Date.UTC(2026, 8, 14)) };
      await prisma.interaction.create({ data: { ownerId, title: "Marked private", isPrivate: true, ...span } });
      const withHidden = await prisma.interaction.create({ data: { ownerId, title: "Unmarked trip", ...span } });
      await prisma.interactionParticipant.create({
        data: { interactionId: withHidden.id, ownerId, contactId: hidden.id },
      });
      const document = await feedFor();
      expect(document).not.toContain("Marked private");
      expect(document).not.toContain("Unmarked trip");
    });

    it("writes a timed plan in UTC, resolved against the account's zone", async () => {
      await prisma.plan.create({
        data: {
          ownerId,
          title: "Dinner out",
          status: "PLANNED",
          plannedFor: new Date(Date.UTC(2026, 8, 18)),
          plannedStartMinute: 19 * 60,
          plannedDurationMinutes: 90,
        },
      });
      const document = await feedFor();
      // 19:00 in New York in September is 23:00 UTC.
      expect(document).toContain("DTSTART:20260918T230000Z");
      expect(document).toContain("DTEND:20260919T003000Z");
    });

    it("folds a multi-day happening into one spanning event", async () => {
      const person = await contact({ isPrivate: false });
      await prisma.happening.create({
        data: {
          ownerId,
          contactId: person.id,
          title: "Away",
          date: new Date(Date.UTC(2026, 8, 10)),
          precision: "DAY",
          endDate: new Date(Date.UTC(2026, 8, 13)),
          endPrecision: "DAY",
        },
      });
      const document = await feedFor();
      const starts = document.match(/DTSTART;VALUE=DATE:20260910/g) ?? [];
      expect(starts).toHaveLength(1);
      // Exclusive end: the day after the last day covered.
      expect(document).toContain("DTEND;VALUE=DATE:20260914");
    });
  });

  describe("the token", () => {
    it("resolves to its owner and their timezone", async () => {
      const token = await issueFeedToken(ownerId);
      expect(await resolveFeed(token)).toEqual({ ownerId, timezone: TZ });
    });

    it("stores only a hash and a ciphertext, never the token itself", async () => {
      const token = await issueFeedToken(ownerId);
      const row = await prisma.calendarFeed.findUniqueOrThrow({ where: { ownerId } });
      expect(row.tokenHash).toBe(hashFeedToken(token));
      expect(row.tokenHash).not.toContain(token);
      expect(row.token).not.toContain(token);
      // But it can still be shown back to the person who owns it.
      expect((await getFeedStatus(ownerId))?.token).toBe(token);
    });

    it("refuses a token it never issued", async () => {
      await issueFeedToken(ownerId);
      expect(await resolveFeed("not-a-real-token-but-long-enough")).toBeNull();
    });

    it("refuses lengths no token it issues could have", async () => {
      expect(await resolveFeed("")).toBeNull();
      expect(await resolveFeed("short")).toBeNull();
      expect(await resolveFeed("x".repeat(500))).toBeNull();
    });

    it("stops the old address the moment a new one is made", async () => {
      const first = await issueFeedToken(ownerId);
      const second = await issueFeedToken(ownerId);
      expect(first).not.toBe(second);
      expect(await resolveFeed(first)).toBeNull();
      expect(await resolveFeed(second)).not.toBeNull();
      // One account, one subscription.
      expect(await prisma.calendarFeed.count({ where: { ownerId } })).toBe(1);
    });

    it("stops working when the subscription is turned off", async () => {
      const token = await issueFeedToken(ownerId);
      await revokeFeed(ownerId);
      expect(await resolveFeed(token)).toBeNull();
      expect(await getFeedStatus(ownerId)).toBeNull();
    });

    it("refuses a deactivated account, the same as signing in would", async () => {
      const token = await issueFeedToken(ownerId);
      await prisma.user.update({ where: { id: ownerId }, data: { isActive: false } });
      expect(await resolveFeed(token)).toBeNull();
    });

    it("goes with the account when it is deleted", async () => {
      await issueFeedToken(ownerId);
      await prisma.user.delete({ where: { id: ownerId } });
      expect(await prisma.calendarFeed.count()).toBe(0);
    });

    it("records the first fetch, then leaves it alone for an hour", async () => {
      const token = await issueFeedToken(ownerId);
      await resolveFeed(token);
      const first = await prisma.calendarFeed.findUniqueOrThrow({ where: { ownerId } });
      expect(first.lastAccessedAt).not.toBeNull();

      await resolveFeed(token);
      const second = await prisma.calendarFeed.findUniqueOrThrow({ where: { ownerId } });
      // A client polling every few minutes must not turn a read into a write.
      expect(second.lastAccessedAt?.getTime()).toBe(first.lastAccessedAt?.getTime());
    });

    it("records a fetch again once the interval has passed", async () => {
      const token = await issueFeedToken(ownerId);
      await prisma.calendarFeed.update({
        where: { ownerId },
        data: { lastAccessedAt: new Date(Date.now() - 3 * 60 * 60 * 1000) },
      });
      await resolveFeed(token);
      const row = await prisma.calendarFeed.findUniqueOrThrow({ where: { ownerId } });
      expect(Date.now() - (row.lastAccessedAt?.getTime() ?? 0)).toBeLessThan(60_000);
    });

    it("clears the access record when a new address is issued", async () => {
      const token = await issueFeedToken(ownerId);
      await resolveFeed(token);
      await issueFeedToken(ownerId);
      const row = await prisma.calendarFeed.findUniqueOrThrow({ where: { ownerId } });
      expect(row.lastAccessedAt).toBeNull();
    });
  });
});
