# Holiday cards for personalcrm: design

Date: 2026-12-03, revised 2026-12-04 (security review, then encryption at rest)
Status: approved 2026-12-04
Repo: thegspiro/personalcrm (Next.js 15, Prisma, MariaDB, single container)

Lines marked **(call)** are choices Claude made that the owner has not explicitly agreed to. Everything else is what the owner said or approved.

## Why

The owner sends about forty holiday cards a year, picks the card and greeting to match what each recipient celebrates (Merry Christmas, Happy Holidays, Happy Hanukkah), wants every mailing address in one place, prints labels on a Rollo, and wants to see what was written to each person last year. Accounts on one installation keep separate lists.

The feature is designed for an internet-facing install. The stated worry is an attacker getting in through the site and taking the data out in bulk. The owner also wants the information encrypted where it is stored.

## Goals

- Keep a standing list of card recipients inside the CRM, built from existing people.
- One card can go to one person or to several (a couple, a family).
- Record a usual card type per recipient, and let one year override it.
- Show a per-year view with a count of cards by type, so the owner knows how many of each to buy or print.
- Store one standard message per card type per year, plus an optional personal note per card.
- Show last year's standard message and personal note next to each card while writing this year's.
- Surface each recipient's life events from the past year as prompts for a personal note.
- Print 2×3 inch address labels on a Rollo, one label per page.
- A per-account "from" line (for example, a couple's names), overridable per card.
- The label page, which shows every mailing address at once, is protected by password re-entry.
- The card feature's own text is encrypted in the database under a key held in the environment, and decrypted only for the signed-in account it belongs to.

## Non-goals

- Auto-pen or Cricut output. Names and messages are stored so a later export needs no rework.
- Sharing a card list between accounts. Each account's list is its own.
- Tracking cards received.
- Reminders or notifications about cards.
- Printing return-address labels. The return address is stored only.
- A generated PDF, or any new dependency.
- Encrypting the existing address table. The owner wants it; it is the next project (see "Follow-up projects"). **Until it ships, the mailing addresses that labels print from remain plain text in the database.**
- A key derived from each person's password. The owner chose a key in the environment with sign-in as the unlock.
- Changing the key after data exists (rotation). **(call)**
- Passkeys. See "Follow-up projects".

## Anti-goals

- A private contact must never be inferable from the card list, the counts, a label sheet, or an error message while the privacy lock is closed.
- No existing table loses or changes data. The migration is additive.
- Nothing in the code branches on a specific card type. The three starting types are seeds the user can rename or extend.
- No request may attach or reveal another account's data.
- An encrypted column never holds plain text. If the key is missing or wrong, the feature stops; it does not fall back to saving unencrypted.

## Constraints from the existing project

- Every row is owner-scoped. New tables carry `ownerId` and use the same-owner composite keys (`[ownerId, id]`) that `HouseholdMember` and `LifeEventParticipant` use.
- Privacy enforcement lives in the query layer (`docs/privacy.md`, `src/server/privacy/where.ts`), including counts.
- "Type" fields are `TaxonomyTerm` rows keyed by `TaxonomyKind`. New kinds are appended to the enum and seeded in `src/server/taxonomy/defaults.ts`; existing accounts get them through the seed backfill (`npm run db:seed`, `provision.ts`).
- Migrations are hand-reviewed SQL with a `down.sql` when they touch anything shared.
- A person can hold several `Address` rows and none is marked as the mailing address.
- The home base in `UserPreference` is a single free-text line with no postal code, so it cannot serve as a return address as it stands.
- Password re-entry already exists (`src/server/auth/reauth.ts`), throttled like sign-in, and is used for password, email and two-factor changes. Export does not use it today.
- Encryption already exists for credentials (`src/server/crypto/secrets.ts`): AES-256-GCM, a separate key per purpose derived by HKDF, values stored with a `v1.` prefix. Those keys derive from `AUTH_SECRET`.
- The container takes `AUTH_SECRET` from the environment when set, and otherwise generates one into `/config/secrets.json` (`root/etc/s6-overlay/scripts/common.sh`). The compose file reads it from `.env`. Database dumps do not include `secrets.json` or `.env`.
- Each change needs a `CHANGELOG.d/` fragment, doc updates per `CONTRIBUTING.md`, and a passing `npm run verify`.
- The Content-Security-Policy already allows inline styles, so print styling needs no policy change. No script exception is to be added.

## Approaches considered

**Where the data lives**

1. Dedicated card tables. **Chosen by the owner.** Supports shared envelopes, two name lines, a standard message per type, and simple counts. Costs one additive migration.
2. Reuse tags, a custom field and gift entries. No migration, but cannot represent a shared envelope, two name lines, or a per-type message. Rejected.

**How labels print**

1. A browser print page sized to the label. **Chosen by the owner.** No new dependency. The paper size is set in the print dialog the first time.
2. A server-generated PDF. Exact sizing and a file to keep, but adds a PDF library. Rejected.

**How the data is protected at rest**

1. A key in the environment, used by the app for signed-in accounts. **Chosen by the owner.** Protects a copied database or backup. Does not protect against someone who controls the server or holds a signed-in session.
2. A key derived from each person's password or privacy PIN. Protects even against someone holding the whole server while the account is locked, but a forgotten password loses the data and background features cannot read anything while signed out. Not chosen.
3. Encrypting only the storage underneath (Unraid, backup destination). No code, covers every table, same protection as option 1 against a stolen disk. Claude's earlier recommendation; can be done in addition.
4. A hash. One-way, so the data could never be read back. Ruled out.

## Design

### Data

Additive migration with a `down.sql`. Fields marked 🔒 are stored encrypted.

- `TaxonomyKind` gains `CARD_TYPE`, appended last. Seeds: Merry Christmas, Happy Holidays, Happy Hanukkah. The term's label is the greeting.
- `CardRecipient`: one entry on the standing list. Fields: `envelopeName` 🔒, `greetingName` 🔒, `notes` 🔒, usual `cardTypeId`, `addressId` pointing at one member's existing `Address` row, `isActive`.
- `CardRecipientMember`: the people on that card, ordered. One or more per recipient.
- `CardSeason`: one per owner per year, unique on `(ownerId, year)`.
- `CardSeasonMessage`: the standard message for one card type in one season. `body` 🔒.
- `Card`: one recipient in one season, unique on `(seasonId, recipientId)`. Fields: `cardTypeId`, a saved copy of the card type's label, `personalNote` 🔒, optional `fromLine` 🔒 override, `labelPrintedAt`, `sentAt`, `skipped`.
- `UserPreference` gains `cardFromLine` 🔒, structured return-address columns 🔒 (line 1, line 2, city, state, postal code, country), and label width and height.

Not encrypted: ids, the year, card type, dates, and status flags. The counts view and filters need the database to read these.

**Names are not saved per year.** Approved by the owner after the security review. A past year shows the recipient's current envelope and greeting names. A saved copy could keep a private or removed person's name visible in old years with nothing left to hide it. Only the card type label is saved on the card, so renaming or deleting a card type does not rewrite history.

**A person may be on more than one card.** Approved after the security review. There is no "one card per person" rule in the database. A duplicate is pointed out only when the lock is open and both cards are visible. A uniqueness rule would let "already on your list" reveal a hidden card.

**(call)** The mailing address is a pointer to an existing `Address`, not a copy. Editing the address on the person's profile updates the label. If that address is deleted the pointer clears and the recipient shows as missing an address.

**(call)** Deleting a person removes them from any card they are on. If they were the only person on it, the recipient and its card history are removed with them, matching how the rest of the app treats a deleted person. Archiving a person keeps the recipient and flags it on the list.

### Encryption at rest

**What the owner asked for:** an encryption key in the `.env` file, with the information decrypted when someone has entered their account password to sign in.

**The key**

- A new setting, `DATA_ENCRYPTION_KEY`, read from the environment. It is separate from `AUTH_SECRET`.
- **(call)** It follows the same rule as `AUTH_SECRET`: a value in the environment wins; a container install without one generates a key into `/config/secrets.json`. This keeps an upgrade from breaking other people's installs of the open-source app. An operator who wants their own sets it in `.env`.
- **(call)** A value that is too short is refused at startup with a clear message.

**How it is used**

- Same method the app already uses for credentials: AES-256-GCM through `secrets.ts`, with a new purpose string so card data has its own derived key. No new dependency.
- Being signed in is the unlock. Card text is decrypted in the service layer, only while serving a request from a signed-in session, and only for rows that session's account owns. Nothing decrypts card data outside a signed-in request.
- **(call)** Each value is bound to its account and field when encrypted, so a value copied from another account's row or another column fails to decrypt instead of displaying.
- A value that cannot be decrypted is shown as unreadable. It is never treated as empty and never overwritten without the user choosing to.
- If no key is available, the card area shows an operator message and saves nothing. The rest of the app is unaffected.

**Consequences**

- The database cannot sort or search encrypted fields. The card list is sorted in the app after decrypting. At around forty cards this is not a concern.
- The data export contains card text in readable form, since an export is the account's own copy. The export file itself is not encrypted.
- **Losing the key loses the encrypted card text for good.** The key must be backed up, and kept apart from the database backups, or a stolen backup carries both.

**What this protects, and what it does not**

- Protects: card messages, notes, names, the from line and the return address inside a copied database file or dump that does not come with the key.
- Does not protect: against someone who controls the server, where the key also lives, or against someone using a signed-in session. Those are addressed by the sign-in and re-entry measures, not by this.
- Does not yet cover: recipients' mailing addresses, which live in the existing address table.

### Names

When people are added to a card, the app suggests both lines and the user can edit them. Both are kept until changed.

| Who | Envelope name | Greeting name |
| --- | --- | --- |
| One person | Sam Whitfield | Sam |
| Two people, same last name | Sam and Alex Whitfield | Sam and Alex |
| Two people, different last names | Sam Whitfield and Alex Chen | Sam and Alex |

The owner confirmed the third row. A person addressed by first name only is handled by editing the envelope name once. **(call)** Three or more people get a comma-separated suggestion; the builder picks the exact wording.

People can be grouped onto one card directly. A shortcut pulls in the members of an existing household, but a household is not required.

### Screens

A new `/cards` area under the signed-in app, linked from the More menu. **(call)**

**Year view** (`/cards`, defaulting to the current year):

```
Holiday Cards 2026        40 on list

Merry Christmas     22
Happy Holidays      13
Happy Hanukkah       5

Addressed 31/40 · Labels printed 0 · Sent 0
9 missing a mailing address
```

Below the summary, one row per card: envelope name, card type (changeable for this year only), address status, personal note, last year's personal note, life events from the past year, and printed and sent toggles. Filters by card type and by status.

**Standard messages:** one text box per card type for the year, with last year's message for that type shown beside it.

**Recipients:** add from people (single, or bulk-select **(call)**), group people onto one card, choose which address to mail to, set the usual card type, remove from the list. People also get an "add to card list" action on their profile.

**Settings:** from line, return address, label size.

**Starting a year:** creates a card for every active recipient using their usual card type. Running it twice must not duplicate cards. **(call)** A season can be created for a past year, so 2025 messages can be typed in by hand and "last year" works for the 2026 run.

**(call)** Life events shown are those dated within the twelve months before today where any person on the card is the event's anchor or a participant. They are read-only prompts.

### Labels

A print page at `/cards/[year]/labels` rendering one label per page with CSS page size set from the label setting. Default 3 inches wide by 2 inches tall **(call on orientation)**. Each label carries the envelope name, street lines, and city, state and postal code. **(call)** Country is printed only when it differs from the return-address country.

The page prints either every card not yet printed or a selection. Recipients without an address are left out and listed above the print button. **(call)** Labels are marked printed by a confirm button after printing, not automatically, because the app cannot know whether the print succeeded.

### Security and privacy

Approved by the owner after the security review unless marked.

**The privacy lock**

- A recipient with any private member is treated as private. While the lock is closed it is absent from the list, every count, the standard-message counts and the label page. This is enforced with a where-fragment in the query layer, alongside the existing ones, not in components.
- Life-event prompts are read through the existing `lifeEventPrivacyWhere`. An event is withheld if its anchor or any participant is private, even when everyone on the card is public.
- Write paths check the lock as well as the lists. A form opened while unlocked keeps the ids it was given, so every card action refuses a recipient, card or person the current scope does not admit. The refusal reads as "not found", the same answer a nonexistent id gets.
- No message while locked may confirm that a hidden card exists.

**Ownership checks on the server**

- `addressId` must belong to a person who is a member of that recipient, under the same owner. The foreign key clears on delete and so cannot carry the owner in the key; the check lives in the service, as it does for `LifeEvent.place`.
- `cardTypeId` must be the caller's own term of kind `CARD_TYPE`.
- Every id in a label selection or a bulk action is checked against the owner. Another account's id answers "not found".

**The label page**

- Requires sign-in and a password re-entry through the existing `reauth.ts` path, with its throttle.
- **(call)** A successful re-entry is remembered on the server-side session for ten minutes, so printing in batches does not ask each time. This adds one nullable timestamp column to `Session`. It is never held in a cookie.
- Sent with headers that forbid caching, and excluded from the offline worker. Card pages are not cached for offline use at all.
- Marking labels printed is a server action, not a link.

**General**

- Addresses, names, notes, messages and the key are never written to logs.
- All text is validated for length before encryption and rendered escaped. Year and label dimensions are range-checked.
- Nothing in this feature calls the address lookup or any outside service.

### Other parts of the app this touches

- **Merging duplicates:** memberships move to the surviving person and are de-duplicated when both were on the same card.
- **Export:** card tables are added to the data export in readable form. Export stays refused while the lock is closed. **(call)** Import of card data is left out of this change.
- **Container scripts:** `common.sh` and the preflight resolve and publish `DATA_ENCRYPTION_KEY` the way they do `AUTH_SECRET`. `docker-compose.yml` and `.env.example` gain the variable.
- **Docs:** `docs/data-model.md`, `docs/privacy.md`, `docs/server-actions.md`, `docs/configuration.md`, `docs/backup.md`, `docs/upgrade.md`, plus a changelog fragment. `docs/privacy.md` currently says every row is plain text and must be corrected to say exactly which fields are not.

### Testing

- Unit: name suggestions, counts by type, label address formatting, the life-event window; encrypt and decrypt round trip; a value moved to another account or field fails to decrypt; the new purpose string stays pinned, as the existing ones are.
- Integration: owner scoping between two accounts, including a crafted `addressId`, `cardTypeId` and label selection from the other account; the privacy lock on rows, counts and life-event prompts; a write from a stale form after the lock closes; no hidden-card disclosure when adding a person; label page refused without re-entry and after the window lapses; the stored column holds no readable text; a missing or wrong key stops the feature without writing plain text or blanking data; merge behavior; starting a year twice; address deletion clearing the pointer; the migration and its rollback.
- End-to-end: add recipients, start a year, write messages, re-enter the password, open the label page, mark sent.
- Container: a clean-volume boot generates a key; a boot with the key supplied in the environment uses that one.

## Left to the builder

- Exact column types, index choices and constraint names, following the neighboring models. Encrypted columns are text columns sized for ciphertext.
- How `secrets.ts` is extended to take a second key source without changing the existing purposes.
- Layout and components, matching the existing people and gifts pages.
- Font size and fitting rules for long names on a 2×3 label.

## Rollout

- Additive migration, applied by the container on start as usual. Existing accounts get the three card types through the existing seed backfill.
- **One configuration change:** `DATA_ENCRYPTION_KEY`. On an install that sets its own key, add it to `.env` before upgrading and store a copy somewhere other than the database backups. Installs that do not set it get a generated key in `/config/secrets.json`.
- No port changes.
- Rollback is the `down.sql` plus the previous image; card data entered in between would be lost on rollback.

Operator note for an internet-facing install: set `DISABLE_SIGNUP=true` once its accounts exist. It ships as `false`.

## Follow-up projects

Each gets its own design and approval. **(call on the order)**

**1. Encrypt the existing address table.** The owner asked for this. It converts data that already exists and touches address search, the address lookup, postal-code handling, import, export, vCard and duplicate detection, so it needs a tested conversion and rollback of its own. It reuses the key and method introduced here.

**2. Passkey sign-in.** Agreed with the owner, because it changes authentication.

- A passkey becomes the preferred second step at sign-in. Authenticator codes and recovery codes stay as backups.
- Uses the SimpleWebAuthn library, which the owner approved for that project.
- A passkey is tied to the site's web address, so it works at the public HTTPS address and not by local IP.
- That design should also decide whether export and the label page move from password re-entry to a passkey check, and whether export gains a re-entry check at all, which it lacks today.
