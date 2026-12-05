import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";
import type { PrivacyScope } from "@/server/privacy/where";
import type { RecipientInput } from "@/server/services/cards";
import { currentCardYear } from "@/lib/cards";

/**
 * Seasons, cards and the year view, driven directly with an owner and a scope.
 *
 * Every number in the year view must come from the same privacy-filtered set
 * as its rows, so the lock tests assert that the counts move on unlock, not
 * only that a row disappears. Refusals for an id are `not-found` whether it is
 * hidden, another account's, or nonexistent.
 */
vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));

const { createRecipient, readField, saveSeasonMessage, startSeason, updateCard, updateRecipient } =
  await import("@/server/services/cards");
const { getSeasonMessages, getYearView, listRecipients, NO_CARD_TYPE_LABEL } = await import(
  "@/server/queries/cards"
);

const LOCKED: PrivacyScope = { enabled: true, unlocked: false };
const UNLOCKED: PrivacyScope = { enabled: true, unlocked: true };

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);

const NOW = new Date("2026-12-05T15:00:00Z");
const TZ = "America/New_York";

let savedKey: string | undefined;

describe.skipIf(!hasTestDatabase)("card seasons and the year view", () => {
  let ownerId: string;
  let otherId: string;

  beforeEach(async () => {
    savedKey = process.env.DATA_ENCRYPTION_KEY;
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await reset();
    ownerId = (await createTestUser()).id;
    otherId = (await createTestUser()).id;
  });

  afterEach(() => {
    if (savedKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = savedKey;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  // ------------------------------------------------------------- fixtures

  const person = (
    firstName: string,
    lastName: string | null = null,
    extra: { isPrivate?: boolean; isArchived?: boolean } = {},
    owner = ownerId,
  ) => prisma.contact.create({ data: { ownerId: owner, firstName, lastName, ...extra } });

  const address = (contactId: string, fields: { line1?: string | null; city?: string | null } = {}) =>
    prisma.address.create({
      data: { contactId, line1: "12 Oak St", city: "Falls Church", ...fields },
    });

  const term = (slug: string, owner = ownerId) =>
    prisma.taxonomyTerm.findFirstOrThrow({ where: { ownerId: owner, kind: "CARD_TYPE", slug } });

  const christmas = () => term("merry-christmas");
  const holidays = () => term("happy-holidays");
  const hanukkah = () => term("happy-hanukkah");

  async function recipient(contactIds: string[], input: Omit<RecipientInput, "contactIds"> = {}): Promise<string> {
    const result = await createRecipient(ownerId, UNLOCKED, { contactIds, ...input });
    if (!result.ok) throw new Error(`createRecipient refused: ${result.reason}`);
    return result.data.id;
  }

  async function start(year = 2026, now = NOW): Promise<{ seasonId: string; created: number }> {
    const result = await startSeason(ownerId, year, now, TZ);
    if (!result.ok) throw new Error(`startSeason refused: ${result.reason}`);
    return result.data;
  }

  const cardFor = (recipientId: string, year = 2026) =>
    prisma.card.findFirstOrThrow({ where: { ownerId, recipientId, season: { year } } });

  const view = (scope: PrivacyScope = UNLOCKED, year = 2026) => getYearView(ownerId, scope, year, NOW, TZ);

  const date = (iso: string) => new Date(`${iso}T00:00:00Z`);

  async function lifeEvent(anchorId: string, title: string, on: string, participantIds: string[] = []) {
    const event = await prisma.lifeEvent.create({
      data: { ownerId, contactId: anchorId, title, date: date(on) },
    });
    if (participantIds.length > 0) {
      await prisma.lifeEventParticipant.createMany({
        data: participantIds.map((contactId) => ({ lifeEventId: event.id, ownerId, contactId })),
      });
    }
    return event;
  }

  // --------------------------------------------------------- startSeason

  it("starting 2026 twice creates each card once", async () => {
    const tom = await person("Tom", "Whitfield");
    const ann = await person("Ann", "Lee");
    const type = await christmas();
    const first = await recipient([tom.id], { cardTypeId: type.id });
    await recipient([ann.id]);

    const once = await start();
    expect(once.created).toBe(2);

    const again = await start();
    expect(again).toEqual({ seasonId: once.seasonId, created: 0 });
    expect(await prisma.cardSeason.count({ where: { ownerId } })).toBe(1);
    expect(await prisma.card.count({ where: { ownerId } })).toBe(2);

    const card = await cardFor(first);
    expect(card.cardTypeId).toBe(type.id);
    expect(card.cardTypeLabel).toBe("Merry Christmas");
  });

  it("includes recipients the lock hides, skips inactive ones, and brings in a late addition", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    const shown = await recipient([open.id]);
    const hidden = await recipient([open.id, secret.id]);
    const inactive = await recipient([open.id]);
    await updateRecipient(ownerId, UNLOCKED, inactive, { isActive: false });

    // The count includes the hidden recipient: callers must not show it locked.
    expect((await start()).created).toBe(2);
    expect((await prisma.card.findMany({ where: { ownerId } })).map((c) => c.recipientId).sort()).toEqual(
      [shown, hidden].sort(),
    );

    const late = await recipient([(await person("Late")).id]);
    expect((await start()).created).toBe(1);
    expect(await prisma.card.count({ where: { recipientId: late } })).toBe(1);
  });

  it("gives a recipient whose usual type was turned off a card with no type, and keeps the recipient's", async () => {
    const tom = await person("Tom");
    const type = await holidays();
    const recipientId = await recipient([tom.id], { cardTypeId: type.id });
    await prisma.taxonomyTerm.update({ where: { id: type.id }, data: { isActive: false } });

    await start();

    const card = await cardFor(recipientId);
    expect(card.cardTypeId).toBeNull();
    expect(card.cardTypeLabel).toBeNull();
    expect((await prisma.cardRecipient.findUniqueOrThrow({ where: { id: recipientId } })).cardTypeId).toBe(type.id);
    expect((await view()).byType).toEqual([{ cardTypeId: null, label: NO_CARD_TYPE_LABEL, count: 1 }]);
  });

  it("gives a recipient whose usual type was deleted a card with no type", async () => {
    const tom = await person("Tom");
    const type = await holidays();
    await recipient([tom.id], { cardTypeId: type.id });
    await prisma.taxonomyTerm.delete({ where: { id: type.id } });

    await start();

    const [card] = await prisma.card.findMany({ where: { ownerId } });
    expect(card.cardTypeId).toBeNull();
    expect(card.cardTypeLabel).toBeNull();
    const result = await view();
    expect(result.byType).toEqual([{ cardTypeId: null, label: NO_CARD_TYPE_LABEL, count: 1 }]);
    expect(result.cards[0].cardTypeLabel).toBeNull();
  });

  it("survives two concurrent first starts of a year", async () => {
    // A double-submitted "Start year": both requests can find no season, and
    // the loser's insert meets the (ownerId, year) key. It must retry, not fail.
    const ids: string[] = [];
    for (const name of ["A", "B", "C"]) ids.push(await recipient([(await person(name)).id]));

    const [first, second] = await Promise.all([
      startSeason(ownerId, 2026, NOW, TZ),
      startSeason(ownerId, 2026, NOW, TZ),
    ]);

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) throw new Error("startSeason refused");
    expect(first.data.seasonId).toBe(second.data.seasonId);
    expect(first.data.created + second.data.created).toBe(ids.length);
    expect(await prisma.cardSeason.count({ where: { ownerId, year: 2026 } })).toBe(1);
    for (const id of ids) {
      expect(await prisma.card.count({ where: { recipientId: id } })).toBe(1);
    }
  });

  it("refuses year 1800 as invalid and creates nothing", async () => {
    expect(await startSeason(ownerId, 1800, NOW, TZ)).toEqual({ ok: false, reason: "invalid" });
    expect(await prisma.cardSeason.count()).toBe(0);
  });

  it("stops with key-missing when the data key is absent", async () => {
    const tom = await person("Tom");
    await recipient([tom.id]);
    await start();
    const card = await cardFor((await prisma.cardRecipient.findFirstOrThrow()).id);
    const type = await christmas();

    delete process.env.DATA_ENCRYPTION_KEY;
    expect(await startSeason(ownerId, 2025, NOW, TZ)).toEqual({ ok: false, reason: "key-missing" });
    expect(await updateCard(ownerId, UNLOCKED, card.id, { personalNote: "Hi" }, NOW)).toEqual({
      ok: false,
      reason: "key-missing",
    });
    expect(await saveSeasonMessage(ownerId, 2026, type.id, "Joy", NOW, TZ)).toEqual({
      ok: false,
      reason: "key-missing",
    });
    expect(await prisma.cardSeason.count({ where: { year: 2025 } })).toBe(0);
    expect((await cardFor(card.recipientId)).personalNote).toBeNull();
  });

  // ------------------------------------------------------------ year view

  it("reads a year with no season as empty and creates nothing", async () => {
    await recipient([(await person("Tom")).id]);

    expect(await view()).toEqual({
      year: 2026,
      seasonExists: false,
      total: 0,
      byType: [],
      addressed: 0,
      missingAddress: 0,
      printed: 0,
      sent: 0,
      cards: [],
    });
    expect(await prisma.cardSeason.count()).toBe(0);
    expect(await prisma.card.count()).toBe(0);
  });

  it("counts 2 Christmas and 1 Holidays, listing only types that have cards", async () => {
    const xmas = await christmas();
    const hol = await holidays();
    await recipient([(await person("A")).id], { cardTypeId: xmas.id });
    await recipient([(await person("B")).id], { cardTypeId: xmas.id });
    await recipient([(await person("C")).id], { cardTypeId: hol.id });
    await start();

    const result = await view();
    expect(result.total).toBe(3);
    expect(result.byType).toEqual([
      { cardTypeId: xmas.id, label: "Merry Christmas", count: 2 },
      { cardTypeId: hol.id, label: "Happy Holidays", count: 1 },
    ]);
  });

  it("sorts byType by the term's sortOrder, then label, with no card type last", async () => {
    const xmas = await christmas();
    const hol = await holidays();
    const han = await hanukkah();
    // Not alphabetical, so a label sort would give a different order.
    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { sortOrder: 0 } });
    await prisma.taxonomyTerm.update({ where: { id: hol.id }, data: { sortOrder: 1 } });
    await prisma.taxonomyTerm.update({ where: { id: han.id }, data: { sortOrder: 2 } });
    await recipient([(await person("A")).id]);
    await recipient([(await person("B")).id], { cardTypeId: han.id });
    await recipient([(await person("C")).id], { cardTypeId: hol.id });
    await recipient([(await person("D")).id], { cardTypeId: xmas.id });
    await start();

    expect((await view()).byType.map((t) => t.label)).toEqual([
      "Merry Christmas",
      "Happy Holidays",
      "Happy Hanukkah",
      NO_CARD_TYPE_LABEL,
    ]);
  });

  it("with the lock closed leaves a recipient holding a private member out of every list and count", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    const xmas = await christmas();
    const hol = await holidays();
    const shown = await recipient([open.id], { cardTypeId: xmas.id });
    await recipient([open.id, secret.id], { cardTypeId: hol.id });
    await start();

    const locked = await view(LOCKED);
    expect(locked.cards.map((c) => c.recipientId)).toEqual([shown]);
    expect(locked.total).toBe(1);
    expect(locked.byType).toEqual([{ cardTypeId: xmas.id, label: "Merry Christmas", count: 1 }]);
    expect(locked.missingAddress).toBe(1);

    const unlocked = await view(UNLOCKED);
    expect(unlocked.cards).toHaveLength(2);
    expect(unlocked.total).toBe(2);
    expect(unlocked.byType).toHaveLength(2);
    expect(unlocked.missingAddress).toBe(2);
  });

  it("counts a half-empty address as missing", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const full = await address(tom.id);
    const half = await address(ann.id, { city: null });
    await recipient([tom.id], { addressId: full.id });
    const halfId = await recipient([ann.id], { addressId: half.id });
    await start();

    const result = await view();
    expect(result.addressed).toBe(1);
    expect(result.missingAddress).toBe(1);
    expect(result.cards.find((c) => c.recipientId === halfId)?.mailable).toBe(false);
  });

  it("leaves skipped cards in the list but out of every count", async () => {
    const people = await Promise.all(["A", "B", "C"].map((n) => person(n)));
    const homes = await Promise.all(people.map((p) => address(p.id)));
    const xmas = await christmas();
    const ids: string[] = [];
    for (let i = 0; i < people.length; i += 1) {
      ids.push(await recipient([people[i].id], { addressId: homes[i].id, cardTypeId: xmas.id }));
    }
    await recipient([(await person("D")).id]); // no address, counted as missing
    await start();
    const stamp = new Date("2026-12-01T12:00:00Z");
    await prisma.card.updateMany({
      where: { recipientId: { in: [ids[0], ids[1]] } },
      data: { labelPrintedAt: stamp, sentAt: stamp },
    });
    // The skipped one is printed and sent too, so each count would show it.
    await prisma.card.updateMany({ where: { recipientId: ids[1] }, data: { skipped: true } });

    const result = await view();
    expect(result.cards).toHaveLength(4);
    expect(result.cards.find((c) => c.recipientId === ids[1])?.skipped).toBe(true);
    expect(result.total).toBe(3);
    expect(result.byType).toEqual([
      { cardTypeId: xmas.id, label: "Merry Christmas", count: 2 },
      { cardTypeId: null, label: NO_CARD_TYPE_LABEL, count: 1 },
    ]);
    expect(result.addressed).toBe(2);
    expect(result.missingAddress).toBe(1);
    expect(result.printed).toBe(1);
    expect(result.sent).toBe(1);
  });

  it("shows a sent card's stored type label and an unsent card's live one", async () => {
    const xmas = await christmas();
    const sentId = await recipient([(await person("A")).id], { cardTypeId: xmas.id });
    const unsentId = await recipient([(await person("B")).id], { cardTypeId: xmas.id });
    await start();
    expect((await updateCard(ownerId, UNLOCKED, (await cardFor(sentId)).id, { sent: true }, NOW)).ok).toBe(true);

    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { label: "Christmas Greetings" } });

    const result = await view();
    expect(result.cards.find((c) => c.recipientId === sentId)?.cardTypeLabel).toBe("Merry Christmas");
    expect(result.cards.find((c) => c.recipientId === unsentId)?.cardTypeLabel).toBe("Christmas Greetings");
    // The summary agrees with the rows: the sent card is counted under the
    // label it went out with, the unsent one under the live label.
    expect(result.byType).toEqual([
      { cardTypeId: xmas.id, label: "Christmas Greetings", count: 1 },
      { cardTypeId: xmas.id, label: "Merry Christmas", count: 1 },
    ]);
  });

  it("counts sent cards under one entry when their saved label is the live one", async () => {
    const xmas = await christmas();
    const a = await recipient([(await person("A")).id], { cardTypeId: xmas.id });
    await recipient([(await person("B")).id], { cardTypeId: xmas.id });
    await start();
    expect((await updateCard(ownerId, UNLOCKED, (await cardFor(a)).id, { sent: true }, NOW)).ok).toBe(true);

    expect((await view()).byType).toEqual([{ cardTypeId: xmas.id, label: "Merry Christmas", count: 2 }]);
  });

  it("flags a card with an archived member", async () => {
    const archived = await person("Old", null, { isArchived: true });
    const current = await person("New");
    const flagged = await recipient([archived.id, current.id]);
    const plain = await recipient([current.id]);
    await start();

    const result = await view();
    expect(result.cards.find((c) => c.recipientId === flagged)?.hasArchivedMember).toBe(true);
    expect(result.cards.find((c) => c.recipientId === plain)?.hasArchivedMember).toBe(false);
  });

  it("lists a recipient left with no members as not mailable", async () => {
    const gone = await person("Gone");
    const home = await address(gone.id);
    const orphan = await recipient([gone.id], { addressId: home.id });
    await start();
    // The contact delete path will remove the recipient in a later change; for
    // now the membership cascades and the recipient remains.
    await prisma.contact.delete({ where: { id: gone.id } });

    const result = await view();
    expect(result.cards.map((c) => c.recipientId)).toEqual([orphan]);
    expect(result.cards[0].mailable).toBe(false);
    expect(result.cards[0].lifeEvents).toEqual([]);
    expect(result.missingAddress).toBe(1);

    const listed = await listRecipients(ownerId, UNLOCKED);
    expect(listed.map((r) => [r.id, r.members, r.mailable])).toEqual([[orphan, [], false]]);
  });

  it("returns last year's note for the same recipient", async () => {
    const tom = await person("Tom");
    const id = await recipient([tom.id]);
    await start(2025);
    await start(2026);
    const last = await cardFor(id, 2025);
    expect((await updateCard(ownerId, UNLOCKED, last.id, { personalNote: "Congrats on the move" }, NOW)).ok).toBe(
      true,
    );

    const [card] = (await view()).cards;
    expect(card.lastYearNote).toEqual({ value: "Congrats on the move" });
    expect(card.personalNote).toBeNull();

    const [previous] = (await view(UNLOCKED, 2025)).cards;
    expect(previous.lastYearNote).toBeNull();
  });

  it("withholds a life event whose participant is private while locked, though the card's members are public", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    await recipient([open.id]);
    await lifeEvent(open.id, "Married", "2026-06-01", [open.id, secret.id]);
    await start();

    expect((await view(LOCKED)).cards[0].lifeEvents).toEqual([]);
    expect((await view(UNLOCKED)).cards[0].lifeEvents.map((e) => e.title)).toEqual(["Married"]);
  });

  it("picks life events from the window, through anchor or participant, once each, newest first", async () => {
    const ann = await person("Ann");
    const ben = await person("Ben");
    const cara = await person("Cara");
    await recipient([ann.id, ben.id]);
    await lifeEvent(ann.id, "Too old", "2025-12-04");
    const edge = await lifeEvent(ann.id, "Window start", "2025-12-05");
    const shared = await lifeEvent(ann.id, "Shared", "2026-03-01", [ann.id, ben.id]);
    const viaBen = await lifeEvent(cara.id, "Cara and Ben", "2026-08-01", [cara.id, ben.id]);
    await lifeEvent(cara.id, "Cara alone", "2026-09-01", [cara.id]);
    const today = await lifeEvent(ben.id, "Today", "2026-12-05");
    await lifeEvent(ann.id, "Tomorrow", "2026-12-06");
    await start();

    expect((await view()).cards[0].lifeEvents).toEqual([
      { id: today.id, title: "Today", date: date("2026-12-05"), precision: "DAY", contactName: "Ben" },
      { id: viaBen.id, title: "Cara and Ben", date: date("2026-08-01"), precision: "DAY", contactName: "Cara" },
      { id: shared.id, title: "Shared", date: date("2026-03-01"), precision: "DAY", contactName: "Ann" },
      { id: edge.id, title: "Window start", date: date("2025-12-05"), precision: "DAY", contactName: "Ann" },
    ]);
  });

  it("shows at most five life events per card", async () => {
    const ann = await person("Ann");
    await recipient([ann.id]);
    for (let month = 1; month <= 7; month += 1) {
      await lifeEvent(ann.id, `Month ${month}`, `2026-0${month}-15`);
    }
    await start();

    expect((await view()).cards[0].lifeEvents.map((e) => e.title)).toEqual([
      "Month 7",
      "Month 6",
      "Month 5",
      "Month 4",
      "Month 3",
    ]);
  });

  it("resolves the default year to 2026 at 03:00 UTC on New Year's Day in New York", async () => {
    const now = new Date("2027-01-01T03:00:00Z");
    await recipient([(await person("Tom")).id]);
    await start(2026, now);

    const year = currentCardYear(now, TZ);
    const result = await getYearView(ownerId, UNLOCKED, year, now, TZ);
    expect(result.year).toBe(2026);
    expect(result.seasonExists).toBe(true);
    expect(result.cards).toHaveLength(1);
  });

  // ----------------------------------------------------------- updateCard

  it("answers a hidden card while locked as not-found and changes nothing", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    const hidden = await recipient([open.id, secret.id]);
    await start();
    const card = await cardFor(hidden);

    expect(await updateCard(ownerId, LOCKED, card.id, { skipped: true, personalNote: "x" }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateCard(ownerId, LOCKED, "no-such-card", { skipped: true }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    const after = await cardFor(hidden);
    expect(after.skipped).toBe(false);
    expect(after.personalNote).toBeNull();
  });

  it("refuses another account's card and card type, and a turned-off type, as not-found", async () => {
    const tom = await person("Tom");
    const id = await recipient([tom.id]);
    await start();
    const card = await cardFor(id);
    const theirType = await term("merry-christmas", otherId);
    const off = await hanukkah();
    await prisma.taxonomyTerm.update({ where: { id: off.id }, data: { isActive: false } });

    expect(await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: theirType.id }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: off.id }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await updateCard(otherId, UNLOCKED, card.id, { skipped: true }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
    const after = await cardFor(id);
    expect(after.cardTypeId).toBeNull();
    expect(after.skipped).toBe(false);
  });

  it("refreshes the label copy when the type changes, and clears both when it is removed", async () => {
    const xmas = await christmas();
    const hol = await holidays();
    const id = await recipient([(await person("Tom")).id], { cardTypeId: xmas.id });
    await start();
    const card = await cardFor(id);

    expect((await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: hol.id }, NOW)).ok).toBe(true);
    let after = await cardFor(id);
    expect([after.cardTypeId, after.cardTypeLabel]).toEqual([hol.id, "Happy Holidays"]);

    expect((await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: null }, NOW)).ok).toBe(true);
    after = await cardFor(id);
    expect([after.cardTypeId, after.cardTypeLabel]).toEqual([null, null]);
  });

  it("saves a note beside a re-sent card type that was turned off since, leaving the type as it was", async () => {
    const xmas = await christmas();
    const hol = await holidays();
    const id = await recipient([(await person("Tom")).id], { cardTypeId: xmas.id });
    await start();
    const card = await cardFor(id);
    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { isActive: false } });

    const result = await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: xmas.id, personalNote: "Hello" }, NOW);

    expect(result).toEqual({ ok: true, data: undefined });
    const after = await cardFor(id);
    expect([after.cardTypeId, after.cardTypeLabel]).toEqual([xmas.id, "Merry Christmas"]);
    expect(readField(after.personalNote, { ownerId, field: "card.personalNote" })).toEqual({ value: "Hello" });

    // Choosing it for a card that does not already carry it is still refused.
    await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: hol.id }, NOW);
    expect(await updateCard(ownerId, UNLOCKED, card.id, { cardTypeId: xmas.id }, NOW)).toEqual({
      ok: false,
      reason: "not-found",
    });
  });

  it("stamps sentAt and refreshes the label when sent, and clears sentAt when unsent", async () => {
    const xmas = await christmas();
    const id = await recipient([(await person("Tom")).id], { cardTypeId: xmas.id });
    await start();
    const card = await cardFor(id);
    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { label: "Noel" } });

    expect((await updateCard(ownerId, UNLOCKED, card.id, { sent: true }, NOW)).ok).toBe(true);
    let after = await cardFor(id);
    expect(after.sentAt).toEqual(NOW);
    expect(after.cardTypeLabel).toBe("Noel");

    expect((await updateCard(ownerId, UNLOCKED, card.id, { sent: false }, NOW)).ok).toBe(true);
    after = await cardFor(id);
    expect(after.sentAt).toBeNull();
  });

  it("leaves an already-sent card's date and label alone when sent is re-submitted, and still saves the note", async () => {
    const xmas = await christmas();
    const id = await recipient([(await person("Tom")).id], { cardTypeId: xmas.id });
    await start();
    const card = await cardFor(id);
    expect((await updateCard(ownerId, UNLOCKED, card.id, { sent: true }, NOW)).ok).toBe(true);
    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { label: "Noel" } });

    const later = new Date("2026-12-20T12:00:00Z");
    expect((await updateCard(ownerId, UNLOCKED, card.id, { sent: true, personalNote: "x" }, later)).ok).toBe(true);

    const after = await cardFor(id);
    expect(after.sentAt).toEqual(NOW);
    expect(after.cardTypeLabel).toBe("Merry Christmas");
    expect(readField(after.personalNote, { ownerId, field: "card.personalNote" })).toEqual({ value: "x" });
  });

  it("stamps labelPrintedAt once when printed by hand, clears it when unprinted, and leaves it when absent", async () => {
    const id = await recipient([(await person("Tom")).id]);
    await start();
    const card = await cardFor(id);

    expect((await updateCard(ownerId, UNLOCKED, card.id, { printed: true }, NOW)).ok).toBe(true);
    expect((await cardFor(id)).labelPrintedAt).toEqual(NOW);

    // Already printed: re-submitting never re-stamps.
    const later = new Date("2026-12-20T12:00:00Z");
    expect((await updateCard(ownerId, UNLOCKED, card.id, { printed: true }, later)).ok).toBe(true);
    expect((await cardFor(id)).labelPrintedAt).toEqual(NOW);

    // Absent leaves it.
    expect((await updateCard(ownerId, UNLOCKED, card.id, { personalNote: "x" }, later)).ok).toBe(true);
    expect((await cardFor(id)).labelPrintedAt).toEqual(NOW);

    expect((await updateCard(ownerId, UNLOCKED, card.id, { printed: false }, later)).ok).toBe(true);
    expect((await cardFor(id)).labelPrintedAt).toBeNull();
  });

  it("encrypts the note and from line, clears them on null or blank, and leaves unpatched fields byte-identical", async () => {
    const id = await recipient([(await person("Tom")).id]);
    await start();
    const card = await cardFor(id);

    expect(
      (await updateCard(ownerId, UNLOCKED, card.id, { personalNote: "Lovely to see you", fromLine: "The Whitfields" }, NOW))
        .ok,
    ).toBe(true);
    const written = await cardFor(id);
    expect(written.personalNote).not.toContain("Lovely");
    expect(written.fromLine).not.toContain("Whitfields");
    expect(readField(written.personalNote, { ownerId, field: "card.personalNote" })).toEqual({
      value: "Lovely to see you",
    });
    expect(readField(written.fromLine, { ownerId, field: "card.fromLine" })).toEqual({ value: "The Whitfields" });

    expect((await updateCard(ownerId, UNLOCKED, card.id, { skipped: true }, NOW)).ok).toBe(true);
    const toggled = await cardFor(id);
    expect(toggled.skipped).toBe(true);
    expect(toggled.personalNote).toBe(written.personalNote);
    expect(toggled.fromLine).toBe(written.fromLine);
    expect(toggled.sentAt).toBeNull();

    expect((await updateCard(ownerId, UNLOCKED, card.id, { personalNote: null, fromLine: "   " }, NOW)).ok).toBe(true);
    const cleared = await cardFor(id);
    expect(cleared.personalNote).toBeNull();
    expect(cleared.fromLine).toBeNull();
  });

  // ------------------------------------------------------ season messages

  it("saves a message, creating the season, and encrypts it", async () => {
    const xmas = await christmas();

    expect(await saveSeasonMessage(ownerId, 2026, xmas.id, "Peace and joy", NOW, TZ)).toEqual({
      ok: true,
      data: undefined,
    });
    const season = await prisma.cardSeason.findFirstOrThrow({ where: { ownerId, year: 2026 } });
    const stored = await prisma.cardSeasonMessage.findFirstOrThrow({ where: { seasonId: season.id } });
    expect(stored.body).not.toContain("Peace");
    expect(readField(stored.body, { ownerId, field: "cardSeasonMessage.body" })).toEqual({ value: "Peace and joy" });

    // A second save replaces the same row.
    await saveSeasonMessage(ownerId, 2026, xmas.id, "Warm wishes", NOW, TZ);
    expect(await prisma.cardSeasonMessage.count()).toBe(1);

    // A blank body removes it.
    await saveSeasonMessage(ownerId, 2026, xmas.id, "  ", NOW, TZ);
    expect(await prisma.cardSeasonMessage.count()).toBe(0);
  });

  it("survives two concurrent first saves of a message for a new year", async () => {
    // Both can find no season and no message; the loser's insert meets a
    // unique key and must retry rather than fail.
    const xmas = await christmas();

    const results = await Promise.all([
      saveSeasonMessage(ownerId, 2026, xmas.id, "Peace and joy", NOW, TZ),
      saveSeasonMessage(ownerId, 2026, xmas.id, "Warm wishes", NOW, TZ),
    ]);

    expect(results).toEqual([
      { ok: true, data: undefined },
      { ok: true, data: undefined },
    ]);
    expect(await prisma.cardSeason.count({ where: { ownerId, year: 2026 } })).toBe(1);
    expect(await prisma.cardSeasonMessage.count({ where: { ownerId } })).toBe(1);
  });

  it("refuses another account's or a turned-off card type as not-found, and a bad year as invalid", async () => {
    const theirs = await term("merry-christmas", otherId);
    const off = await hanukkah();
    await prisma.taxonomyTerm.update({ where: { id: off.id }, data: { isActive: false } });
    const xmas = await christmas();

    expect(await saveSeasonMessage(ownerId, 2026, theirs.id, "Hi", NOW, TZ)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await saveSeasonMessage(ownerId, 2026, off.id, "Hi", NOW, TZ)).toEqual({ ok: false, reason: "not-found" });
    expect(await saveSeasonMessage(ownerId, 2026, "no-such-type", "Hi", NOW, TZ)).toEqual({
      ok: false,
      reason: "not-found",
    });
    expect(await saveSeasonMessage(ownerId, 1800, xmas.id, "Hi", NOW, TZ)).toEqual({ ok: false, reason: "invalid" });
    expect(await prisma.cardSeason.count()).toBe(0);
    expect(await prisma.cardSeasonMessage.count()).toBe(0);
  });

  it("lists one message slot per active card type in order, with last year's beside it", async () => {
    const xmas = await christmas();
    const hol = await holidays();
    const han = await hanukkah();
    await prisma.taxonomyTerm.update({ where: { id: xmas.id }, data: { sortOrder: 0 } });
    await prisma.taxonomyTerm.update({ where: { id: hol.id }, data: { sortOrder: 1 } });
    await prisma.taxonomyTerm.update({ where: { id: han.id }, data: { sortOrder: 2, isActive: false } });
    await saveSeasonMessage(ownerId, 2025, xmas.id, "Last year", NOW, TZ);
    await saveSeasonMessage(ownerId, 2026, xmas.id, "This year", NOW, TZ);

    expect(await getSeasonMessages(ownerId, 2026)).toEqual([
      { cardTypeId: xmas.id, label: "Merry Christmas", body: { value: "This year" }, lastYear: { value: "Last year" } },
      { cardTypeId: hol.id, label: "Happy Holidays", body: null, lastYear: null },
    ]);
  });

  // ------------------------------------------------------- recipient list

  it("sorts by envelope name ignoring case and accents, unreadable names last in creation order", async () => {
    const carl = await recipient([(await person("Carl", "Evans")).id]);
    const beth = await recipient([(await person("beth", "Carter")).id]);
    const alvaro = await recipient([(await person("Álvaro", "Diaz")).id]);

    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    const lateUnreadable = await recipient([(await person("Zoe")).id]);
    const earlyUnreadable = await recipient([(await person("Yan")).id]);
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await prisma.cardRecipient.update({
      where: { id: earlyUnreadable },
      data: { createdAt: new Date("2020-01-01T00:00:00Z") },
    });
    await prisma.cardRecipient.update({
      where: { id: lateUnreadable },
      data: { createdAt: new Date("2021-01-01T00:00:00Z") },
    });
    const expected = [alvaro, beth, carl, earlyUnreadable, lateUnreadable];

    const listed = await listRecipients(ownerId, UNLOCKED);
    expect(listed.map((r) => r.id)).toEqual(expected);
    expect(listed[3].envelopeName).toEqual({ unreadable: true });

    await start();
    expect((await view()).cards.map((c) => c.recipientId)).toEqual(expected);
  });

  it("lists recipients with members, their addresses and the live type label, filtered by the lock", async () => {
    const tom = await person("Tom", "Whitfield");
    const ann = await person("Ann", "Whitfield");
    const secret = await person("Secret", null, { isPrivate: true });
    const home = await prisma.address.create({
      data: { contactId: tom.id, label: "Home", line1: "12 Oak St", city: "Falls Church", region: "VA" },
    });
    const xmas = await christmas();
    const shown = await recipient([tom.id, ann.id], { cardTypeId: xmas.id, addressId: home.id, notes: "Two dogs" });
    await recipient([ann.id, secret.id]);

    const locked = await listRecipients(ownerId, LOCKED);
    expect(locked).toEqual([
      {
        id: shown,
        envelopeName: { value: "Tom and Ann Whitfield" },
        greetingName: { value: "Tom and Ann" },
        notes: { value: "Two dogs" },
        cardTypeId: xmas.id,
        cardTypeLabel: "Merry Christmas",
        addressId: home.id,
        mailable: true,
        isActive: true,
        hasArchivedMember: false,
        members: [
          {
            contactId: tom.id,
            name: "Tom Whitfield",
            isArchived: false,
            addresses: [{ id: home.id, text: "Home · Falls Church, VA" }],
          },
          { contactId: ann.id, name: "Ann Whitfield", isArchived: false, addresses: [] },
        ],
      },
    ]);

    expect(await listRecipients(ownerId, UNLOCKED)).toHaveLength(2);
  });

  it("names each address by label, city and region, never its street, postal code or second line", async () => {
    const tom = await person("Tom", "Whitfield");
    const street = "1200 Example Street Northwest";
    await prisma.address.create({
      data: { contactId: tom.id, label: "Home", line1: street, line2: "Unit 9B", city: "Falls Church", region: "VA", postalCode: "22046" },
    });
    await prisma.address.create({
      data: { contactId: tom.id, label: "Work", line1: "77 Placeholder Boulevard", city: "Arlington", region: "VA", postalCode: "22201" },
    });
    await prisma.address.create({ data: { contactId: tom.id, line1: "5 Quiet Lane", postalCode: "20001" } });
    await recipient([tom.id], { addressId: null });

    const listed = await listRecipients(ownerId, UNLOCKED);
    // "Address N" is by position; the order of the three is not under test.
    const texts = listed[0].members[0].addresses.map((a) => a.text).sort();
    expect(texts).toHaveLength(3);
    expect(texts[0]).toMatch(/^Address [1-3]$/);
    expect(texts.slice(1)).toEqual(["Home · Falls Church, VA", "Work · Arlington, VA"]);
    const serialised = JSON.stringify(listed);
    for (const hidden of ["1200 Example", "Placeholder", "Quiet Lane", "Unit 9B", "22046", "22201", "20001"]) {
      expect(serialised).not.toContain(hidden);
    }
  });

  it("adds the street's first twelve characters only where two options would read the same", async () => {
    const tom = await person("Tom", "Whitfield");
    const street = "1200 Example Street Northwest";
    await prisma.address.create({
      data: { contactId: tom.id, label: "Home", line1: street, city: "Falls Church", region: "VA", postalCode: "22046" },
    });
    await prisma.address.create({
      data: { contactId: tom.id, label: "Home", line1: "77 Placeholder Boulevard", city: "Falls Church", region: "VA" },
    });
    await recipient([tom.id], { addressId: null });

    const listed = await listRecipients(ownerId, UNLOCKED);
    expect(listed[0].members[0].addresses.map((a) => a.text).sort()).toEqual([
      "Home · Falls Church, VA · 1200 Example…",
      "Home · Falls Church, VA · 77 Placehold…",
    ]);
    const serialised = JSON.stringify(listed);
    expect(serialised).toContain("1200 Example…");
    expect(serialised).not.toContain("1200 Example ");
    expect(serialised).not.toContain("Example Street");
    expect(serialised).not.toContain("Placeholder Boulevard");
    expect(serialised).not.toContain("22046");
  });
});
