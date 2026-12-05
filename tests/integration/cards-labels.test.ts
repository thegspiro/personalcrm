import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, hasTestDatabase, prisma, reset } from "./db";
import type { PrivacyScope } from "@/server/privacy/where";
import { labelLines, type LabelAddress } from "@/lib/cards";

/**
 * Label sheets, marking labels printed, and the password re-entry window that
 * guards the label page — driven directly with an owner and a scope.
 *
 * An id the caller may not see — another account's, hidden by the lock, or
 * nonexistent — is silently absent from a sheet and silently not counted when
 * marking, so neither can be used to probe for ids.
 */
const state = vi.hoisted(() => ({ token: null as string | null, issued: null as string | null }));

vi.mock("@/server/db/client", async () => ({ prisma: (await import("./db")).prisma }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (state.token === null ? undefined : { value: state.token }),
    // Remembers the token a new session is issued, so a test can sign in with it.
    set: (_name: string, value: string) => {
      state.issued = value;
    },
  }),
}));

const { createRecipient, markLabelsPrinted, startSeason, updateCard, MAX_LABELS_PER_MARK } = await import(
  "@/server/services/cards"
);
const { getLabelSheet } = await import("@/server/queries/cards");
const { encryptField } = await import("@/server/crypto/data-encryption");
const { REAUTH_WINDOW_MS, hasRecentReauth, markReauthenticated } = await import("@/server/auth/recent-reauth");
const { createSession, secureSessionsAfterPasswordChange } = await import("@/server/auth/session");

const LOCKED: PrivacyScope = { enabled: true, unlocked: false };
const UNLOCKED: PrivacyScope = { enabled: true, unlocked: true };

const KEY_A = "a".repeat(32);
const KEY_B = "b".repeat(32);

const NOW = new Date("2026-12-05T15:00:00Z");
const TZ = "America/New_York";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");

let savedKey: string | undefined;

describe.skipIf(!hasTestDatabase)("card labels", () => {
  let ownerId: string;
  let otherId: string;

  beforeEach(async () => {
    savedKey = process.env.DATA_ENCRYPTION_KEY;
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    state.token = null;
    state.issued = null;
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

  const person = (firstName: string, lastName: string | null = null, extra: { isPrivate?: boolean } = {}, owner = ownerId) =>
    prisma.contact.create({ data: { ownerId: owner, firstName, lastName, ...extra } });

  const OAK: LabelAddress = {
    line1: "12 Oak St",
    line2: null,
    city: "Falls Church",
    region: "VA",
    postalCode: "22046",
    country: "USA",
  };

  const address = (contactId: string, fields: Partial<LabelAddress> = {}) =>
    prisma.address.create({ data: { contactId, ...OAK, ...fields } });

  /** A recipient for one or more people, mailed to the first one's new address. */
  async function addressed(
    people: { id: string }[],
    envelopeName: string,
    fields: Partial<LabelAddress> = {},
    owner = ownerId,
  ): Promise<string> {
    const home = await address(people[0].id, fields);
    const result = await createRecipient(owner, UNLOCKED, {
      contactIds: people.map((p) => p.id),
      envelopeName,
      addressId: home.id,
    });
    if (!result.ok) throw new Error(`createRecipient refused: ${result.reason}`);
    return result.data.id;
  }

  async function start(owner = ownerId, year = 2026): Promise<void> {
    const result = await startSeason(owner, year, NOW, TZ);
    if (!result.ok) throw new Error(`startSeason refused: ${result.reason}`);
  }

  const cardFor = (recipientId: string, year = 2026) =>
    prisma.card.findFirstOrThrow({ where: { recipientId, season: { year } } });

  const sheet = (selection: "unprinted" | { cardIds: string[] } = "unprinted", scope: PrivacyScope = UNLOCKED, year = 2026) =>
    getLabelSheet(ownerId, scope, year, selection);

  async function returnAddress(value: Record<string, string | null>) {
    await prisma.userPreference.upsert({
      where: { userId: ownerId },
      create: {
        userId: ownerId,
        cardReturnAddress: encryptField(JSON.stringify(value), {
          ownerId,
          field: "userPreference.cardReturnAddress",
        }),
      },
      update: {
        cardReturnAddress: encryptField(JSON.stringify(value), {
          ownerId,
          field: "userPreference.cardReturnAddress",
        }),
      },
    });
  }

  const HOME = { line1: "1 Home Rd", line2: null, city: "Arlington", region: "VA", postalCode: "22201", country: "USA" };

  // ------------------------------------------------------- getLabelSheet

  it("prints the lines labelLines gives for a mailable recipient", async () => {
    const tom = await person("Tom", "Whitfield");
    const recipientId = await addressed([tom], "Tom Whitfield");
    await start();
    const card = await cardFor(recipientId);

    const result = await sheet();
    expect(result.labels).toEqual([{ cardId: card.id, lines: labelLines("Tom Whitfield", OAK, null) }]);
    expect(result.labels[0].lines).toEqual(["Tom Whitfield", "12 Oak St", "Falls Church, VA 22046", "USA"]);
    expect(result.skipped).toEqual([]);
  });

  it("leaves the home country off when it matches the return address, and prints any other", async () => {
    const tom = await person("Tom");
    const ana = await person("Ana");
    const domestic = await addressed([tom], "Tom");
    const abroad = await addressed([ana], "Ana", { city: "Lisbon", region: null, postalCode: "1100", country: "Portugal" });
    await returnAddress(HOME);
    await start();

    const result = await sheet();
    const byCard = new Map(result.labels.map((l) => [l.cardId, l.lines]));
    expect(byCard.get((await cardFor(domestic)).id)).toEqual(["Tom", "12 Oak St", "Falls Church, VA 22046"]);
    expect(byCard.get((await cardFor(abroad)).id)).toEqual(["Ana", "12 Oak St", "Lisbon 1100", "Portugal"]);
  });

  it("prints the country when the return address cannot be read", async () => {
    const tom = await person("Tom");
    await addressed([tom], "Tom");
    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    await returnAddress(HOME);
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await start();

    expect((await sheet()).labels[0].lines).toContain("USA");
  });

  it("lists a recipient with no street line in skipped, not in labels", async () => {
    const tom = await person("Tom");
    const recipientId = await addressed([tom], "Tom", { line1: null });
    await start();
    const card = await cardFor(recipientId);

    const result = await sheet();
    expect(result.labels).toEqual([]);
    expect(result.skipped).toEqual([{ cardId: card.id, envelopeName: { value: "Tom" }, reason: "no-address" }]);
  });

  it("lists a recipient with no address, or no members left, in skipped", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const created = await createRecipient(ownerId, UNLOCKED, { contactIds: [tom.id], envelopeName: "Tom" });
    if (!created.ok) throw new Error("createRecipient refused");
    const orphan = await addressed([ann], "Ann");
    await start();
    // Ann's contact is deleted: the recipient keeps its address pointer but no members.
    await prisma.cardRecipientMember.deleteMany({ where: { recipientId: orphan } });

    const result = await sheet();
    expect(result.labels).toEqual([]);
    expect(result.skipped.map((s) => s.cardId).sort()).toEqual(
      [(await cardFor(created.data.id)).id, (await cardFor(orphan)).id].sort(),
    );
    expect(result.skipped.map((s) => s.reason)).toEqual(["no-address", "no-address"]);
  });

  it("lists a card whose envelope name cannot be read in skipped, as unreadable", async () => {
    const tom = await person("Tom");
    process.env.DATA_ENCRYPTION_KEY = KEY_B;
    const recipientId = await addressed([tom], "Tom");
    process.env.DATA_ENCRYPTION_KEY = KEY_A;
    await start();

    const result = await sheet();
    expect(result.labels).toEqual([]);
    expect(result.skipped).toEqual([
      { cardId: (await cardFor(recipientId)).id, envelopeName: { unreadable: true }, reason: "unreadable-name" },
    ]);
  });

  it("lists a card whose envelope name decrypts to blank in skipped, never printing the street as its name", async () => {
    const tom = await person("Tom");
    const recipientId = await addressed([tom], "Tom");
    // The service refuses a blank name; this is a row written some other way.
    await prisma.cardRecipient.update({
      where: { id: recipientId },
      data: { envelopeName: encryptField("   ", { ownerId, field: "cardRecipient.envelopeName" }) },
    });
    await start();

    const result = await sheet();
    expect(result.labels).toEqual([]);
    expect(result.skipped).toEqual([
      { cardId: (await cardFor(recipientId)).id, envelopeName: { value: "   " }, reason: "no-name" },
    ]);
  });

  it("lists a label whose lines cannot fit its height even at 8pt in skipped, and prints the rest", async () => {
    // A 3 × 1 inch label has 54pt of room inside its padding.
    await prisma.userPreference.upsert({
      where: { userId: ownerId },
      create: { userId: ownerId, cardLabelHeightIn: "1.00" },
      update: { cardLabelHeightIn: "1.00" },
    });
    const fits = await addressed([await person("Ann")], "Ann");
    // About 120 characters: three rows at 8pt on a 3 inch label, plus four address lines.
    const longName = "Bartholomew, Maximiliana, Konstantinos, Evangeline, Theodora and Leopold Papadopoulou-Hargreaves-Whitfield";
    const tooTall = await addressed([await person("Bart")], longName, { line2: "Building C, Suite 1410", country: "Portugal" });
    await start();

    const result = await sheet();
    expect(result.labels.map((l) => l.cardId)).toEqual([(await cardFor(fits)).id]);
    expect(result.skipped).toEqual([
      { cardId: (await cardFor(tooTall)).id, envelopeName: { value: longName }, reason: "too-many-lines" },
    ]);
  });

  it("leaves skipped cards out of both lists", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const mailable = await addressed([tom], "Tom");
    const broken = await addressed([ann], "Ann", { line1: null });
    await start();
    for (const id of [mailable, broken]) {
      const card = await cardFor(id);
      expect(await updateCard(ownerId, UNLOCKED, card.id, { skipped: true }, NOW)).toEqual({ ok: true, data: undefined });
    }

    expect(await sheet()).toMatchObject({ labels: [], skipped: [] });
    const ids = [(await cardFor(mailable)).id, (await cardFor(broken)).id];
    expect(await sheet({ cardIds: ids })).toMatchObject({ labels: [], skipped: [] });
  });

  it("prints in the year view's order: by envelope name, ignoring case", async () => {
    const zed = await addressed([await person("Zed")], "zed Young");
    const amy = await addressed([await person("Amy")], "Amy Adams");
    const bob = await addressed([await person("Bob")], "bob Brown", { line1: null });
    const cal = await addressed([await person("Cal")], "Cal Clark");
    const dee = await addressed([await person("Dee")], "Dee Dunn", { city: null });
    await start();

    const result = await sheet();
    expect(result.labels.map((l) => l.lines[0])).toEqual(["Amy Adams", "Cal Clark", "zed Young"]);
    expect(result.skipped.map((s) => s.cardId)).toEqual([(await cardFor(bob)).id, (await cardFor(dee)).id]);
    expect(result.labels.map((l) => l.cardId)).toEqual([
      (await cardFor(amy)).id,
      (await cardFor(cal)).id,
      (await cardFor(zed)).id,
    ]);
  });

  it('"unprinted" leaves out printed cards; a selection reprints them', async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const printed = await addressed([tom], "Tom");
    const fresh = await addressed([ann], "Ann");
    await start();
    const printedCard = await cardFor(printed);
    const freshCard = await cardFor(fresh);
    await prisma.card.update({ where: { id: printedCard.id }, data: { labelPrintedAt: NOW } });

    expect((await sheet()).labels.map((l) => l.cardId)).toEqual([freshCard.id]);
    expect((await sheet({ cardIds: [printedCard.id] })).labels.map((l) => l.cardId)).toEqual([printedCard.id]);
  });

  it("a selection holds only the chosen cards, each once", async () => {
    const tom = await person("Tom");
    const ann = await person("Ann");
    const chosen = await addressed([tom], "Tom");
    await addressed([ann], "Ann");
    await start();
    const card = await cardFor(chosen);

    const result = await sheet({ cardIds: [card.id, card.id] });
    expect(result.labels.map((l) => l.cardId)).toEqual([card.id]);
    expect(await sheet({ cardIds: [] })).toMatchObject({ labels: [], skipped: [] });
  });

  it("gives no label for another account's card id, a nonexistent id, or another year's card", async () => {
    const mine = await person("Tom");
    const theirs = await person("Stranger", null, {}, otherId);
    await addressed([mine], "Tom");
    const foreign = await addressed([theirs], "Stranger", {}, otherId);
    await start();
    await start(otherId);
    const foreignCard = await cardFor(foreign);
    await start(ownerId, 2025);
    const lastYear = await prisma.card.findFirstOrThrow({ where: { ownerId, season: { year: 2025 } } });

    const result = await sheet({ cardIds: [foreignCard.id, "no-such-card", lastYear.id] });
    expect(result).toMatchObject({ labels: [], skipped: [] });
  });

  it("gives no label for a hidden recipient while locked, and one once unlocked", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    const shown = await addressed([open], "Open");
    const hidden = await addressed([secret], "Secret");
    const hiddenBroken = await addressed([open, secret], "Both", { line1: null });
    await start();
    const shownCard = await cardFor(shown);
    const hiddenCard = await cardFor(hidden);
    const hiddenBrokenCard = await cardFor(hiddenBroken);

    const locked = await sheet("unprinted", LOCKED);
    expect(locked.labels.map((l) => l.cardId)).toEqual([shownCard.id]);
    // A hidden card is not listed as skipped either: that would disclose it.
    expect(locked.skipped).toEqual([]);
    expect(await sheet({ cardIds: [hiddenCard.id, hiddenBrokenCard.id] }, LOCKED)).toMatchObject({
      labels: [],
      skipped: [],
    });

    const unlocked = await sheet("unprinted", UNLOCKED);
    expect(unlocked.labels.map((l) => l.cardId).sort()).toEqual([shownCard.id, hiddenCard.id].sort());
    expect(unlocked.skipped.map((s) => s.cardId)).toEqual([hiddenBrokenCard.id]);
  });

  it("uses the script font and a 3 × 2 inch label by default, and the saved ones after", async () => {
    const before = await sheet();
    expect(before).toMatchObject({ font: "script", widthIn: 3, heightIn: 2 });

    await prisma.userPreference.upsert({
      where: { userId: ownerId },
      create: { userId: ownerId, cardLabelFont: "garamond", cardLabelWidthIn: "4.00", cardLabelHeightIn: "1.33" },
      update: { cardLabelFont: "garamond", cardLabelWidthIn: "4.00", cardLabelHeightIn: "1.33" },
    });
    const after = await sheet();
    expect(after.font).toBe("garamond");
    expect(after.widthIn).toBe(4);
    expect(after.heightIn).toBe(1.33);
    expect(typeof after.widthIn).toBe("number");
  });

  it("reads an unknown stored font as script", async () => {
    await prisma.userPreference.create({ data: { userId: ownerId, cardLabelFont: "comic" } });
    expect((await sheet()).font).toBe("script");
  });

  it("returns an empty sheet, size and font filled in, for a year with no season", async () => {
    await prisma.userPreference.create({ data: { userId: ownerId, cardLabelFont: "plain" } });
    await addressed([await person("Tom")], "Tom");
    await start();

    expect(await sheet("unprinted", UNLOCKED, 2024)).toEqual({
      labels: [],
      skipped: [],
      widthIn: 3,
      heightIn: 2,
      font: "plain",
    });
  });

  it("returns an empty sheet rather than throwing when the key is missing", async () => {
    await addressed([await person("Tom")], "Tom");
    await start();
    delete process.env.DATA_ENCRYPTION_KEY;

    expect(await sheet()).toEqual({ labels: [], skipped: [], widthIn: 3, heightIn: 2, font: "script" });
  });

  // --------------------------------------------------- markLabelsPrinted

  it("marks only the caller's visible cards and reports how many", async () => {
    const open = await person("Open");
    const secret = await person("Secret", null, { isPrivate: true });
    const theirs = await person("Stranger", null, {}, otherId);
    const shown = await addressed([open], "Open");
    const hidden = await addressed([secret], "Secret");
    const foreign = await addressed([theirs], "Stranger", {}, otherId);
    await start();
    await start(otherId);
    const shownCard = await cardFor(shown);
    const hiddenCard = await cardFor(hidden);
    const foreignCard = await cardFor(foreign);

    const result = await markLabelsPrinted(
      ownerId,
      LOCKED,
      [shownCard.id, hiddenCard.id, foreignCard.id, "no-such-card"],
      NOW,
    );
    expect(result).toEqual({ ok: true, data: { marked: 1 } });
    expect((await cardFor(shown)).labelPrintedAt).toEqual(NOW);
    expect((await cardFor(hidden)).labelPrintedAt).toBeNull();
    expect((await cardFor(foreign)).labelPrintedAt).toBeNull();

    const later = new Date(NOW.getTime() + 60_000);
    expect(await markLabelsPrinted(ownerId, UNLOCKED, [shownCard.id, hiddenCard.id], later)).toEqual({
      ok: true,
      data: { marked: 1 },
    });
    // A reprint keeps the first date, and is not counted as newly marked.
    expect((await cardFor(shown)).labelPrintedAt).toEqual(NOW);
    expect((await cardFor(hidden)).labelPrintedAt).toEqual(later);
  });

  it("does not mark a skipped card", async () => {
    const recipientId = await addressed([await person("Tom")], "Tom");
    await start();
    const card = await cardFor(recipientId);
    await prisma.card.update({ where: { id: card.id }, data: { skipped: true } });

    expect(await markLabelsPrinted(ownerId, UNLOCKED, [card.id], NOW)).toEqual({ ok: true, data: { marked: 0 } });
    expect((await cardFor(recipientId)).labelPrintedAt).toBeNull();
  });

  it("answers the same for ids it cannot see as for ids that do not exist", async () => {
    const theirs = await person("Stranger", null, {}, otherId);
    const foreign = await addressed([theirs], "Stranger", {}, otherId);
    await start(otherId);
    const foreignCard = await cardFor(foreign);

    const probe = await markLabelsPrinted(ownerId, UNLOCKED, [foreignCard.id], NOW);
    expect(probe).toEqual({ ok: true, data: { marked: 0 } });
    expect(await markLabelsPrinted(ownerId, UNLOCKED, ["no-such-card"], NOW)).toEqual(probe);
  });

  it("counts a repeated id once", async () => {
    const recipientId = await addressed([await person("Tom")], "Tom");
    await start();
    const card = await cardFor(recipientId);

    expect(await markLabelsPrinted(ownerId, UNLOCKED, [card.id, card.id, card.id], NOW)).toEqual({
      ok: true,
      data: { marked: 1 },
    });
  });

  it("refuses an empty list and more than the limit, marking nothing", async () => {
    const recipientId = await addressed([await person("Tom")], "Tom");
    await start();
    const card = await cardFor(recipientId);

    expect(await markLabelsPrinted(ownerId, UNLOCKED, [], NOW)).toEqual({ ok: false, reason: "invalid" });
    const tooMany = [card.id, ...Array.from({ length: MAX_LABELS_PER_MARK }, (_, i) => `id-${i}`)];
    expect(MAX_LABELS_PER_MARK).toBe(500);
    expect(await markLabelsPrinted(ownerId, UNLOCKED, tooMany, NOW)).toEqual({ ok: false, reason: "invalid" });
    expect((await cardFor(recipientId)).labelPrintedAt).toBeNull();

    // Exactly the limit, after de-duplication, is accepted.
    const atLimit = [card.id, ...Array.from({ length: MAX_LABELS_PER_MARK - 1 }, (_, i) => `id-${i}`), card.id];
    expect(await markLabelsPrinted(ownerId, UNLOCKED, atLimit, NOW)).toEqual({ ok: true, data: { marked: 1 } });
  });

  it("marks without the encryption key, since it touches no encrypted column", async () => {
    const recipientId = await addressed([await person("Tom")], "Tom");
    await start();
    const card = await cardFor(recipientId);
    delete process.env.DATA_ENCRYPTION_KEY;

    expect(await markLabelsPrinted(ownerId, UNLOCKED, [card.id], NOW)).toEqual({ ok: true, data: { marked: 1 } });
  });

  // ------------------------------------------------ password re-entry window

  describe("password re-entry", () => {
    let currentId: string;
    let otherSessionId: string;

    beforeEach(async () => {
      state.token = "current-token";
      currentId = (
        await prisma.session.create({
          data: { userId: ownerId, tokenHash: hash("current-token"), expiresAt: new Date(Date.now() + 86_400_000) },
        })
      ).id;
      otherSessionId = (
        await prisma.session.create({
          data: { userId: ownerId, tokenHash: hash("other-token"), expiresAt: new Date(Date.now() + 86_400_000) },
        })
      ).id;
    });

    const reauthAt = async (id: string) =>
      (await prisma.session.findUniqueOrThrow({ where: { id }, select: { reauthenticatedAt: true } }))
        .reauthenticatedAt;

    it("marks only the current session", async () => {
      expect(await hasRecentReauth()).toBe(false);
      await markReauthenticated(ownerId);

      expect(await reauthAt(currentId)).not.toBeNull();
      expect(await reauthAt(otherSessionId)).toBeNull();
      expect(await hasRecentReauth()).toBe(true);

      state.token = "other-token";
      expect(await hasRecentReauth()).toBe(false);
    });

    it("lapses at ten minutes", async () => {
      await markReauthenticated(ownerId);
      const at = (await reauthAt(currentId))!;
      expect(await hasRecentReauth(new Date(at.getTime() + REAUTH_WINDOW_MS - 1000))).toBe(true);
      expect(await hasRecentReauth(new Date(at.getTime() + REAUTH_WINDOW_MS))).toBe(false);
    });

    it("is never fresh without a session, or on an expired one", async () => {
      state.token = null;
      await markReauthenticated(ownerId);
      expect(await hasRecentReauth()).toBe(false);

      state.token = "no-such-session";
      await markReauthenticated(ownerId);
      expect(await hasRecentReauth()).toBe(false);

      state.token = "current-token";
      await prisma.session.update({
        where: { id: currentId },
        data: { reauthenticatedAt: new Date(), expiresAt: new Date(Date.now() - 1000) },
      });
      expect(await hasRecentReauth()).toBe(false);
      expect(await reauthAt(otherSessionId)).toBeNull();
    });

    it("marks nothing when the session belongs to another account than the password checked", async () => {
      await markReauthenticated(otherId);

      expect(await reauthAt(currentId)).toBeNull();
      expect(await hasRecentReauth()).toBe(false);
    });

    it("starts a new session with the window closed, whatever an older one had", async () => {
      await markReauthenticated(ownerId);
      expect(await hasRecentReauth()).toBe(true);

      await createSession(ownerId);
      expect(state.issued).not.toBeNull();
      state.token = state.issued;

      expect(await hasRecentReauth()).toBe(false);
    });

    it("is cleared when a password change re-keys the session", async () => {
      await markReauthenticated(ownerId);
      const apply = await secureSessionsAfterPasswordChange(ownerId);
      await apply();

      expect(await reauthAt(currentId)).toBeNull();
    });
  });
});
