import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";

const state = vi.hoisted(() => ({ ownerId: "", locked: false }));
vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@/server/user/context", () => ({
  getUserContext: async () => ({
    user: { id: state.ownerId },
    prefs: {},
    timezone: "America/New_York",
  }),
}));
vi.mock("@/server/privacy/lock", () => ({
  getPrivacyState: async () => ({ enabled: state.locked, unlocked: !state.locked }),
  recordProtectedReadActivity: async () => {},
  requireUnlocked: async () =>
    state.locked ? { ok: false, error: "Unlock to continue." } : { ok: true },
}));

const { createDateEntry } = await import("@/server/actions/dating");
const { completePlan } = await import("@/server/actions/details");
const { getDatingOutlook, listOpenDateIdeas, listPatternDates, recallForContacts } = await import(
  "@/server/queries/dating-outlook"
);

const ZONE = "America/New_York";
/** 9:30 PM on 29 December in New York, already the 30th in UTC. */
const NOW = new Date("2026-12-30T02:30:00.000Z");
const day = (key: string) => new Date(`${key}T00:00:00.000Z`);

function actionForm(values: Record<string, string>) {
  const form = new FormData();
  for (const [key, value] of Object.entries(values)) form.set(key, value);
  return form;
}

describe.skipIf(!hasTestDatabase)("the dating page's outlook", () => {
  let ownerId: string;

  beforeEach(async () => {
    await reset();
    ownerId = (await createTestUser()).id;
    state.ownerId = ownerId;
    state.locked = false;
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  const person = (firstName: string, data: Record<string, unknown> = {}) =>
    prisma.contact.create({ data: { ownerId, firstName, isRomantic: true, ...data } });
  const plan = (contactId: string | null, title: string, data: Record<string, unknown> = {}) =>
    prisma.plan.create({ data: { ownerId, contactId, title, status: "PLANNED", ...data } });
  const date = (contactId: string, occurredAt: Date, data: Record<string, unknown> = {}) =>
    prisma.interaction.create({
      data: {
        ownerId,
        occurredAt,
        participants: { create: [{ contactId }] },
        dateEntry: { create: { ownerId, contactId, ...data } },
      },
    });

  it("splits plans on the account's day and on when a timed one ends", async () => {
    const robin = await person("Robin");
    await plan(robin.id, "Tonight, no time", { plannedFor: day("2026-12-29") });
    await plan(robin.id, "Drinks at seven", {
      plannedFor: day("2026-12-29"),
      plannedStartMinute: 19 * 60,
    });
    await plan(robin.id, "Film at eight", {
      plannedFor: day("2026-12-29"),
      plannedStartMinute: 20 * 60,
      plannedDurationMinutes: 180,
    });
    await plan(robin.id, "Tomorrow", { plannedFor: day("2026-12-30") });
    await plan(robin.id, "Last week", { plannedFor: day("2026-12-22") });
    await plan(robin.id, "Called off", { plannedFor: day("2026-12-22"), status: "OPEN" });

    const outlook = await getDatingOutlook(ownerId, ZONE, NOW);
    expect(outlook.upcoming.map((item) => item.title)).toEqual([
      "Tonight, no time",
      "Film at eight",
      "Tomorrow",
    ]);
    expect(outlook.unlogged.map((item) => item.title)).toEqual(["Drinks at seven", "Last week"]);
  });

  it("keeps a plan that runs past midnight in Coming up until it ends", async () => {
    const robin = await person("Robin");
    await plan(robin.id, "Late one", {
      plannedFor: day("2026-12-28"),
      plannedStartMinute: 23 * 60,
      plannedDurationMinutes: 180,
    });
    const at = async (iso: string) => {
      const outlook = await getDatingOutlook(ownerId, ZONE, new Date(iso));
      return [outlook.upcoming.length, outlook.unlogged.length];
    };
    // 12:30 AM on the 29th in New York, then 2 AM, when it finishes.
    expect(await at("2026-12-29T05:30:00.000Z")).toEqual([1, 0]);
    expect(await at("2026-12-29T07:00:00.000Z")).toEqual([0, 1]);
  });

  it("keeps the privacy choice, notes and time of a plan saved as a hangout", async () => {
    const robin = await person("Robin");
    const row = await plan(robin.id, "Drinks", { plannedFor: day("2026-06-01") });
    const result = await completePlan(
      actionForm({
        id: row.id,
        isPrivate: "true",
        notes: "Just us.",
        occurredAt: "2026-06-01T20:00",
      }),
    );
    expect(result.ok).toBe(true);
    const [outing] = await prisma.interaction.findMany({ where: { ownerId } });
    expect(outing).toMatchObject({ isPrivate: true, notes: "Just us." });
    expect(outing!.occurredAt.toISOString()).toBe("2026-06-02T00:00:00.000Z");
    expect(await prisma.dateEntry.count({ where: { ownerId } })).toBe(0);
  });

  it("is only about people being dated, and only this account's", async () => {
    const friend = await person("Friend", { isRomantic: false });
    const archived = await person("Archived", { isArchived: true });
    const other = await createTestUser();
    const theirs = await prisma.contact.create({
      data: { ownerId: other.id, firstName: "Theirs", isRomantic: true },
    });
    const when = { plannedFor: day("2026-12-31") };
    await plan(friend.id, "Hike", when);
    await plan(archived.id, "Dinner", when);
    await plan(null, "Anyone", when);
    await prisma.plan.create({
      data: { ownerId: other.id, contactId: theirs.id, title: "Theirs", status: "PLANNED", ...when },
    });

    expect((await getDatingOutlook(ownerId, ZONE, NOW)).upcoming).toEqual([]);
  });

  it("withholds a private person and a private date while the lock is closed", async () => {
    const hidden = await person("Hidden", { isPrivate: true });
    const robin = await person("Robin");
    await plan(hidden.id, "Secret plan", { plannedFor: day("2026-12-31") });
    const past = new Date("2026-12-20T00:00:00.000Z");
    await date(hidden.id, past, { rating: 5 });
    const marked = await date(robin.id, past, { rating: 4 });
    await prisma.interaction.update({ where: { id: marked.id }, data: { isPrivate: true } });

    const read = async () => ({
      plans: (await getDatingOutlook(ownerId, ZONE, NOW)).upcoming.length,
      recalled: (await recallForContacts(ownerId, [hidden.id, robin.id], ZONE, NOW)).size,
      patterns: (await listPatternDates(ownerId, NOW)).length,
    });
    expect(await read()).toEqual({ plans: 1, recalled: 2, patterns: 2 });
    state.locked = true;
    expect(await read()).toEqual({ plans: 0, recalled: 0, patterns: 0 });
  });

  it("recalls the last date that happened and the newest note, even an older date's", async () => {
    const robin = await person("Robin");
    await date(robin.id, new Date("2026-12-01T00:00:00.000Z"), { nextTimeNotes: "Older." });
    await date(robin.id, new Date("2026-12-10T00:00:00.000Z"), { nextTimeNotes: "Ask first." });
    await date(robin.id, new Date("2026-12-20T03:00:00.000Z"), { venue: "Bar", rating: 4 });
    await date(robin.id, new Date("2027-01-05T00:00:00.000Z"), { venue: "Not yet" });

    const recall = (await recallForContacts(ownerId, [robin.id], ZONE, NOW)).get(robin.id);
    expect(recall).toEqual({
      last: { day: { year: 2026, month: 12, day: 19 }, venue: "Bar", rating: 4, wouldDoAgain: null },
      nextTimeNotes: "Ask first.",
    });
    // The one logged ahead is upcoming instead, and compared by nothing.
    const outlook = await getDatingOutlook(ownerId, ZONE, NOW);
    expect(outlook.upcoming.map((item) => [item.kind, item.title])).toEqual([
      ["logged", "Date at Not yet"],
    ]);
    expect(await listPatternDates(ownerId, NOW)).toHaveLength(3);
  });

  it("takes the one entered later when two dates share a minute", async () => {
    const robin = await person("Robin");
    const at = new Date("2026-12-20T03:00:00.000Z");
    await date(robin.id, at, { venue: "First", createdAt: new Date("2026-12-20T04:00:00.000Z") });
    await date(robin.id, at, { venue: "Second", createdAt: new Date("2026-12-20T04:00:09.000Z") });
    const recall = await recallForContacts(ownerId, [robin.id], ZONE, NOW);
    expect(recall.get(robin.id)?.last.venue).toBe("Second");
  });

  it("keeps learning from someone who is now a friend", async () => {
    const ex = await person("Ex", { isRomantic: false });
    await date(ex.id, new Date("2026-11-01T00:00:00.000Z"), { rating: 5 });
    expect(await listPatternDates(ownerId, NOW)).toMatchObject([{ contactId: ex.id, rating: 5 }]);
  });

  it("offers open ideas for the people being dated and for anyone", async () => {
    const robin = await person("Robin");
    const friend = await person("Friend", { isRomantic: false });
    const open = { status: "OPEN" };
    await plan(robin.id, "Robin's", open);
    await plan(null, "Anyone's", open);
    await plan(friend.id, "Friend's", open);
    await plan(robin.id, "Arranged");
    expect((await listOpenDateIdeas(ownerId)).map((idea) => idea.title).sort()).toEqual([
      "Anyone's",
      "Robin's",
    ]);
  });

  it("logs a finished plan as one date, however many times it is sent", async () => {
    const robin = await person("Robin");
    const row = await plan(robin.id, "Alamo", { plannedFor: day("2026-06-01") });
    const send = () =>
      createDateEntry(
        actionForm({
          contactId: robin.id,
          planId: row.id,
          occurredAt: "2026-06-01T19:30",
          rating: "4",
        }),
      );

    const results = await Promise.all([send(), send()]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(await prisma.dateEntry.count({ where: { ownerId } })).toBe(1);

    const again = await send();
    expect(again).toMatchObject({ ok: false, error: expect.stringMatching(/already finished/) });
    const [entry] = await prisma.dateEntry.findMany({ where: { ownerId } });
    expect(await prisma.plan.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: "DONE",
      usedInInteractionId: entry!.interactionId,
    });
  });

  it("does not finish another person's plan", async () => {
    const robin = await person("Robin");
    const sam = await person("Sam");
    const row = await plan(sam.id, "Sam's");
    const result = await createDateEntry(actionForm({ contactId: robin.id, planId: row.id }));
    expect(result.ok).toBe(true);
    expect((await prisma.plan.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("PLANNED");
  });
});
