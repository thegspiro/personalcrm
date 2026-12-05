# Holiday Cards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a holiday card list to personalcrm: recipients, card types, yearly messages, a counts view, encrypted card text, and 2×3 inch label printing behind password re-entry.

**Architecture:** New owner-scoped card tables beside the existing people data, with card types as a new `TaxonomyKind`. A pure library holds name, label and date logic; a service layer owns writes, ownership checks and field encryption; queries apply a new privacy where-fragment; server actions and App Router pages sit on top. Card text is encrypted with AES-256-GCM under a new environment key, bound to the owning account and field.

**Tech Stack:** Next.js 15 App Router, React 19, TypeScript, Prisma, MariaDB, zod, Vitest, Playwright, s6-overlay shell scripts. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-04-holiday-cards-design.md`, amended by `docs/superpowers/plans/2026-12-04-holiday-cards-label-fonts-addendum.md` (where they differ, the addendum wins).

## Global Constraints

- No new npm dependencies.
- Every new table carries `ownerId` and uses same-owner composite keys (`[ownerId, id]`), as `HouseholdMember` does.
- Privacy is enforced in the query layer with where-fragments, including every count. Refusals for hidden or foreign ids read "not found", identical to a nonexistent id.
- The migration is additive, hand-reviewed, and ships a `down.sql`. No existing column or row changes.
- No code branches on a card type slug.
- An encrypted column never holds plain text. A missing or wrong key stops the card feature; it never falls back to plain text and never blanks a stored value.
- Addresses, names, notes, messages and the key are never logged.
- Card pages are never cached offline. The label page is sent `Cache-Control: no-store`.
- Follow `CLAUDE.md`, `AGENTS.md`, `Agent.md` and the `.claude/skills/db-change` and `privacy-check` checklists. Use `transact` from `src/server/db/transaction.ts` for multi-step writes.
- New tables are added to `TABLES` in `tests/integration/db.ts`.
- One `CHANGELOG.d/` fragment; `npm run verify` passes before every commit; `npx playwright test` passes before the final commit.
- Commit messages end with the session's attribution lines.
- This workspace cannot run Prisma, the database, the build or Playwright (the Prisma engine host is blocked). Run locally only what works without them: `npx vitest run <pure unit test file>`, `npm run lint`, `npm run lint:sw`, `npm run changelog:check`. Where a step says to run a database, build or end-to-end test, write the test, do not claim it ran, and say so in the report; GitHub CI on the pull request is the test bench for those.

## Review Focus

Conditions the spec implies but does not spell out, most likely first. Each has a test in the task named.

1. **A recipient whose address has no street line or no city** (the pointer is set but the row is half empty). Expected: counted as missing an address and left off the label page, not printed blank. Task 4, Task 7.
2. **A long envelope name or a four-line address on a 2×3 label.** Expected: the text shrinks or wraps inside one label; it never spills onto a second page and shifts every later label. Task 10.
3. **The key is changed after data exists.** Expected: affected text shows as unreadable, and saving an unrelated field on that row leaves the stored ciphertext untouched. Task 5.
4. **A card type is deactivated or deleted between years.** Expected: starting a year still creates the card, with no type, counted under "No card type"; it is not dropped from the list. Task 6.
5. **The year boundary.** Expected: "this year" and the twelve-month life-event window use the account's timezone, so the view does not roll to the next year at 7 p.m. Eastern on December 31. Task 4, Task 6.
6. **A name containing characters the Latin font files lack** (for example Greek, Cyrillic or accented Vietnamese). Expected: those characters fall back to a system font and the label still fits; no blank boxes. Task 10.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `src/server/crypto/data-encryption.ts` (new) | Encrypt and decrypt card fields under `DATA_ENCRYPTION_KEY` |
| `root/etc/s6-overlay/scripts/common.sh`, `s6-rc.d/svc-app/run`, `docker-compose.yml`, `.env.example` | Provision and publish the key |
| `prisma/schema.prisma`, `prisma/migrations/20261204120000_add_holiday_cards/{migration,down}.sql` | Tables and columns |
| `src/server/taxonomy/defaults.ts` | `CARD_TYPE` seeds |
| `src/server/privacy/where.ts`, `filter.ts` | `cardRecipientPrivacyWhere` |
| `src/lib/cards.ts` (new) | Pure logic: name suggestions, label lines, address completeness, year and window, label font list |
| `src/server/services/cards.ts` (new) | All card writes, ownership checks, encryption at the boundary |
| `src/server/queries/cards.ts` (new) | Reads: year view, recipients, labels, messages |
| `src/server/auth/recent-reauth.ts` (new) | Ten-minute re-entry window on the session |
| `src/server/actions/cards.ts` (new) | Server actions |
| `public/fonts/cards/**`, `src/app/(app)/cards/label-fonts.css` (new) | Bundled label fonts and their classes |
| `src/app/(app)/cards/**`, `src/components/cards/**` (new) | Pages and components |
| `src/server/services/contact-merge.ts`, `src/server/queries/export.ts`, contact delete path | Integration with existing features |

---

### Task 1: Data encryption key and field helper

**Files:**
- Create: `src/server/crypto/data-encryption.ts`, `tests/unit/data-encryption.test.ts`
- Modify: `root/etc/s6-overlay/scripts/common.sh` (`ensure_secrets`, `export_runtime_env`), `root/etc/s6-overlay/s6-rc.d/svc-app/run`, `docker-compose.yml`, `.env.example`, `tests/setup-env.ts`, `.github/workflows/ci.yml` (env for test jobs)

**Interfaces:**
- Produces:

```ts
export type DataField =
  | "cardRecipient.envelopeName" | "cardRecipient.greetingName" | "cardRecipient.notes"
  | "cardSeasonMessage.body" | "card.personalNote" | "card.fromLine"
  | "userPreference.cardFromLine" | "userPreference.cardReturnAddress";
export interface FieldContext { ownerId: string; field: DataField }
export function dataKeyAvailable(): boolean;
export function encryptField(plaintext: string, ctx: FieldContext): string;      // throws DataKeyMissingError
export function decryptField(stored: string, ctx: FieldContext): string | null;  // null = unreadable
export class DataKeyMissingError extends Error {}
```

- [ ] **Step 1: Write the failing tests** in `tests/unit/data-encryption.test.ts`:

```ts
it("round-trips a value", () => {
  const c = encryptField("Sam and Alex", ctx);
  expect(c.startsWith("d1.")).toBe(true);
  expect(c).not.toContain("Sam");
  expect(decryptField(c, ctx)).toBe("Sam and Alex");
});
it("produces a different ciphertext each time", () => { expect(encryptField("x", ctx)).not.toBe(encryptField("x", ctx)); });
it("refuses a value moved to another account", () => { expect(decryptField(encryptField("x", ctx), { ...ctx, ownerId: "other" })).toBeNull(); });
it("refuses a value moved to another field", () => { expect(decryptField(encryptField("x", ctx), { ...ctx, field: "card.personalNote" })).toBeNull(); });
it("returns null for plain text, a truncated value, and a value under a different key", ...);
it("throws DataKeyMissingError when the key is unset or shorter than 32 characters", ...);
it("keeps the purpose string pinned", () => { /* decrypt a ciphertext literal generated once with key "k".repeat(32) */ });
```

- [ ] **Step 2: Run** `npx vitest run tests/unit/data-encryption.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `data-encryption.ts`.** AES-256-GCM, 12-byte IV, 16-byte tag, same layout as `secrets.ts`. Key is `hkdfSync("sha256", process.env.DATA_ENCRYPTION_KEY, "personalcrm-card-data", "aes-256-gcm", 32)`. Additional authenticated data is `` `${ownerId}:${field}` ``. Output prefix `d1.`. Minimum key length 32. No `server-only` marker, matching `secrets.ts`. Do not modify `secrets.ts`.
- [ ] **Step 4: Run the tests.** Expected: PASS.
- [ ] **Step 5: Provision the key in the container.** In `common.sh`: `ensure_secrets` must also add `dataEncryptionKey` (`crypto.randomBytes(48).toString("base64url")`) and its early return must require **both** `authSecret` and `dataEncryptionKey`, or existing installs never gain the key. `export_runtime_env` exports `DATA_ENCRYPTION_KEY` from the environment when set, else from `secrets.json`, and publishes it to the container environment directory. Pass it through in `svc-app/run`. In `docker-compose.yml` add `DATA_ENCRYPTION_KEY: "${DATA_ENCRYPTION_KEY:-}"` (optional, so existing compose users are not broken). Document it in `.env.example`. Set a fixed 32+ character value in `tests/setup-env.ts` and the CI test jobs.
- [ ] **Step 6: Verify the scripts.** Run `bash -n root/etc/s6-overlay/scripts/common.sh` and `npm run verify`. Expected: both clean.
- [ ] **Step 7: Commit** `feat: add data encryption key and field helper`.

### Task 2: Schema, migration and card type seeds

**Files:**
- Modify: `prisma/schema.prisma`, `src/server/taxonomy/defaults.ts`, `tests/integration/db.ts`
- Create: `prisma/migrations/20261204120000_add_holiday_cards/migration.sql`, `down.sql`, `tests/integration/cards-migration.test.ts`

**Interfaces:**
- Produces these models (types are decisions; index names follow Prisma defaults):

```prisma
enum TaxonomyKind { ... HAPPENING_TYPE  CARD_TYPE }   // appended last

model CardRecipient {
  id String @id @default(cuid())
  ownerId String
  envelopeName String @db.Text      // encrypted
  greetingName String @db.Text      // encrypted
  notes String? @db.Text            // encrypted
  cardTypeId String?                // TaxonomyTerm, onDelete: SetNull
  addressId String?                 // Address, onDelete: SetNull, owner checked in service
  isActive Boolean @default(true)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  members CardRecipientMember[]
  cards Card[]
  @@unique([ownerId, id])
  @@index([ownerId, isActive])
}
model CardRecipientMember {
  recipientId String
  ownerId String
  contactId String
  sortOrder Int @default(0)
  // recipient via [ownerId, recipientId], contact via [ownerId, contactId], both onDelete: Cascade
  @@id([recipientId, contactId])
  @@index([ownerId, contactId])
}
model CardSeason {
  id String @id @default(cuid())
  ownerId String
  year Int
  createdAt DateTime @default(now())
  @@unique([ownerId, id])
  @@unique([ownerId, year])
}
model CardSeasonMessage {
  id String @id @default(cuid())
  ownerId String
  seasonId String                   // via [ownerId, seasonId], Cascade
  cardTypeId String                 // TaxonomyTerm, onDelete: Cascade
  body String @db.Text              // encrypted
  updatedAt DateTime @updatedAt
  @@unique([seasonId, cardTypeId])
}
model Card {
  id String @id @default(cuid())
  ownerId String
  seasonId String                   // via [ownerId, seasonId], Cascade
  recipientId String                // via [ownerId, recipientId], Cascade
  cardTypeId String?                // SetNull
  cardTypeLabel String? @db.VarChar(96)   // plain copy of the term label
  personalNote String? @db.Text     // encrypted
  fromLine String? @db.Text         // encrypted
  labelPrintedAt DateTime?
  sentAt DateTime?
  skipped Boolean @default(false)
  createdAt DateTime @default(now())
  updatedAt DateTime @updatedAt
  @@unique([seasonId, recipientId])
  @@index([ownerId, seasonId])
}
// UserPreference gains:
cardFromLine String? @db.Text             // encrypted
cardReturnAddress String? @db.Text        // encrypted JSON {line1,line2,city,region,postalCode,country}
cardLabelWidthIn Decimal @default(3.00) @db.Decimal(4, 2)
cardLabelHeightIn Decimal @default(2.00) @db.Decimal(4, 2)
cardLabelFont String @default("script") @db.VarChar(16)   // not encrypted; see Task 4 LABEL_FONTS
// Session gains:
reauthenticatedAt DateTime?
```

The return address is one encrypted JSON column, not six, so its shape is not visible in the database.

- `TAXONOMY_SEEDS.CARD_TYPE`: `merry-christmas` "Merry Christmas", `happy-holidays` "Happy Holidays", `happy-hanukkah` "Happy Hanukkah". Existing accounts receive them from `runStartupTasks` at boot; there is no data migration for terms.

- [ ] **Step 1: Write the failing test** `tests/integration/cards-migration.test.ts`: a new account provisioned with `provisionTaxonomies` has exactly three `CARD_TYPE` terms with those slugs; a `Card` with the same `(seasonId, recipientId)` twice is rejected; deleting a `Contact` removes its `CardRecipientMember` rows; deleting an `Address` nulls `CardRecipient.addressId`; a `CardRecipientMember` whose `ownerId` differs from its contact's owner is rejected by the database; a new `UserPreference` row has `cardLabelFont` equal to `"script"`.
- [ ] **Step 2: Run it.** Expected: FAIL, unknown models.
- [ ] **Step 3: Edit `schema.prisma`** as above, add the seeds, and run `npm run db:migrate -- --name add_holiday_cards`. Rename the folder to `20261204120000_add_holiday_cards`.
- [ ] **Step 4: Read the generated SQL.** It must contain only `CREATE TABLE`, `ADD COLUMN`, `ADD CONSTRAINT`, and one `MODIFY kind ENUM(...)` that appends `CARD_TYPE` last with every existing value in its existing position. No `DROP`.
- [ ] **Step 5: Write `down.sql`:** drop the five tables in dependency order, drop the added `UserPreference` columns (including `cardLabelFont`) and the `Session` column, delete `TaxonomyTerm` rows of kind `CARD_TYPE`, then restore the enum without `CARD_TYPE`.
- [ ] **Step 6: Add the five tables to `TABLES`** in `tests/integration/db.ts`.
- [ ] **Step 7: Run** the migration test, then apply `down.sql` and re-apply the migration against the test database by hand. Expected: tests PASS; down then up leaves `prisma migrate status` clean.
- [ ] **Step 8: Commit** `feat: add holiday card schema`.

### Task 3: Privacy fragment for recipients

**Files:**
- Modify: `src/server/privacy/where.ts`, `src/server/privacy/filter.ts`
- Test: `tests/integration/cards-privacy.test.ts` (new)

**Interfaces:**
- Produces: `cardRecipientPrivacyWhere(scope: PrivacyScope): Prisma.CardRecipientWhereInput`. Unlocked returns `{}`. Locked returns `{ members: { none: { contact: { isPrivate: true } } } }`. Re-exported from `filter.ts`. `Card` queries reach it through `recipient: cardRecipientPrivacyWhere(scope)`.

- [ ] **Step 1: Write the failing test:** with one public-only recipient and one recipient holding a public and a private member, a locked scope returns one recipient and an unlocked scope returns two; `count()` with the fragment returns 1 and 2.
- [ ] **Step 2: Run.** Expected: FAIL, export missing.
- [ ] **Step 3: Implement** the fragment, mirroring `householdPrivacyWhere`.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: hide card recipients with a private member while locked`.

### Task 4: Pure card logic

**Files:**
- Create: `src/lib/cards.ts`, `tests/unit/cards.test.ts`

**Interfaces:**
- Produces:

```ts
export interface CardPerson { firstName: string; lastName: string | null }
export function suggestCardNames(people: CardPerson[]): { envelopeName: string; greetingName: string };
export interface LabelAddress { line1: string | null; line2: string | null; city: string | null; region: string | null; postalCode: string | null; country: string | null }
export function isMailable(address: LabelAddress | null): boolean;            // needs line1 and city
export function labelLines(envelopeName: string, address: LabelAddress, homeCountry: string | null): string[];
export function currentCardYear(now: Date, timezone: string): number;
export function lifeEventWindowStart(now: Date, timezone: string): Date;      // same calendar day, 12 months earlier
export const LABEL_MIN_IN = 1, LABEL_MAX_IN = 8.5, CARD_YEAR_MIN = 1990;
export function isValidCardYear(year: number, now: Date, timezone: string): boolean;  // CARD_YEAR_MIN..current+1
export const LABEL_FONTS = ["script", "garamond", "playfair", "plain"] as const;
export type LabelFont = (typeof LABEL_FONTS)[number];
export function resolveLabelFont(value: string | null | undefined): LabelFont;   // unknown → "script"
```

- [ ] **Step 1: Write the failing tests:**

```ts
expect(suggestCardNames([{ firstName: "Sam", lastName: "Whitfield" }])).toEqual({ envelopeName: "Sam Whitfield", greetingName: "Sam" });
expect(suggestCardNames([sam, { firstName: "Alex", lastName: "Whitfield" }])).toEqual({ envelopeName: "Sam and Alex Whitfield", greetingName: "Sam and Alex" });
expect(suggestCardNames([sam, { firstName: "Alex", lastName: "Chen" }])).toEqual({ envelopeName: "Sam Whitfield and Alex Chen", greetingName: "Sam and Alex" });
expect(suggestCardNames([{ firstName: "Sam", lastName: null }])).toEqual({ envelopeName: "Sam", greetingName: "Sam" });
expect(suggestCardNames([sam, alexW, { firstName: "Jo", lastName: "Whitfield" }]).greetingName).toBe("Sam, Alex and Jo");
expect(isMailable({ ...addr, line1: null })).toBe(false);          // Review Focus 1
expect(isMailable({ ...addr, city: null })).toBe(false);
expect(labelLines("Sam Whitfield", addr, "United States")).toEqual(["Sam Whitfield", "12 Oak St", "Apt 4", "Falls Church, VA 22046"]);
expect(labelLines("Sam", { ...addr, country: "Canada" }, "United States").at(-1)).toBe("Canada");
expect(currentCardYear(new Date("2027-01-01T03:00:00Z"), "America/New_York")).toBe(2026);   // Review Focus 5
expect(lifeEventWindowStart(new Date("2026-12-04T17:00:00Z"), "America/New_York")).toEqual(plainDateToDb("2025-12-04"));
expect(resolveLabelFont("garamond")).toBe("garamond");
expect(resolveLabelFont("comic")).toBe("script");
expect(resolveLabelFont(null)).toBe("script");
expect(resolveLabelFont(undefined)).toBe("script");
```

- [ ] **Step 2: Run** `npx vitest run tests/unit/cards.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Use the date helpers in `src/lib/dates.ts`. A blank `line2` is omitted. Country comparison is case-insensitive and trimmed; a null home country prints the country.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add card name, label and year logic`.

### Task 5: Recipient service

**Files:**
- Create: `src/server/services/cards.ts`, `tests/integration/cards-recipients.test.ts`

**Interfaces:**
- Consumes: `encryptField`, `decryptField`, `dataKeyAvailable` (Task 1); `cardRecipientPrivacyWhere` (Task 3); `contactPrivacyWhere`; `suggestCardNames` (Task 4).
- Produces:

```ts
export type CardResult<T> = { ok: true; data: T } | { ok: false; reason: "not-found" | "key-missing" | "invalid" };
export type Readable = { value: string } | { unreadable: true };
export interface RecipientInput { contactIds: string[]; envelopeName?: string; greetingName?: string; notes?: string; cardTypeId?: string | null; addressId?: string | null }
export async function createRecipient(ownerId: string, scope: PrivacyScope, input: RecipientInput): Promise<CardResult<{ id: string }>>;
export async function updateRecipient(ownerId: string, scope: PrivacyScope, id: string, patch: Partial<RecipientInput> & { isActive?: boolean }): Promise<CardResult<void>>;
export async function removeRecipient(ownerId: string, scope: PrivacyScope, id: string): Promise<CardResult<void>>;
export async function addHouseholdAsRecipient(ownerId: string, scope: PrivacyScope, householdId: string): Promise<CardResult<{ id: string }>>;
export function readField(stored: string | null, ctx: FieldContext): Readable | null;
```

Rules the tests pin: every `contactId` must be the owner's and admitted by `contactPrivacyWhere(scope)`; `addressId` must belong to one of the recipient's members; `cardTypeId` must be the owner's active term of kind `CARD_TYPE`; names default from `suggestCardNames` when omitted; a recipient must keep at least one member; any failed check returns `not-found` and writes nothing; no uniqueness check across recipients. A patch only re-encrypts fields present in the patch.

- [ ] **Step 1: Write the failing tests:** creates with suggested names and stores no readable text in `envelopeName` (`not.toContain("Whitfield")`); second account's `contactId`, `addressId` and `cardTypeId` each return `not-found`; an address belonging to a non-member returns `not-found`; a private contact while locked returns `not-found`; updating a recipient that has a private member while locked returns `not-found`; the same person can be added to two recipients while locked or unlocked with identical results; `updateRecipient(id, { isActive: false })` on a row whose `notes` was encrypted under another key leaves the `notes` column byte-identical (Review Focus 3); with the key unset, `createRecipient` returns `key-missing` and inserts nothing.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement** in `transact`. Check `dataKeyAvailable()` first.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add card recipient service`.

### Task 6: Seasons, cards and the year view

**Files:**
- Modify: `src/server/services/cards.ts`
- Create: `src/server/queries/cards.ts`, `tests/integration/cards-seasons.test.ts`

**Interfaces:**
- Consumes: Task 5 types; `lifeEventPrivacyWhere`; `currentCardYear`, `lifeEventWindowStart`, `isMailable`, `isValidCardYear` (Task 4).
- Produces:

```ts
// services/cards.ts
export async function startSeason(ownerId: string, year: number, now: Date, timezone: string): Promise<CardResult<{ seasonId: string; created: number }>>;
export async function saveSeasonMessage(ownerId: string, year: number, cardTypeId: string, body: string): Promise<CardResult<void>>;
export async function updateCard(ownerId: string, scope: PrivacyScope, cardId: string, patch: { cardTypeId?: string | null; personalNote?: string | null; fromLine?: string | null; skipped?: boolean; sent?: boolean }): Promise<CardResult<void>>;
// queries/cards.ts
export interface YearView {
  year: number; seasonExists: boolean; total: number;
  byType: { cardTypeId: string | null; label: string; count: number }[];   // null id → "No card type"
  addressed: number; missingAddress: number; printed: number; sent: number;
  cards: CardRow[];
}
export interface CardRow {
  id: string; recipientId: string; envelopeName: Readable; greetingName: Readable;
  cardTypeId: string | null; cardTypeLabel: string | null; mailable: boolean; hasArchivedMember: boolean;
  personalNote: Readable | null; lastYearNote: Readable | null;
  lifeEvents: { id: string; title: string; date: Date; contactName: string }[];
  labelPrintedAt: Date | null; sentAt: Date | null; skipped: boolean;
}
export async function getYearView(ownerId: string, scope: PrivacyScope, year: number, now: Date, timezone: string): Promise<YearView>;
export async function getSeasonMessages(ownerId: string, year: number): Promise<{ cardTypeId: string; label: string; body: Readable | null; lastYear: Readable | null }[]>;
export async function listRecipients(ownerId: string, scope: PrivacyScope): Promise<RecipientRow[]>;
```

Rules: `startSeason` creates the season if absent and one `Card` per active recipient that has none for that season, copying `cardTypeId` and the term label, including recipients hidden by the lock; it uses `createMany` with `skipDuplicates`. `sent: true` sets `sentAt` and refreshes `cardTypeLabel`. Every count in `YearView` is computed from the same privacy-filtered set as `cards`. Skipped cards are excluded from `total` and `byType`. `lastYearNote` is the same recipient's card in `year - 1`. Life events come from the window start, anchored on or including any member, through `lifeEventPrivacyWhere(scope)`. Rows are sorted in the app by decrypted envelope name; unreadable rows sort last.

- [ ] **Step 1: Write the failing tests:** starting 2026 twice creates each card once (`created` is N then 0); a recipient whose usual type was deleted gets a card with `cardTypeId` null and appears in `byType` under "No card type" (Review Focus 4); `byType` counts 2 Christmas, 1 Holidays for a fixture; with the lock closed a recipient holding a private member is absent from `cards`, `total`, `byType`, `missingAddress`; a life event whose participant is private is withheld while locked even though the card's members are public; `lastYearNote` returns 2025's note; a half-empty address counts in `missingAddress`; `updateCard` on a hidden card while locked returns `not-found`; `updateCard` with another account's `cardTypeId` returns `not-found`; `startSeason` for year 1800 returns `invalid`; `getYearView` at `2027-01-01T03:00:00Z` in `America/New_York` with no year argument resolves to 2026 (Review Focus 5).
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add card seasons and year view`.

### Task 7: Password re-entry window and label data

**Files:**
- Create: `src/server/auth/recent-reauth.ts`, `tests/integration/cards-labels.test.ts`
- Modify: `src/server/queries/cards.ts`, `src/server/services/cards.ts`

**Interfaces:**
- Consumes: `confirmPasswordForOwner` (`src/server/auth/reauth.ts`); the session lookup pattern in `src/server/privacy/lock.ts`; `LabelFont`, `resolveLabelFont`, `labelLines`, `isMailable` (Task 4).
- Produces:

```ts
export const REAUTH_WINDOW_MS = 10 * 60 * 1000;
export async function markReauthenticated(): Promise<void>;          // sets Session.reauthenticatedAt for the current session
export async function hasRecentReauth(now?: Date): Promise<boolean>;
export function isReauthFresh(at: Date | null, now: Date): boolean;  // pure, unit-testable
// queries/cards.ts
export interface LabelSheet { labels: { cardId: string; lines: string[] }[]; skipped: { cardId: string; envelopeName: Readable }[]; widthIn: number; heightIn: number; font: LabelFont }
export async function getLabelSheet(ownerId: string, scope: PrivacyScope, year: number, selection: "unprinted" | { cardIds: string[] }): Promise<LabelSheet>;
// services/cards.ts
export async function markLabelsPrinted(ownerId: string, scope: PrivacyScope, cardIds: string[], now: Date): Promise<CardResult<{ marked: number }>>;
```

`reauthenticatedAt` is cleared wherever `privacyUnlockedAt` is cleared on session rotation (`secureSessionsAfterPasswordChange`, `createSession`). `getLabelSheet` leaves out skipped cards, unmailable recipients (listed in `skipped`) and cards with an unreadable envelope name. Selected ids that are foreign, hidden or nonexistent are silently absent. `font` is `resolveLabelFont(UserPreference.cardLabelFont)`.

- [ ] **Step 1: Write the failing tests:** `isReauthFresh` is true at 9m59s and false at 10m00s and for null; `getLabelSheet` returns lines from `labelLines` for a mailable recipient; a recipient with no `line1` is in `skipped` and not in `labels` (Review Focus 1); another account's card id in the selection yields no label; a hidden recipient yields no label while locked; `markLabelsPrinted` sets `labelPrintedAt` only on the caller's visible cards and reports the count; `getLabelSheet(...).font` is `"script"` by default and `"garamond"` after the preference is set to `"garamond"`.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add label data and password re-entry window`.

### Task 8: Server actions and card settings

**Files:**
- Create: `src/server/actions/cards.ts`, `tests/integration/cards-actions.test.ts`

**Interfaces:**
- Consumes: Tasks 5 to 7; `LABEL_FONTS` (Task 4); `owner()`, `ok`, `fail`, `invalid`, `fieldError` from `actions/helpers.ts`; `privacyScope()`.
- Produces (`"use server"`, each returns `ActionResult`): `createRecipientAction(form)`, `updateRecipientAction(form)`, `removeRecipientAction(form)`, `addHouseholdRecipientAction(form)`, `startSeasonAction(form)`, `saveSeasonMessageAction(form)`, `updateCardAction(form)`, `saveCardSettingsAction(form)`, `confirmLabelAccessAction(form)`, `markLabelsPrintedAction(form)`.

Validation with zod: envelope and greeting names 1 to 191 characters; notes, personal note and message body up to 2,000; from line up to 191; return-address parts up to 191 each, postal code up to 32; label width and height `LABEL_MIN_IN` to `LABEL_MAX_IN`; `cardLabelFont` must be one of `LABEL_FONTS`, otherwise a field error on `cardLabelFont`; year via `isValidCardYear`; at most 12 people per recipient; at most 500 ids per selection. `confirmLabelAccessAction` calls `confirmPasswordForOwner` then `markReauthenticated`. `markLabelsPrintedAction` requires `hasRecentReauth()`. A service `not-found` maps to `fail("That wasn't found.")`; `key-missing` maps to `fail("Card data can't be saved because the encryption key isn't configured.")`. Each action calls `revalidatePath("/cards")`.

- [ ] **Step 1: Write the failing tests:** an over-long name returns a `fieldErrors` entry; a wrong password in `confirmLabelAccessAction` returns the `currentPassword` field error and does not set `reauthenticatedAt`; a correct one sets it; `markLabelsPrintedAction` without recent re-entry fails and marks nothing; `saveCardSettingsAction` stores `cardReturnAddress` with no readable street text; label width 0.5 is rejected; `saveCardSettingsAction` with `cardLabelFont` `"playfair"` stores `"playfair"`; with `"comic"` it returns a `fieldErrors.cardLabelFont` entry and leaves the stored value unchanged.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Commit** `feat: add card server actions`.

### Task 9: Bundle the label fonts

**Files:**
- Create: `public/fonts/cards/dancing-script-latin-600-normal.woff2`, `public/fonts/cards/eb-garamond-latin-400-normal.woff2`, `public/fonts/cards/eb-garamond-latin-600-normal.woff2`, `public/fonts/cards/playfair-display-latin-400-normal.woff2`, `public/fonts/cards/playfair-display-latin-700-normal.woff2`, `public/fonts/cards/OFL-dancing-script.txt`, `public/fonts/cards/OFL-eb-garamond.txt`, `public/fonts/cards/OFL-playfair-display.txt`, `src/app/(app)/cards/label-fonts.css`, `tests/unit/label-fonts.test.ts`

**Interfaces:**
- Consumes: `LABEL_FONTS`, `LabelFont` (Task 4).
- Produces: CSS classes `label-font-script`, `label-font-garamond`, `label-font-playfair`, `label-font-plain`. Inside each, `.label-name` and `.label-address` set the font pair. Font family names declared by `@font-face`: `"Card Dancing Script"`, `"Card EB Garamond"`, `"Card Playfair Display"`. The pages task imports `label-fonts.css` and applies `` `label-font-${font}` ``.

| Class | `.label-name` | `.label-address` |
| --- | --- | --- |
| `label-font-script` | Card Dancing Script, weight 600 | Card EB Garamond, weight 400 |
| `label-font-garamond` | Card EB Garamond, weight 600 | Card EB Garamond, weight 400 |
| `label-font-playfair` | Card Playfair Display, weight 700 | Card Playfair Display, weight 400 |
| `label-font-plain` | system sans-serif, weight 700 | system sans-serif, weight 400 |

Every family stack ends in a generic fallback (`cursive`/`serif`/`sans-serif`) so characters the Latin files lack fall back to a system font (Review Focus 6).

- [ ] **Step 1: Write the failing test** `tests/unit/label-fonts.test.ts` (pure file checks, no database): each of the five `woff2` files exists under `public/fonts/cards/` and is larger than 1 KB; each of the three `OFL-*.txt` files exists and contains `SIL OPEN FONT LICENSE`; `label-fonts.css` contains one `@font-face` per `woff2` file, each with `font-display: block` and a `url(/fonts/cards/...)` naming a file that exists; for every entry in `LABEL_FONTS` the CSS contains `.label-font-<entry>`; the CSS contains no `http://` or `https://` URL.
- [ ] **Step 2: Run** `npx vitest run tests/unit/label-fonts.test.ts`. Expected: FAIL, files missing.
- [ ] **Step 3: Fetch the font files** in a scratch directory outside the repo: `npm install --no-save @fontsource/dancing-script @fontsource/eb-garamond @fontsource/playfair-display` at pinned versions (record the versions in the commit body), copy the five Latin `woff2` files and each package's license text into `public/fonts/cards/`. Do not add these packages to `package.json` or `package-lock.json`.
- [ ] **Step 4: Write `label-fonts.css`** per the table above.
- [ ] **Step 5: Run** the unit test, `npm run lint`, and `git status --short package.json package-lock.json` (expected: no output). Expected: PASS.
- [ ] **Step 6: Commit** `feat: bundle label fonts`.

### Task 10: Pages, navigation and the label print page

**Files:**
- Create: `src/app/(app)/cards/page.tsx` (year view, `?year=`), `cards/recipients/page.tsx`, `cards/messages/page.tsx`, `cards/settings/page.tsx`, `cards/[year]/labels/page.tsx`, `src/components/cards/{year-summary,card-row,recipient-form,message-editor,label-sheet,label-access-form,card-settings-form}.tsx`, `tests/e2e/cards.spec.ts`
- Modify: `src/components/nav/nav-items.ts` (add `{ href: "/cards", label: "Cards", icon: "Mail", match: ["/cards"] }` to `SECONDARY_NAV` after Gifts, and `"/cards"` to the More item's `match`), `src/app/(app)/more/page.tsx` if it lists items by hand, the person profile (`src/components/contacts/contact-header.tsx`) for an "Add to card list" action, `src/middleware.ts` only if needed to set `Cache-Control: no-store` on `/cards/*/labels`

**Interfaces:**
- Consumes: Task 6 and 7 queries, Task 8 actions, Task 9 `label-fonts.css` and its `label-font-*`, `.label-name`, `.label-address` classes; `LABEL_FONTS` (Task 4).

Decisions: match the layout, components and empty states of `src/app/(app)/gifts/page.tsx`. No card page posts `cache-page` to the service worker. An unreadable field renders the text "Can't be read with the current key" and its input is disabled. When `dataKeyAvailable()` is false every card page renders one operator message and no forms. The labels page renders `label-access-form` until `hasRecentReauth()` is true, then `label-sheet`. `label-sheet` takes the sheet's `font`, applies `` `label-font-${font}` ``, and renders one `<section>` per label with `break-after: page`, `width`/`height` from the settings, `overflow: hidden`, the first line in `.label-name` and the rest in `.label-address`, and an inline `<style>` containing `@page { size: {w}in {h}in; margin: 0 }`. Font size steps down from 12pt to 8pt by the longest line's length, then long lines wrap; the `script` name line starts one step smaller than the others because it runs wide; the builder picks the thresholds. `label-fonts.css` is imported only by the labels page and the settings page. No inline script; the print button is a client component that awaits `document.fonts.ready` and then calls `window.print()`, so a label is never printed in a fallback font. The page shows the `skipped` list and a "Mark these as printed" button above the sheet, both hidden in print. The settings form has a label font picker: one radio per `LABEL_FONTS` entry, each showing a sample label rendered in that font pair.

- [ ] **Step 1: Write the failing end-to-end test** `tests/e2e/cards.spec.ts`: add two people with addresses, add both to the card list, start the year, see "2 on list" and the per-type counts, save a standard message and a personal note, reload and see both, open the labels page and see the password prompt and no address text, enter the password, see two labels, mark printed, see "Labels printed 2". Assert the labels response has `cache-control` containing `no-store`. For each font in `LABEL_FONTS`: choose it in settings, open the labels page, assert `document.fonts.check` is true for the name line's family (skip the check for `plain`), and assert a label with a 60-character name and a four-line address has `scrollHeight <= clientHeight` (Review Focus 2). Assert a label whose name is `"Ελένη Παπαδοπούλου and Nguyễn Thị Hương"` has `scrollHeight <= clientHeight` and its rendered text equals the name (Review Focus 6). Add `/cards` to the pages checked in `tests/e2e/offline.spec.ts` as never cached and to `a11y.spec.ts`.
- [ ] **Step 2: Run** `.claude/skills/e2e/run-e2e.sh tests/e2e/cards.spec.ts`. Expected: FAIL, route not found.
- [ ] **Step 3: Build the pages and components.**
- [ ] **Step 4: Run** the e2e file, then `tests/e2e/csp.spec.ts`, `offline.spec.ts`, `a11y.spec.ts`, `layout.spec.ts`. Expected: PASS, with no CSP violations on the labels page.
- [ ] **Step 5: Commit** `feat: add holiday card pages and label printing`.

### Task 11: Merge, delete and export

**Files:**
- Modify: `src/server/services/contact-merge.ts`, the contact delete path in `src/server/actions/contacts.ts`, `src/server/queries/export.ts`
- Test: `tests/integration/contact-merge.test.ts`, `tests/integration/export.test.ts`, `tests/integration/cards-recipients.test.ts`

**Interfaces:**
- Consumes: `decryptField` (Task 1).
- Produces: `gatherAccount` output gains `cards: { recipients, seasons, messages, cards, settings }` with text decrypted; an unreadable value exports as `null` with a sibling `unreadable: true`.

- [ ] **Step 1: Write the failing tests:** merging B into A moves B's memberships to A; when both were on the same recipient one membership remains; a recipient whose `addressId` pointed at B's address still points at it after the merge; deleting the only member of a recipient deletes the recipient and its cards in the same transaction; deleting one of two members leaves the recipient with one; the export includes a recipient's envelope name in readable form and still refuses while locked.
- [ ] **Step 2: Run.** Expected: FAIL.
- [ ] **Step 3: Implement.** In the delete path, collect recipient ids for the contact before deleting, then delete those left with zero members.
- [ ] **Step 4: Run** the three suites. Expected: PASS.
- [ ] **Step 5: Commit** `feat: carry card data through merge, delete and export`.

### Task 12: Documentation and release notes

**Files:**
- Modify: `docs/data-model.md`, `docs/privacy.md` (correct "every row is stored in plain text" to name the encrypted card fields and what the key does and does not protect; add the recipient fragment and label page rules; state that label fonts are served locally and nothing is fetched from a font service), `docs/server-actions.md`, `docs/configuration.md` (`DATA_ENCRYPTION_KEY`), `docs/backup.md` and `docs/upgrade.md` (back up the key apart from dumps; losing it loses card text; existing installs gain a generated key on first boot), `README.md` (feature list if it has one; credit the three bundled font families and their SIL Open Font License 1.1)
- Create: `CHANGELOG.d/holiday-cards.md` with heading `### Holiday cards — 2026-12-04` and `*Schema: 20261204120000_add_holiday_cards*`

- [ ] **Step 1: Write the docs and fragment.** State plainly that mailing addresses remain plain text until the address encryption project ships.
- [ ] **Step 2: Run** `npm run verify` and `npx playwright test`. Expected: both PASS.
- [ ] **Step 3: Run the container check:** build the image, boot on a clean volume, confirm `/config/secrets.json` contains `dataEncryptionKey`; boot again with `DATA_ENCRYPTION_KEY` set and confirm that value is the one in the app's environment; boot an existing volume that has only `authSecret` and confirm the key is added and `authSecret` is unchanged.
- [ ] **Step 4: Commit** `docs: document holiday cards and the data encryption key`.

---

## Spec coverage

| Spec item | Task |
| --- | --- |
| Standing recipient list, shared cards, households shortcut | 2, 5, 10 |
| Usual card type, per-year override, editable type list | 2, 6, 10 |
| Counts by type, addressed, printed, sent, missing address | 6, 10 |
| Standard message per type per year, personal note, last year's text | 6, 10 |
| Life-event prompts with the stricter privacy rule | 6 |
| Two name lines with suggestions | 4, 5 |
| From line, return address, label size | 2, 8, 10 |
| Label font setting and bundled fonts (addendum) | 2, 4, 7, 8, 9, 10, 12 |
| 2×3 labels, one per page, confirm printed | 7, 10 |
| Encryption at rest, key provisioning, bound to account and field | 1, 5, 6, 8 |
| Privacy lock on rows, counts, labels, stale forms | 3, 5, 6, 7 |
| Ownership checks | 5, 6, 7 |
| Password re-entry, ten-minute window, no caching | 7, 8, 10 |
| Past seasons can be created | 6, 8 |
| Merge, delete, archive flag, export | 6, 11 |
| Docs, changelog, rollout | 12 |

Deviation from the spec noted for approval: the return address is stored as one encrypted column, not six, so the database does not reveal which parts are filled in.
