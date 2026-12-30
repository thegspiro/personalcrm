import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

const TZ = "UTC";
/** A Thursday, the day the digest may suggest an outing. */
const NOW = new Date("2026-09-03T12:00:00Z");
const lock = { enabled: false, unlocked: true };
let ownerId = "";

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({ ...lock }),
  recordProtectedReadActivity: async () => ({ ok: true, expiresAt: null }),
}));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({ user: { id: ownerId }, prefs: {}, timezone: TZ }),
}));

const { setPartner, snoozeContact } = await import("@/server/actions/contacts");
const { getOverdueContacts, getStats } = await import("@/server/queries/dashboard");
const { getPeoplePane } = await import("@/server/queries/contacts");
const { getPartnerOverview, listPartnerOverviews } = await import("@/server/queries/partner");
const { processImportantDateReminders } = await import("@/server/services/reminders");

const day = (key: string) => new Date(`${key}T00:00:00Z`);

describe.skipIf(!hasTestDatabase)("a partner", () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    Object.assign(lock, { enabled: false, unlocked: true });
    await reset();
    ownerId = (await createTestUser()).id;
  });
  afterEach(() => vi.useRealTimers());
  afterAll(() => prisma.$disconnect());

  const person = (data: Record<string, unknown> = {}) =>
    prisma.contact.create({
      data: { ownerId, firstName: "Sam", lastName: "Lee", createdAt: day("2026-06-01"), ...data },
    });

  async function digestBody(privacyLockEnabled = false): Promise<string> {
    await prisma.userPreference.upsert({
      where: { userId: ownerId },
      create: { userId: ownerId, timezone: TZ, digestEnabled: true, digestHour: 8, privacyLockEnabled },
      update: { privacyLockEnabled },
    });
    await prisma.reminderLog.deleteMany({ where: { ownerId } });
    if ((await prisma.notificationChannel.count({ where: { ownerId } })) === 0) {
      await prisma.notificationChannel.create({
        data: { ownerId, kind: "WEBHOOK", name: "Desk", config: { url: "https://example.invalid" } },
      });
    }
    const send = vi.fn(async (..._args: unknown[]) => {});
    await processImportantDateReminders(new Date(), { db: prisma, send: send as never });
    const digest = send.mock.calls.find((call) => call[1] === "Your Personal CRM daily digest");
    // Everything sent, so a stray reminder outside the digest is caught too.
    return [digest?.[2], ...send.mock.calls.filter((c) => c !== digest).map((c) => `SENT ${c[1]}`)].join("\n");
  }

  it("is never due, and gets the old cadence back when unmarked", async () => {
    const sam = await person({ cadenceDays: 14 });
    expect((await setPartner(sam.id, false)).ok).toBe(true);
    expect((await getOverdueContacts(ownerId, TZ)).map((c) => c.id)).toEqual([sam.id]);
    expect((await getPeoplePane(ownerId, TZ)).due.map((c) => c.id)).toEqual([sam.id]);
    expect(await digestBody()).toContain("SENT Time to reach out to Sam Lee");

    expect((await setPartner(sam.id, true)).ok).toBe(true);
    expect(await getOverdueContacts(ownerId, TZ)).toEqual([]);
    // The list beside a person, and with it who Today opens on and "Next up".
    expect(await getPeoplePane(ownerId, TZ)).toMatchObject({ due: [], soon: [], dueTotal: 0 });
    expect((await getStats(ownerId, TZ)).overdue).toBe(0);
    expect(await digestBody()).not.toContain("Sam");
    // Another route that works the date out again must not bring them back.
    await snoozeContact(sam.id, 1);
    const marked = await prisma.contact.findUniqueOrThrow({ where: { id: sam.id } });
    expect(marked).toMatchObject({ nextTouchAt: null, cadenceDays: 14 });

    await setPartner(sam.id, false);
    const unmarked = await prisma.contact.findUniqueOrThrow({ where: { id: sam.id } });
    expect(unmarked.nextTouchAt).not.toBeNull();
  });

  it("refuses someone else's contact, a hidden one, and a value that is not yes or no", async () => {
    const other = await createTestUser();
    const theirs = await prisma.contact.create({ data: { ownerId: other.id, firstName: "Theirs" } });
    const hidden = await person({ isPrivate: true });
    Object.assign(lock, { enabled: true, unlocked: false });

    expect((await setPartner(theirs.id, true)).ok).toBe(false);
    expect((await setPartner(hidden.id, true)).ok).toBe(false);
    expect((await setPartner(hidden.id, "yes" as never)).ok).toBe(false);
    expect(await prisma.contact.count({ where: { isPartner: true } })).toBe(0);
  });

  it("gathers dates, plans, outings and things to ask about, and nobody else's", async () => {
    const sam = await person({ isPartner: true });
    const alex = await prisma.contact.create({ data: { ownerId, firstName: "Alex" } });
    const type = await prisma.taxonomyTerm.findFirstOrThrow({
      where: { ownerId, kind: "DATE_TYPE", slug: "anniversary" },
    });
    expect((await getPartnerOverview(ownerId, TZ, sam.id))?.hasAnniversary).toBe(false);

    await prisma.importantDate.create({
      data: { ownerId, contactId: sam.id, label: "Anniversary", typeId: type.id, date: day("2021-09-15") },
    });
    await prisma.plan.createMany({
      data: [
        { ownerId, contactId: sam.id, title: "Dinner", status: "PLANNED", plannedFor: day("2026-09-05") },
        { ownerId, contactId: sam.id, title: "Long gone", status: "PLANNED", plannedFor: day("2026-08-05") },
        { ownerId, contactId: null, title: "Shared idea" },
        { ownerId, contactId: sam.id, title: "Lanterns" },
        { ownerId, contactId: alex.id, title: "Alex's idea" },
      ],
    });
    await prisma.happening.createMany({
      data: [
        { ownerId, contactId: sam.id, title: "Interview", date: day("2026-09-02") },
        { ownerId, contactId: sam.id, title: "Asked already", date: day("2026-09-01"), acknowledgedAt: NOW },
        { ownerId, contactId: sam.id, title: "Old news", date: day("2026-07-01") },
        { ownerId, contactId: sam.id, title: "Marathon", date: day("2026-09-20") },
        { ownerId, contactId: alex.id, title: "Alex's trip", date: day("2026-09-02") },
      ],
    });
    await prisma.idea.create({ data: { ownerId, contactId: sam.id, content: "The promotion" } });

    const card = await getPartnerOverview(ownerId, TZ, sam.id);
    expect(card).toMatchObject({
      hasAnniversary: true,
      dates: [{ label: "Anniversary", daysAway: 12, turning: 5, isBirthday: false }],
      plans: [{ title: "Dinner", daysAway: 2 }],
      ask: [{ title: "Interview" }],
      ahead: [{ title: "Marathon", now: false }],
      ideas: [{ content: "The promotion" }],
    });
    // Theirs before the ones saved for anyone, and never another person's.
    expect(card?.outings.map((o) => [o.title, o.shared])).toEqual([
      ["Lanterns", false],
      ["Shared idea", true],
    ]);
    expect(await getPartnerOverview(ownerId, TZ, alex.id)).toBeNull();
  });

  it("still shows what is arranged behind a long list of saved ideas", async () => {
    const sam = await person({ isPartner: true });
    await prisma.plan.create({
      data: { ownerId, contactId: sam.id, title: "Dinner", status: "PLANNED", plannedFor: day("2026-09-03") },
    });
    await prisma.plan.createMany({
      data: Array.from({ length: 205 }, (_, i) => ({ ownerId, contactId: null, title: `Idea ${i}` })),
    });
    const card = await getPartnerOverview(ownerId, TZ, sam.id);
    expect(card?.plans).toMatchObject([{ title: "Dinner", daysAway: 0 }]);
    expect(card?.outingTotal).toBe(205);
  });

  it("offers no anniversary type once that type is switched off", async () => {
    const sam = await person({ isPartner: true });
    expect((await getPartnerOverview(ownerId, TZ, sam.id))?.anniversaryTypeId).not.toBeNull();
    await prisma.taxonomyTerm.updateMany({
      where: { ownerId, kind: "DATE_TYPE", slug: "anniversary" },
      data: { isActive: false },
    });
    expect(await getPartnerOverview(ownerId, TZ, sam.id)).toMatchObject({
      hasAnniversary: false,
      anniversaryTypeId: null,
    });
  });

  it("is absent from the card and the digest while the lock hides them", async () => {
    const sam = await person({ isPartner: true, isPrivate: true });
    await prisma.happening.create({
      data: { ownerId, contactId: sam.id, title: "Interview", date: day("2026-09-02") },
    });
    expect(await listPartnerOverviews(ownerId, TZ)).toHaveLength(1);
    expect(await digestBody(false)).toContain("Ask Sam Lee how it went: Interview");

    Object.assign(lock, { enabled: true, unlocked: false });
    expect(await listPartnerOverviews(ownerId, TZ)).toEqual([]);
    expect(await getPartnerOverview(ownerId, TZ, sam.id)).toBeNull();
    expect(await digestBody(true)).not.toContain("Interview");
  });

  it("asks once, the day after, and not when a task already will", async () => {
    const sam = await person({ isPartner: true });
    const friend = await prisma.contact.create({ data: { ownerId, firstName: "Alex" } });
    const task = await prisma.task.create({ data: { ownerId, contactId: sam.id, title: "Ask" } });
    await prisma.happening.createMany({
      data: [
        { ownerId, contactId: sam.id, title: "Interview", date: day("2026-08-31"), endDate: day("2026-09-02"), endPrecision: "DAY" },
        { ownerId, contactId: sam.id, title: "Surgery", date: day("2026-09-02"), followUpTaskId: task.id },
        { ownerId, contactId: friend.id, title: "Friend's trip", date: day("2026-09-02") },
      ],
    });
    const today = await digestBody();
    expect(today).toContain("Interview");
    expect(today).not.toContain("Surgery");
    expect(today).not.toContain("Friend's trip");

    vi.setSystemTime(new Date("2026-09-04T12:00:00Z"));
    expect(await digestBody()).not.toContain("Interview");
  });

  it("suggests a saved outing on Thursday, only when nothing is arranged", async () => {
    const sam = await person({ isPartner: true });
    await prisma.plan.create({ data: { ownerId, contactId: sam.id, title: "Lanterns" } });
    expect(await digestBody()).toContain("Nothing planned with Sam Lee this week. You saved: Lanterns");

    const dinner = await prisma.plan.create({
      data: { ownerId, contactId: sam.id, title: "Dinner", status: "PLANNED", plannedFor: day("2026-09-10") },
    });
    expect(await digestBody()).not.toContain("Lanterns");

    await prisma.plan.delete({ where: { id: dinner.id } });
    vi.setSystemTime(new Date("2026-09-04T12:00:00Z"));
    expect(await digestBody()).not.toContain("Lanterns");
  });
});
