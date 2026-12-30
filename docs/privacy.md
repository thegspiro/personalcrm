# Privacy, the lock, and where data goes

Three separate mechanisms, often confused with each other:

1. **The privacy lock** — a secondary PIN gating the dating module and anything
   marked private.
2. **Offline caching** — what the service worker is allowed to write to disk.
3. **Optional assisted reading** — the only feature that can send anything off
   the machine, off by default.

## What the lock is, precisely

An **access gate** against someone holding your already-unlocked device — a
partner, a colleague, a borrowed laptop.

**It is not encryption, and most of the database is plain text.** Anyone who can
read `/config` or a database backup can read your people, interactions, notes,
addresses and everything else the lock hides, whether or not a PIN is set. The
setup screen says so rather than implying protection it does not have.

Three groups of things are encrypted, under two different secrets, and none of it is
what the lock protects:

- **Holiday card text** is encrypted under `DATA_ENCRYPTION_KEY`: recipient
  envelope and greeting names and notes, the standard message for each card
  type, a card's personal note and from line, and the account's card from line
  and return address. [Holiday cards](#holiday-cards-encrypted-text-and-the-lock)
  says what that does and does not protect. **Mailing addresses are not among
  them**: they are the `Address` rows on each person's profile, still plain
  text. Encrypting them is planned and is not implemented.
- A stored **AI key** and **notification channel credentials**, under keys
  derived from `AUTH_SECRET` ([Where the key lives](#where-the-key-lives)).
- A **two-factor secret**, and the **calendar subscription token**, under an
  `AUTH_SECRET`-derived key as well.

Everything else, including a private contact's name and notes, is readable by
anyone who can read the database.

Two design decisions carry the whole thing:

### Unlock state lives on the server

`Session.privacyUnlockedAt` is a column on the session row — never a cookie,
never client state. A client cannot claim to be unlocked, and the unlock dies
with the session rather than lingering after sign-out.

Tag merges, deletions and assignments ask their privacy question *inside* the
transaction, after `SELECT ... FOR UPDATE` on the tag rows. Asked before
it, the answer described a moment that had already passed: an unlocked session
elsewhere could add the private assignment in the gap, and the locked session
would then move or destroy it. Assigning has the same shape from the other
direction: a tag on nobody is visible while locked, and an unlocked session
making it private-only in the gap turned the assignment into a disclosure.
Contact saves hold their submitted tags the same way. A lock is what makes a
privacy answer still true when it is acted on.

A password change is also a privacy boundary: it revokes every other session,
re-keys the current one, and clears `privacyUnlockedAt` on it. The current
session is preserved so a successful credential change does not strand the
person who made it — but preserved is not left alone: the row's `tokenHash` is
replaced with a freshly generated token and the response sets the new cookie.
Revoking the *other* rows would otherwise miss the case the change is usually
made for, since a stolen cookie holds this session's token rather than a
different one. Session settings expose device metadata and database IDs only; raw
cookie tokens and their stored hashes never enter the page payload.

An unlock lasts **15 minutes of inactivity** (`IDLE_TIMEOUT_MS`). “Activity” is
successful use of protected content: opening dating views, reading
private-capable records, or completing a guarded write. Ordinary public page
requests do not keep the lock open.

The authenticated browser shell listens for pointer, keyboard, touch, scroll,
and focus activity while protected content is rendered. It sends at most one
heartbeat per minute, and the server accepts that heartbeat only if the session
is still unlocked; a late heartbeat cannot revive an expired unlock. At the
deadline the shell immediately replaces its rendered children, purges protected
offline state, and navigates to the unlock screen. This browser behavior limits
what remains on screen, but is not authorization: every later read and write is
still gated on the server.

### Enforcement is in the query layer, not in components

[`src/server/privacy/where.ts`](../src/server/privacy/where.ts) exports
where-fragments applied to the queries themselves:

| Fragment                         | Applied to                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------- |
| `contactPrivacyWhere`            | Contact queries                                                                                 |
| `factPrivacyWhere`               | Fact queries                                                                                    |
| `debtPrivacyWhere`               | Debt queries                                                                                    |
| `interactionPrivacyWhere`        | Interactions — withheld if the row is private, **or any participant is, or anyone mentioned is** |
| `lifeEventPrivacyWhere`          | Life events — withheld if the anchor contact is private, **or any participant is**              |
| `viaContactPrivacyWhere`         | Anything reached through a contact                                                              |
| `viaOptionalContactPrivacyWhere` | Anything whose contact is optional — a task or idea can stand on its own                        |
| `householdPrivacyWhere`          | Household lists — a household with a private member can name them in its own title or notes     |
| `cardRecipientPrivacyWhere`      | Holiday card recipients, and cards through `recipient` — a card with a private person on it names them in its envelope line |

`viaOptionalContactPrivacyWhere` cannot be `viaContactPrivacyWhere` dropped into
an `OR` beside `{ contactId: null }`: that fragment is `{}` when unlocked, and an
empty member of an `OR` matches nothing rather than everything. That inversion
emptied the list for exactly the accounts entitled to see all of it — including
every account that never switched the lock on, which is unlocked by definition.

> A component that renders nothing is not a lock. With server components the
> rows would already have been fetched and serialised into the payload sent to
> the browser. Filtering at the query means locked content never leaves the
> database.

**Counts are filtered too.** A total that shifts when you unlock is itself a
disclosure. Tag queries apply the same contact scope: while locked, tags used only by private contacts are omitted and usage totals count visible contacts only.

One predicate, `tagVisibleWhere`, expresses that, and the write paths ask it as
well as the list. A tag on nobody stays listed while locked — it discloses
nobody, and hiding it would leave a tag just created unusable until an unlock —
but a tag that exists only on private people is neither listed nor assignable.
The write check is not redundant with the list: a contact form rendered while
unlocked keeps the ids it was given, and closing the lock in another tab does
not empty that form. Adding a contact, editing one, and the per-contact toggle
all refuse an id the current scope does not admit, and renaming asks the same
predicate. Merging or deleting a tag is refused while locked whenever the tag
is on someone private, since one moves the hidden assignment and the other
destroys it — and that check is scoped by owner on both sides, so a tag
belonging to another account answers "not found" whatever is assigned to it
rather than distinguishing itself by the refusal it earns.

Creating or renaming a tag is refused outright while locked, for the reason a
place cannot be renamed: both answer "is this name already taken", and a name
that is taken but matches nothing you can see belongs to a tag used only by
private people. Assigning an existing tag changes no name and stays available.

The Places directory derives its visits, people, rankings and last-visited
dates only from interactions admitted by `interactionPrivacyWhere`. A place
known solely through hidden interactions is not listed while locked. Plans at
a place inherit the privacy of their optional contact.

One predicate, `locationVisibleWhere`, expresses that and is shared by the
directory, the place page, quick add's venue matching and every edit action — so
a hidden place is neither offered back to you nor editable while locked, and
"that place wasn't found" is the only answer either way, since a distinguishable
error would itself confirm one exists. Typing its name still resolves to the
existing row rather than creating a duplicate.

Renaming a place is refused outright while locked — every rename, not only the
ones that collide. Enforcing uniqueness necessarily answers "is this name
already taken", and a name that is taken but matches nothing you can see is a
place the lock is hiding, so the refusal itself was the signal. Changing a
place's alternate names is refused for the same reason and in the same words:
the alias claims are checked against the whole account, hidden places included,
so guessing one asked exactly the question the rename guard exists to refuse.
Only a *change* is held back; every other field stays editable while locked,
and a save that resubmits the aliases it was rendered with goes through.

The module is deliberately pure and free of request context so it can be tested
directly against a database; [`filter.ts`](../src/server/privacy/filter.ts)
supplies the live scope.

### What "private" applies to

`isPrivate` exists on `Contact`, `Fact`, `Interaction`, `Debt` and
`Associate`. Marking a contact private hides everything beneath them — and
everything you heard from them.

An `Associate` — someone in your contacts' lives who is not tracked themselves
— is withheld for three things, all in `associatePrivacyWhere`: its own marker;
the person it was promoted into, if that person is private; and having **no
link to a visible contact**. One known only through private friends is those
friends' business, exactly as it was when an entry could only hang off one
person. One known through a public *and* a private friend stays visible, and
the private link is filtered off it by `viaContactPrivacyWhere` on the links —
so neither the associate's page nor the public friend's "Also known to" line
names the private friend. The fragment asks for *some* visible link, not that
*every* link is visible: `every` would make the associate vanish from the
public friend's page the moment a private friend also knew them, and that
absence would itself be the disclosure.

A promotion link names a real person, so where the person it created is
private the **whole entry** is withheld, not merely the link: the row still
carries the name it was written under, and leaving it would say "there is
someone called Bob, and he is tracked" — the same disclosure the relationship
filter in `getContact` refuses by dropping the row rather than the join. The
name is filtered out of people-search for the same reason a private fact's text
is: finding someone by a name only a hidden note carries would answer "is
something hidden here, and about whom" from a page the lock does not gate.

An `AssociateNote` has no marker of its own; it follows its associate's. But it
names who you heard it from, and "Alice told you" names Alice — so
`associateNotePrivacyWhere` withholds a note **heard from a private contact**,
content and all, while the lock is closed. Every read of notes applies it,
including the note count on the roll-up, because a count that grows on unlock
is the disclosure. With the lock closed, an associate can be neither deleted
nor have its last link removed while the lock hides any of its links or notes:
the person deleting could not see what they were destroying. Promoting one
copies every note onto the new person as a fact — including hidden ones — and a
note heard from a private contact becomes a **private** fact, so the copy is
hidden exactly where the original was.

"Ask … about", on a friend's profile and under a planned meetup on the plans
lists, draws only on updates whose source *is* that friend, so it never
offers what another friend confided. It takes the same associate and note
fragments as every other read, its "See all" count included, and ANDs the
associate fragment with its own "still in this friend's life" condition rather
than spreading them side by side: both are `links` clauses, and in one object
the second silently replaces the first.

A note written while logging a conversation also carries that conversation,
and `associateNotePrivacyWhere` takes `interactionPrivacyWhere` whole for it:
a note heard in a conversation marked private, or one a private contact was at
or was mentioned in, is withheld wherever the conversation is — even when an
ordinary friend said it, because a group dinner with a private friend at it
should not be read back through what someone else said there. Deleting such a
conversation deletes those notes first; their link is `SET NULL`, and they
would otherwise outlive the only thing hiding them. The form's sources must be
participants who are visible: noting what a hidden contact said while the lock
is closed is refused, as every hidden write is.

Creating an entry already marked private is refused while the lock is closed,
as changing the marker is: it would land somewhere the writer cannot reach to
undo it.

`DietaryNeed` deliberately has no `isPrivate` — an allergen or emergency
instruction behind a PIN is decorative safety information. This includes food,
medication and environmental allergies. Genuinely sensitive diagnosis context
belongs in a private `Fact`; all allergy data is still hidden when its contact
is private.

### The last-contact line and private interactions

`Contact.lastInteractionAt` is worked out over every interaction a person took
part in, private ones included, and it is stored on the contact — so a visible
person's "Last spoke 12 days ago" counts a private interaction whether the lock
is open or not. That predates end dates and is unchanged.

What an end date added is a *day*: "Together until Dec 10" names when a trip
ends, and the trip may be a private one. While the lock is closed the person's
page therefore reads "Spoke today" for anything under way, which is what any
interaction logged today reads as, and the end day is dropped on the server
(`lastContactLabel`'s `hideEnd`) rather than hidden in the component, so it is
not in the response either. The dating pipeline and compare view also word an
ongoing trip, and need no such handling: neither renders while locked.

### Dating is gated differently from private rows

Romantic contacts stay visible in People while locked; only their dating
sections are withheld. A person vanishing from your contact list is its own
tell. Hiding someone entirely is what marking them private is for.

`UserPreference.hideDating` is the stronger option: the module disappears from
navigation and the dashboard altogether.

### Rules the write paths enforce

- **Every dating write re-checks the lock.** Server actions are public POST
  endpoints; they do not trust that the page was gated.
- **The dating page's upcoming, unlogged and patterns reads take the same
  fragments.** `queries/dating-outlook.ts` filters by contact and by
  interaction as well as sitting behind the page gate, and `/dating/patterns`
  redirects to the lock before it reads anything. `/ideas` can be saved offline,
  so it is never told which plans belong to someone being dated.
- **Date retrospectives stay in the locked dating layer.** Repeat-date queries
  are owner-scoped and run only after unlock; private `nextTimeNotes` are never
  copied into the non-private `Plan.notes` field.
- **Marking something private is refused while locked** — otherwise a row
  vanishes with no way back to it.
- **Disabling the lock requires authorization on the server.** The current
  session must already be unlocked or the current PIN must verify. General
  preference form data cannot switch the lock off.
- **Failed PIN attempts back off**, counted on the `User` row rather than the
  session, so clearing cookies does not reset a lockout. Five failures before
  backoff starts; it tops out at 15 minutes. Unlock, PIN replacement, and PIN
  removal use the same counter, and each verification locks the account row so
  simultaneous requests cannot lose attempts or cross the threshold unchecked.
- **The PIN is a different secret from the password.** Handing someone your
  login should not hand them this.

## Offline caching

Pages you have visited stay readable with no connection. Queued writes are
deliberately **not** implemented: everything non-GET goes straight to the
network and fails honestly rather than pretending something was saved.

Two rules shape the service worker:

### Nothing is cached unless a page asks

The default is not to store. A page opts in only when the server has decided it
is safe, which is true in exactly two situations
([`offline.ts`](../src/server/privacy/offline.ts)):

1. **The lock is on and closed.** Every query has already excluded private rows
   by construction, so what lands on disk is precisely what someone holding your
   unlocked phone could see anyway.
2. **There is nothing private in the account at all** — the common case for
   someone who has never used the marker.

One contact marked private, with the lock off, and the whole account stops being
cacheable. Guessing from URL patterns instead would mean one missed pattern
quietly writes someone's private notes to disk.

> `countPrivateRows` in [`counts.ts`](../src/server/privacy/counts.ts) must gain
> a line for **every** model that gains an `isPrivate` column. The cost of
> forgetting is silent: offline caching stays on and the private row is written
> to disk.

### What a cached contact page holds

Worth knowing rather than discovering: a contact page cached for offline
reading carries everything that page shows, which now includes phone numbers,
email addresses, handles and postal addresses alongside the facts, allergies
and dietary notes that were already there. That is the same rule as before —
what lands on disk is what the page rendered — but the contents got more
sensitive when the reach-them sections landed, and "cache this page" is a
decision worth making with that in mind.

`ContactMethod` and `Address` carry no `isPrivate` of their own, by design: a
phone number is not separately hideable from the person it belongs to. They
inherit the contact's state, so a private contact's number is withheld exactly
when the contact is, and never reaches the cache while the lock is closed.

### Counts, not only rows

Settings is reachable while the lock is closed, and it is full of totals: how
many records use a type, how many values a custom field holds. Those are
filtered by the same scope as the rows they count. An unfiltered total answers
"how many private people are filed under this" from a page the lock does not
gate, which is the whole reason the invariant covers counts.

Dating taxonomies and dating custom fields report nothing at all while locked,
rather than a number filtered row by row — the module is hidden whole, so a
count of it would be the only part still visible.

A total is filtered by the *same* predicate as the rows, not merely a similar
one. A life event has an anchor contact and any number of participants, and the
timeline withholds it when either is private; filtering the settings tally on
the anchor alone counted events the timeline was hiding, and reported their
type. Both now go through `lifeEventPrivacyWhere`, which is what the fragment
exists for — the rule had been hand-copied at four call sites and forgotten at
the fifth.

One count is deliberately **not** filtered: the guard that refuses to delete a
taxonomy term still in use. Filtering it would let a locked session delete a
term that private rows point at, cascading them away — the history-rewrite the
refusal exists to prevent. Only the *figure* is withheld: a locked session is
told something still uses the term, without the number. A card type goes one
step further: while locked its delete is refused before anything is counted,
with "Unlock to delete a card type." whether or not it is used — its filtered
tally can read 0 while a hidden card uses it, and "still uses" beside that 0
would say the hidden card exists.

### Locking or signing out wipes it

A saved copy of a page seen while unlocked would make the lock decorative.

Settings also has a manual recovery action. It unregisters the Personal CRM
worker and deletes only caches whose names begin with `pcrm-`, then reloads the
app. This is deliberately narrower than clearing all origin storage: recovery
from a broken offline setup must not erase unrelated browser data.

### Updates wait for consent

A newly installed worker waits when an older generation already controls the
page. The app announces that the update is ready and sends an explicit
activation message only after “Reload to update” is chosen. It then waits for
the browser's `controllerchange` event before reloading, so the refreshed page
cannot race ahead while the old generation is still in control. Repeated
registration failures are shown as a non-blocking warning with the Settings
recovery path rather than being silently ignored.

### Staleness is shown, not hidden

Every offline page carries how old it is, **to the minute** — day-granular
relative time makes ten minutes and twenty hours both read as "today" when only
one of them should worry you. The worker is network-first rather than
cache-first for the same reason: a cadence computed from a week-old copy will
tell you someone is fine when they are not.

## Holiday cards: encrypted text and the lock

The holiday card list names people and writes down what you say to them, and it
sits beside their mailing addresses. Two separate mechanisms cover it, and they
protect against different people.

### What is encrypted, and what is not

Encrypted with AES-256-GCM, under `DATA_ENCRYPTION_KEY`
([`data-encryption.ts`](../src/server/crypto/data-encryption.ts)):

- a recipient's **envelope name**, **greeting name** and **notes**;
- each year's **standard message** for a card type;
- a card's **personal note** and **from line**;
- the account's **card from line** and **return address** (stored as one
  encrypted value, so even which parts are filled in cannot be read from the
  database).

Not encrypted: ids, the year, a card's type and the label saved with it, dates,
the printed, sent and skipped flags, the active flag, and the label size and
font. The counts, filters and the list's ordering need the database to read
those.

**Mailing addresses are not encrypted.** A card points at the existing
[`Address`](data-model.md#address) row of one of its people, and that row is
plain text like every other address in the app. Encrypting addresses is a planned
follow-up and is not implemented; until it ships, anyone who can read
the database can read every address a label would print.

Each value is bound to the account and the field it was written for, so a
ciphertext copied into another account's row or another column fails to decrypt
instead of surfacing there. A stored value is never plain text: with the key
missing the card pages stop and say why, and nothing falls back to writing
unencrypted or blanks what it cannot read.

### The key, and what it protects

`DATA_ENCRYPTION_KEY` is a separate value from `AUTH_SECRET`, so rotating the
session secret does not touch card text and the reverse. The environment value
wins. With none set, the container generates one into `/config/secrets.json`
(`dataEncryptionKey`) on first boot — an existing install gains it on the first
boot after upgrading, and nothing already in the file changes. A value shorter
than 32 characters stops the container at startup, naming the variable and
never printing the value.

It protects a **copied database file or dump that does not come with the key**:
a stolen backup, a decommissioned disk, a database administrator who is not
also the host's. It does **not** protect against someone who controls the server
or holds a signed-in session. The app holds the key to read the text for you,
so whoever runs the app, or reads its environment or `/config/secrets.json`, or
is signed in as you, can read it. A dump taken with the key beside it in the
same folder is no better protected than no encryption at all, which is why the
key belongs in a different place from your database backups
([Backup](backup.md#the-data-encryption-key)).

**Losing the key loses the encrypted card text permanently.** There is no
recovery path; the app does not hold a second copy. **Changing the key after
card data exists is not supported**: text written under the old one then shows
as "Can't be read with the current key". It is left exactly as stored and is
never overwritten, by a save of anything else or by the label page, unless you
type it in again.

### The lock and cards

The card pages follow the lock through `cardRecipientPrivacyWhere`
([`where.ts`](../src/server/privacy/where.ts)): a recipient with **any** private
person on it is hidden whole while the lock is closed, and so are its cards in
every year. The envelope line and greeting name the people on it, so a mixed
public and private card would identify the private person even with the member
list filtered. The recipient is hidden from the list, from every count on the
year view, from the life-event prompts beside each card, and from the label
page; the usage tallies on Settings → Types for card types go through the same
fragment. As with every type, the guard that refuses to delete a card type in
use is not filtered, so a closed lock cannot delete a type that a hidden card
points at; and while the lock is closed a card type cannot be deleted at all
("Unlock to delete a card type."), so the refusal cannot say a hidden card
uses it.

The life-event prompts use the stricter rule of `lifeEventPrivacyWhere`, not
the card's: an event is withheld while locked if its anchor or **any**
participant is private, even when everyone on the card is visible. A visible
person's event that names a private participant would otherwise surface that
person on the card.

A person may be on more than one card (a family card and a card of their own, say), and
the app never says "already on your list". A uniqueness rule would turn that
message into a way of discovering a card the lock is hiding, so adding someone
always works and the profile's "Add to card list" never reports whether they
already are. Seasons are started for hidden recipients too, because a row
nobody can read without unlocking discloses nothing, and the number of cards
created is not shown for the same reason.

### The label page

The label page puts every recipient's name and address on one sheet, so it asks
for your account password first. The password goes through the existing
throttled check used elsewhere for re-entry, and a correct answer opens a
**ten-minute** window on the server-side session row (`Session.reauthenticatedAt`),
not in a cookie, so a client cannot claim it and it dies with the session.
Changing the password and signing in again both clear it. Nothing about a label
is read before the window is checked, and marking labels printed in bulk needs it
too. Setting one card's printed flag by hand does not: it reveals no address.

The card list is not behind that window, so it never shows a street. Each
mailing-address choice is named by its label, city and region ("Home · Falls
Church, VA"), or "Address 2" by position; the street's first twelve characters
are added only when two of one person's choices would otherwise read the same.
The query returns nothing else of the street, and nothing of the second line or
postal code, so none of it is in the page's payload either.

Every page under `/cards` is sent `Cache-Control: private, no-store`
([`next.config.ts`](../next.config.ts)), and no card page opts into the offline
cache.

### Export, merge, delete and archive

**Export** includes the card data under `cards`, decrypted, and the export file
itself is not encrypted (see [Export, import, and the lock](#export-import-and-the-lock)).
It stays refused while the lock is switched on and not unlocked. There is no
import of card data.

**Merging two people** moves card memberships to the survivor. If both were on
one card it keeps a single membership. **Deleting a person** removes them from
every card; a card left with no people is deleted with its history in every
year, in the same transaction and whether or not the lock is open, while a card
that still has someone on it stays. **Archiving** a person keeps their cards: the list notes that someone on the
card is archived, and nothing is removed.

### Label fonts

Labels can print in one of four faces. Three are open-licensed families
(Dancing Script, EB Garamond, Playfair Display, under the SIL Open Font License
1.1) whose files ship in the image under `public/fonts/cards/` beside their
license texts and are served by the app itself; the fourth uses the system
font. Nothing is fetched from a font service, and the Content-Security-Policy
allows fonts from the app's own origin only.

## Optional assisted reading

Quick add parses **locally** — [`src/lib/quick-parse.ts`](../src/lib/quick-parse.ts),
no key, no account, no network, always on. The optional layer in
`src/server/ai/` only produces a better reading of awkward phrasing, and only
once you switch it on and point it at a provider.

Four rules hold it in place:

1. **Nothing is sent until you switch it on**, and the settings copy says
   plainly what goes where.
2. **A line naming someone you marked private never leaves the machine**,
   whatever the toggle says. A PIN is not consent to transmit. The UI says so
   when it happens.
3. **Nothing is written from a model response.** The parse fills a form you
   confirm. The model never sees or returns a database id, so it cannot address
   a row; names come back as written and are resolved on our side.
4. **Every failure falls back silently** to the local reading — no key, no
   network, a timeout, a response that does not fit.

The assisted answer is run back through the local matcher rather than trusted,
so the shared-name rule still holds: an assisted parse cannot do what the local
parse refuses to do (two contacts called John block the save until you pick).

### Where the key lives

| Source                                                                      | Behaviour                                                                                                                                                              |
| --------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AI_API_KEY` (or `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`) | Wins. Keeps the key out of the database and therefore out of your backups. Cannot be edited from the app                                                               |
| Pasted in Settings                                                          | Verified against the provider before being stored, encrypted with **AES-256-GCM** under a key derived (HKDF) from the `authSecret` in `/config`, and never shown again |

That protects a key sitting in a backup file. It does not protect against
someone holding both the database and `/config`, and nothing claims it does. A
key that will not decrypt — after a rotated `AUTH_SECRET`, say — is treated as
absent rather than as an error.

**Notification channel credentials** — the SMTP password, a webhook bearer
token — are encrypted the same way, under a *separate* key derived with its own
purpose string, so a ciphertext written for one cannot decrypt as the other.
They differ from the API key in what happens when one cannot be read: delivery
**stops**, rather than degrading to absent. An unauthenticated SMTP login, or a
POST to a third-party host with its Authorization header quietly missing, is a
request that still leaves — just without its credential. The channel is flagged
in Settings until it is re-entered.

Rotating `AUTH_SECRET` therefore invalidates the stored API key *and* every
channel credential.

### Providers

Provider-neutral by construction: an OpenAI-compatible endpoint covers OpenAI,
Google's Gemini compatibility layer, Open WebUI, Ollama, LM Studio, vLLM and
anything else speaking that shape; Anthropic gets a small adapter because its
request format differs. Plain `fetch` rather than a vendor SDK — shipping one
provider's client library would quietly make that provider the default.

A self-hosted endpoint is a first-class choice: its address is editable, no key
is required, and nothing leaves your network if the endpoint doesn't. Replies
are read forgivingly (fenced, prefaced with prose, or wrapped in an array),
because smaller local models do all three.

## Reminder delivery

The one part of the app that reaches the network on its own. An hourly job
(`src/server/reminder-scheduler.ts`) looks for what is coming due — important
dates, keep-in-touch cadences, follow-ups, and evenings you have arranged and
asked to be reminded about — and delivers them through the channels added under
**Settings → Reminders**. No channel, no outbound request — a fresh install has
none, so nothing leaves the machine until you say where it should go.

### What a reminder sends

More than most people assume, so it is written out here rather than left to be
discovered:

| Reminder | Field | Example |
| --- | --- | --- |
| Important date | The date's label | `Anniversary` |
| | The contact's first and last name | `Dana Whitfield` |
| | The occurrence date | `2026-09-14` |
| | How far out it is | `in 7 days` |
| | For a birthday recorded with its year, the age reached | `turning 40` |
| Cadence | The contact's first and last name | `Dana Whitfield` |
| | The date the cadence fell due, and how many days ago | `12 days overdue (due 2026-09-01)` |
| Task | The task's title | `Book the dentist` |
| | The contact's name, if the task is for someone | `Dana Whitfield` |
| | The due date, and how many days ago | `3 days overdue (due 2026-09-02)` |
| Scheduled plan | The plan's title | `Late showing at the Alamo` |
| | The contact's name, if it is with someone | `Dana Whitfield` |
| | The day it is on, and how far out that is | `is tomorrow (2026-09-03)` |
| | The start time, when the plan has one | `at 7:30 PM` |
| Daily digest | Important-date labels and eligible contact names | `Anniversary — Dana Whitfield` |
| | Keep-in-touch contact names | `Dana Whitfield` |
| | Task titles and the contact name, when present | `Book the dentist — Dana Whitfield` |
| | Plan titles and the contact name, when present | `Late showing at the Alamo — Dana Whitfield` |
| | Every important date in the next 14 days, under "Coming up" | `Birthday — Dana Whitfield (in 10 days, 2026-09-14)` |
| | For a birthday recorded with its year, the age reached | `turning 40` |
| | For your partner: the title of something that ended yesterday, and on Thursdays one saved plan | `Ask Dana Whitfield how it went: Job interview` |
| | How overdue each cadence or task is, or how far off and on which day | `(12 days overdue)`, `(in 2 days, 2026-09-04)` |

A plan sends nothing unless you have asked it to: reminders are off on every
plan until a policy is set on it, and off on every plan that existed before the
setting did. Settings → Reminders says the same thing at the point where you
decide whether to add a channel at all. The daily digest is the one exception, and worth knowing about
before switching the digest on — it lists everything arranged in the next three
days whether or not that plan sends a reminder of its own, because it is a
summary of what is coming rather than a copy of what was sent. Either way an
evening with someone marked private is withheld while the privacy lock is
closed, exactly as the rest is, and an evening arranged with nobody carries no
name at all.

Digest entries are bounded and ordered deterministically. If more items are due
than fit, the message reports only how many remain; it does not expose their
names or titles. An empty digest says that nothing needs attention instead of
including empty headings.

The digest reaches further than any individual reminder does, so a name can
appear there before that person's own reminder is owed: cadences, tasks and
plans two days ahead, and every important date in the next fourteen — the
"Coming up" section. It is the same account, the same channels and the same
lock — a contact hidden by the privacy lock is excluded from both exactly as it
is from the rest — but it is worth stating plainly: switching the digest on
means a birthday and the name it belongs to travel up to two weeks before the
reminder schedule alone would send them. A date whose reminders are switched
off is left out of "Coming up", and so is a date recorded only to the month or
the year, which has no day to name.

An age is stated only for a birthday recorded with its year. Said alongside the
date, it is the birth year by another name — which the message did not carry
before — so it is worth knowing that it now does.

That goes to whatever host the channel names, on the hour, with no preview and
no confirmation step. A retry after a failure re-reads the record and sends
the same fields again, worded for the day it goes out — it is not a shorter
message, and it never carries anything the first attempt would not have.

**Gotify is sent the same reminder twice over: once as prose, once as fields.**
Its `extras` carry the policy, the day, how far away it is, the label or title,
the person's name, and for a digest each entry the message listed — the same
information the body states, in a form something can read rather than look at.
Nothing is in there that is not already in the message: no record identifiers,
because an id would say nothing new about today's reminder and everything about
which reminders across months are about the same person, which the wording
alone does not hand over; and no digest entry the cap dropped, because those
names are not in the body either. When `APP_URL` is set the message also
carries a link to the installation's own address, so tapping the notification
opens the app — the published address and nothing more specific.

**Email is different in kind from the rest.** An ntfy, Gotify or webhook URL can
point at a box on your own network, and then nothing leaves it. SMTP goes
through a mail relay — a third party unless you run your own — and the contents
of every reminder sit in that relay's logs.

### Where a channel may point

Any `http(s)` address, including one on your own network — that is how ntfy and
Gotify are meant to be run, and it is the case where nothing leaves the
building at all.

With one boundary: on an installation with more than one account, only an
administrator may aim a channel at a **non-public address**. This includes
private, loopback, link-local, multicast, unspecified, carrier-grade NAT and
reserved IPv4 and IPv6 ranges. Every hostname is resolved in full; one
non-public answer makes the whole destination non-public. The server makes the
request and reports what came back, so without that line any member could use
it to probe the host's own network. A
single-account install never meets it — the only account is the administrator.

That applies to an SMTP host as much as to a URL — an email channel names a
host and a port rather than an address, and it is opened from the server just
the same.

**Redirects are not followed.** An allowed address that answers with a redirect
to a refused one would otherwise walk straight through the boundary, since the
destination never passes back through it. A notification endpoint has no reason
to redirect; configure the address it points at.

The check runs both when configuration is saved and immediately before every
delivery. HTTP and SMTP connections are pinned to an address from that exact
validated answer set while the original hostname remains in use for HTTP Host,
TLS SNI and certificate verification. DNS therefore cannot change the address
between the safety check and the connection. Redirects remain refused.

The two checks differ in one way: **saving asks DNS nothing.** An address typed
in directly is still refused on the field, because telling its author that
`10.0.0.5` is not allowed reveals only what they just wrote. A *hostname* is
simply saved. Resolving one at save time and refusing it for pointing
somewhere non-public answered a question the member could not otherwise ask —
`nas.corp` and a spelling nobody has ever registered gave observably different
answers, so the form became a way to enumerate internal DNS from an ordinary
account, through the boundary's own error message.

Nothing is lost by saying nothing there. The check before the send is the one
that matters: the name is resolved, every answer inspected and the connection
pinned to it, so a destination a member may not reach is never sent to. It
merely takes until a delivery to say so, on the row — which is already where an
unresolvable name reported.

The **Send sample digest** button draws the same line, but around the part that
actually leaks rather than around the whole button. Everything up to the
destination check is answered with one sentence whichever way it failed, so a
refusal and a name nobody has registered still cannot be told apart. Once the
address has been shown to be public the reason is given in full — a member is
refused any other kind of address, so repeating "connection refused" or
"HTTP 401" says nothing about the network the member did not supply, and that
is where the detail was worth having. An administrator, who is allowed a
non-public destination anyway, is told what happened either way.

What it sends is a fixed sample: invented people, invented dates, rendered by
the same `digestMessage()` the scheduler uses, from `src/lib/sample-digest.ts`.
It reads no contact, task, important date or digest count, so it is unchanged
by the privacy lock — there is nothing in it that the lock would hide. Sending
the real digest instead would have been the more faithful preview and is
exactly what must not happen here: this button is reachable while the lock is
closed, which is the one state where a digest would otherwise carry a private
person's name to a channel. Its subject says "sample" because a push
notification is often read as one collapsed line, and a body-only disclaimer is
the half nobody sees.

Success means the configured transport accepted the payload. It cannot
guarantee that a mail provider, notification service, operating system or
recipient device will ultimately display it.

### Private contacts and the send

While the privacy lock is **switched on**, people marked private are excluded
from reminders entirely — whether or not you happen to be unlocked at the
moment the job runs. The hourly job has no request context and so cannot ask;
it reads the setting instead.

With the lock switched **off**, `isPrivate` is a display preference rather than
an access gate, and those contacts are included like anyone else. That follows
from what the lock is (see above), but it is worth saying plainly: turning the
lock off turns off this filter too.

### Avatar files

Avatar bytes never live under `public/`. The generated `/api/avatars/<name>`
URL requires a session, an owner-scoped contact reference, and visibility under
the live privacy lock before the handler reads from `UPLOADS_DIR`. Responses
are `private, no-store`, and the service worker never caches API responses.

JPEG, PNG, and WebP uploads are limited to 2 MB and checked for being a whole
file of the format their bytes claim — header, plausible dimensions, and the
terminator at the very end — so a truncated upload is refused rather than
published in place of the avatar it was meant to replace. A PNG's pixel data
is also inflated, off the event loop, and must come to exactly the size its
header implies; a PNG larger than 2048 pixels square is refused before any of
it is unpacked. JPEG and WebP are not decoded.
Client filenames, extensions, and MIME headers never become filesystem paths,
and `UPLOADS_DIR` may not point inside `public/`, where the route's checks
would not apply — judged after following symlinks on both sides, so a link
cannot smuggle the directory in under another name.
Replacement publishes validated new bytes and commits their generated path
before obsolete bytes are removed; removal and contact deletion clear/delete
the database row before unlinking. An I/O failure may therefore leave harmless
unreferenced bytes, but not a contact path broken by the operation.

## Optional address lookup

The third and last thing in the app that sends anything anywhere.
`src/server/geo/` is off by default: switched off, nothing in it runs and a
place's address is simply something you type.

Five rules, the same shape as the assisted reading's:

1. **Nothing is sent until you switch it on.** Off is the shipped state.
2. **Nothing is sent on a page load, and nothing in the background.** An address
   does not leave the machine as a side effect of browsing or of opening a form
   to read it. That half is absolute, and it takes work to keep: the query a
   form would send is a join of its address lines, city, region and country, so
   an already-filled address produces a long, plausible query before a key is
   pressed. `shouldSuggest` in `src/lib/typeahead.ts` is where that is refused,
   by comparing against what the form opened with.

   Beyond that, **the button is the default and suggestions while you type are a
   second, separate opt-in.** Off unless an administrator has switched it on in
   Settings → Places, and only offered at all where the endpoint's operator
   permits it: the OpenStreetMap Foundation's own service forbids
   search-as-you-type outright, so it is never queried that way whatever else is
   switched on. `typeaheadAllowed` decides, from the provider *and* the host, so
   pointing a "self-hosted" entry back at the public service does not get around
   it. The action re-checks the setting itself rather than believing the flag
   the browser posts.

   The reason it is a second switch rather than part of the first: turning the
   lookup on is consent to send an address when you ask for one. It is not
   consent to send a dozen prefixes of every address you touch, including the
   ones you abandon. An installation that ticked the first box under the older,
   stricter wording of this rule keeps exactly the behaviour it agreed to.
3. **Only the place's name and the address you typed.** Never the notes, never
   who was seen there, never anything about an interaction. A place is the only
   subject; the people are not part of the query. Looking up a *person's* address
   sends the address lines, city, region and country and nothing else — never the
   label, never the notes, never their name.
4. **A private contact's address is never sent, whatever the toggle says.** The
   same promise the assisted reading makes about a line naming a private contact,
   and for a stronger reason: a home address identifies somebody more precisely
   than a name does. The refusal is in `lookupContactAddress` itself, before any
   provider is reached, so it holds however the action is called. Their
   coordinates are typed in by hand instead, and the form offers the fields
   directly for exactly that.
5. **Nothing is written from the answer.** Candidates are shown, you pick one,
   and the write goes through `updateLocation` — or an ordinary address or
   home-base save — like any other action. No failure — not configured, timed
   out, an unreadable reply — becomes an error page: the field stays typeable
   and you can fill it in by hand. A failure does say so, though, rather than
   reporting itself as an address nobody could find; that difference is what
   lets a field suggesting while you type stop asking after one, instead of
   waiting out the timeout again at every pause.

Rule 4 is worth restating against rule 2, because it is the first question this
raises: a private contact gets no suggestions and no button. The field withholds
both, and `lookupContactAddress` refuses before any provider is reached — so a
private address is never on the wire even for the instant it would take to be
turned down. Their coordinates go in by hand, as they always did.

What it stores is an OpenStreetMap object reference (`osmType` + `osmId`) plus
the address parts and coordinates. Nominatim's own `place_id` is deliberately
discarded: it is internal to one instance and does not survive a reimport.

### Placing everything at once

The one thing in the app that sends many addresses rather than one. It is gated
three times over: lookup is off in the shipped state, the button appears **only
when the endpoint is not the public OpenStreetMap service** — whose usage policy
asks applications not to geocode in bulk against donated hardware — and it still
has to be pressed. Rule 4 above holds unchanged: private contacts are excluded by
the query that feeds the pass, so their addresses are never among the rows sent,
locked or not.

Places are weaker than that, deliberately, and the difference is worth stating
plainly. They are filtered through `locationVisibleWhere` — the same predicate as
the places list — so a venue known only through a private interaction is withheld
from the count *and* never sent **while the lock is closed**. Unlocked, it is
counted and can be sent, exactly as it becomes visible everywhere else, because
that is what unlocking is for; the count therefore does change on unlock. What
the lock guarantees is that a locked session neither reveals the venue in a total
nor puts its address on the wire. A contact's address is held to the stricter
rule instead — never sent whatever the lock says — because it names where a
person lives rather than where a bar is.

It sends the same thing a single lookup does and nothing more: the address parts
for an address, the place's name and address for a place. Never a label, never
notes, never whose address it is. Only an exact single match is written — an
ambiguous answer is left for a person rather than guessed at.

### Distances

Nothing is sent to compute one. Every distance in the app is straight-line
arithmetic over coordinates already stored, done on this machine in
`src/lib/geo.ts`, so it is always on and works offline. There is no routing
service and no travel time; if one is ever added it will sit behind its own
off-by-default toggle exactly as this does.

A private contact's coordinates are as much a disclosure as their name — a point
on a map that appears only while the lock is open is itself an answer — so
`originsFor` fetches the contact through `contactPrivacyWhere`. Locked, a private
person yields no origin and the "places near them" section is simply not there,
exactly as if they had no address at all.

Address coordinates carry no `isPrivate` marker of their own, so they do not
change `countPrivateRows` or the offline gate. They are ordinary contact detail:
on an account that is [cacheable](#offline-caching) at all, a home address and
its coordinates are written to disk by the service worker alongside the rest of
that person's card, and locking or signing out wipes it with everything else.

### Postal codes

The one address helper that works for a contact you marked private, and it works
for the same reason distances do: nothing is sent. An operator imports a
country's postal codes from GeoNames once — a file they download and upload, so
the app never fetches it either — and the code a person types is then answered
from a table on this machine.

That makes rule 4 above cost nothing here. There is no wire for a private
address to be on, so the button is offered for a private contact exactly as it is
for anyone else, and the geocoder's refusal does not need restating.

The table carries no `isPrivate` and is not owner-scoped: it is published
reference data, the same facts for every account, so it changes neither
`countPrivateRows` nor the offline gate, and it needs no where-fragment. It is
also the reason an installation with no outbound network is not a lesser one —
the whole feature is available to it.

What it fills in is a city and a region, and deliberately nothing else. The
GeoNames file carries coordinates too; storing them would place an address at a
postcode centroid, which is about as precise as pointing at the town and is
indistinguishable on screen from a point a geocoder actually matched.

### Endpoints

Nominatim (the OpenStreetMap Foundation's own, on donated servers), Photon, or
anything speaking the Nominatim `/search` shape. Both dialects can be pointed at
an instance on your own network, in which case nothing leaves it — Photon by
editing its endpoint, Nominatim through the self-hosted entry. Photon is the
lighter of the two to run. Plain `fetch`, no SDK, for the same
reason the AI layer uses none. Requests identify the application in their
`User-Agent`, which Nominatim's policy asks for and which is why a stock HTTP
library's default would be rejected.

## Export, import, and the lock

Getting your data out is under Settings → Data: the whole account as JSON, the
contacts as a spreadsheet or as vCard, the dates as a calendar.

**A closed lock refuses the export rather than shrinking it.** Every read in
this app excludes private rows while the lock is shut, which for a page is
exactly right — a hidden section simply is not there. Applying the same
filtering to an export produces something worse than a hidden section: a file
that presents itself as the complete account, is not, and gets carried onto a
disk somewhere else where nobody will ever notice the difference.

**And it refuses without asking how much is behind the lock.** A first version
allowed the export when nothing carried the `isPrivate` marker, on the grounds
that there was then nothing to leave out. That modelled the lock as the marker,
and the lock is more than the marker: the dating layer is gated in its own
right, so an account with a romantic profile and no marked rows would have
carried private notes, date entries and flags out in a file. Branching on a
count is also a disclosure by itself — being allowed or refused would answer
whether anything private exists. So the rule is the simple one: closed lock,
no export.

**What the export leaves out, and why.** Notification channels are excluded.
Their configuration holds credentials — an SMTP password, a webhook nobody
else should be able to post to — and a file people are encouraged to keep
copies of is the last place those belong. Sessions, the password hash and the
privacy PIN hash are excluded too; they are not account content but the means
of reaching it, and a backup that hands over the account is not one you can
leave anywhere. The account's own display name and email *are* included, since
a restore has to put them back — as a named selection of columns rather than
the row, so a field added to `User` later has to be opted in instead of
leaking by default.

Everything else a person has entered is included, and a table that gains rows
somebody typed has to be added to the export, or it quietly stops being what
it says it is.

**Holiday cards leave decrypted.** The JSON export carries the card list under
`account.cards`: `recipients` (members in order, envelope and greeting names,
notes, usual card type, mailing address id, active flag), `seasons`,
`messages` (each year's standard message per card type), `cards` (each year's
card, its personal note and from line, printed, sent and skipped) and
`settings` (the account's from line and return address). Those names, notes,
messages, from lines and the return address are encrypted in the database under
`DATA_ENCRYPTION_KEY`, and the export decrypts them, because ciphertext is no
use to a restore and cannot be checked by the person holding the file. **The
file itself is not encrypted**: once downloaded, the card text in it is as
readable as every contact's name and address beside it, and should be kept
the same way. No ciphertext is written anywhere: the two encrypted columns of
the preference row (`cardFromLine`, `cardReturnAddress`) are taken off
`account.preference` and appear only, decrypted, under `cards.settings`; the
label size and font are not encrypted and stay in `account.preference`. A
value that cannot be decrypted — written under another key, or damaged — is
exported as `null` beside a flag named for it (`notesUnreadable: true`), never
as the stored bytes. Without the key the whole `cards` key reads
`{ "unavailable": "DATA_ENCRYPTION_KEY is not configured" }` and the rest of
the export is unaffected. Like the rest of the export, cards are not filtered
by the lock: the export only runs with it open, so a card with a private
member is included. The spreadsheet, vCard and calendar exports read no card
data. Import does not read card data (it takes vCard and CSV only), so card
data cannot be brought back from this file by the app today.

**One thing it cannot carry: images.** Avatars are files under `uploads/`, and
the database holds only their generated paths, so a JSON file has nothing to
put them in. [Backup](backup.md) has always said that directory and the
database must be kept and restored together; the export does not change that,
and does not pretend to.

**Import is gated the same way, for a different reason.** Nothing is disclosed
by bringing contacts in — but deciding whether somebody in the file is already
here means comparing against what can be seen, and behind a closed lock private
contacts cannot be. Importing then would quietly create a second, visible copy
of somebody deliberately hidden. The gate is the lock alone here too, for the
same reason as above: a count would be its own answer.

Two things about what import writes. A contact arriving from somewhere else is
**never** marked private: nothing outside this account has any standing to say
what is hidden inside it, and a row that arrived marked private would sit
outside the counts the lock depends on. And the file is parsed again when the
import is confirmed rather than the browser sending back what it was shown —
the client chooses which rows, never what is in them.

Nothing is transmitted either way. The export action returns the file's
contents and the browser saves them; the import action is handed text the
browser already read. There is no endpoint, and no request leaves the machine.

## The calendar subscription

`GET /api/calendar/[token].ics` is the one place in this app where data leaves
the machine without a person present. A calendar client — Google, Apple, a
phone — fetches it on a schedule of its own, with no session and no cookie, and
the URL it holds is stored on that service's servers for as long as the
subscription lasts.

**The lock is treated as permanently closed.** There is no session that could
have unlocked one, so `buildCalendarFeed` passes `{ enabled: true, unlocked:
false }` straight to `getCalendarEntries` and every where-fragment filters as it
would behind a shut lock. A private contact's birthday, a plan or follow-up
naming one, and anything a private row carries are excluded by construction —
not by a second set of reads written for the feed, but by the same query the
calendar page draws, which is exactly why the two cannot drift apart.

Two things about the dating layer, stated precisely because "dating is
excluded" is easy to over-read:

- **A date log entry (`DateEntry`) or romantic profile never reaches the feed.**
  A profile is not a calendar source at all. A date log entry is an interaction
  underneath, and an interaction with an end day *is* a feed source, so this one
  is a rule rather than a side effect: `buildCalendarFeed` asks
  `getCalendarEntries` for subscribable interactions only, which adds
  `dateEntry: { is: null }` to the query. A weekend away logged as a date is
  never fetched for the feed, whoever it was with. Deleting a contact cascades
  their date log entry away and leaves the interaction behind, so the same
  option also requires `Interaction.wasDate` to be false: that is set when a
  date is logged and stays when the entry goes, even if a second person was
  added to the date and is still on it. It requires somebody to still be on the
  interaction as well, which covers a contact deleted before `wasDate` existed.
  What neither can cover: a contact deleted before then, from a date that had a
  second person on it. Nothing recorded that it was a date, so it is an
  ordinary interaction with that person, in the feed as on every other page.
- **A plan or follow-up attached to a *romantic* contact does reach it**, named
  and with that person's name on it, exactly as it appears on the calendar page.
  Plans are deliberately not behind the lock, and a romantic contact is not a
  private one unless you have also marked them private. Marking somebody private
  is what keeps them out of the feed entirely.

The consequence, stated plainly because it is a real limitation: **for an
account that uses the privacy marker, the feed is deliberately incomplete.** It
carries what a locked browser shows and nothing more. That is a different answer
from the one `exportAccount` gives, which refuses outright rather than hand back
a partial file, and the difference is deliberate — an export claims to be
everything you have, whereas a subscription is a view, and a view that omits
what you have hidden is the only safe thing to publish to a third party.

**The address is a bearer credential.** Anyone holding the URL can read the
non-private calendar, so it is treated like a password:

- Stored as a sha256 hash for lookup, exactly like a session token, plus a copy
  encrypted under an `AUTH_SECRET`-derived key so Settings can show it again. A
  database dump on its own therefore does not yield working URLs.
- One per account. Creating a new address replaces the old one, which is how a
  URL shared by mistake is revoked; turning the subscription off deletes it.
- Creating or replacing one is gated on the privacy lock. The feed's contents
  are what a closed lock already shows, so the gate is about the actor rather
  than the data: minting a durable unattended read channel is the move somebody
  would make with a borrowed unlocked phone.
- A password change does **not** revoke it. It is a separate, narrower
  credential that never grants access to the app, and silently breaking
  somebody's subscribed calendars would read as the feature being broken rather
  than as a security action.
- Every refusal answers `404` alike, so the endpoint cannot be used to learn
  which addresses were ever valid.
- **The token is in the URL**, which is the only thing a calendar client can
  carry, and URLs are logged. Your own reverse proxy will record it in its
  access log, and so will anything else between the client and this app. That
  is inherent to how calendar subscriptions work rather than a choice made here,
  and it is the reason the address is worth treating as a password and
  regenerating if you suspect it has spread. This app's own logs do not record
  request paths.

An interaction is carried only when it has an end day after the day it started
— a trip, a visit — as one all-day event across its days, and only under the
same closed lock as everything else: one marked private, or with a private
contact among its participants or mentions, is excluded by
`interactionPrivacyWhere`. A single conversation is left out: it has already
happened, and it is the one kind that would fill the window with history. The
window is a rolling thirteen months forward and one month back, re-fetched on
the client's own schedule, rather than an endless recurrence rule.

## Content-Security-Policy

The policy used to name only `frame-ancestors`, `base-uri` and `form-action` —
all real, none of them a mitigation for script injection. There is now a
`script-src`, which is the point: a `<script>` an attacker manages to inject has
no way to acquire the nonce, so it never runs.

The nonce is fresh per request, which a header baked into the build at compile
time cannot be — so `src/middleware.ts` exists, and is the **only** place that
sets a CSP. Two CSP headers on one response are not "the later wins": a browser
enforces both and the effective policy is their intersection, which is a very
quiet way to end up with something nobody wrote.

| Directive | Why |
| --- | --- |
| `script-src 'nonce-…' 'strict-dynamic' 'self'` | `strict-dynamic` lets the bundles Next loads from a nonced bootstrap run, and makes a conforming browser ignore the host allow-list, so writing a file under our own origin does not make it a script source. `'self'` is there only for browsers that do not honour `strict-dynamic` |
| `style-src 'self' 'unsafe-inline'` | Next and Tailwind both emit inline style and no nonce path reaches all of it. A known trade: style injection is defacement and an exfiltration aid, not code execution |
| `img-src 'self' data: blob:` | `data:` for the icons drawn at build time, `blob:` for an avatar being previewed before upload |
| `connect-src 'self'` | Nothing in the browser talks to a third party. The optional AI and address-lookup calls are made by the server, which no browser policy binds |
| `default-src`, `object-src`, `frame-src` | Closed by default, and `'none'` where nothing legitimate needs them |

`'unsafe-eval'` appears in development builds only, where fast refresh compiles
in the browser. The container ships a production build and never carries it.

Enforcing is the default, because a report-only policy mitigates nothing and in
practice is never switched over. `CSP_REPORT_ONLY=true` downgrades it for an
operator whose deployment trips the policy and who needs a way back that is not
waiting for a release.

The app has one inline script of its own — the few lines that apply your accent
and density before first paint — and it carries the nonce. The crash screen
(`global-error.tsx`) deliberately has none: it is a client component, so it
never sees the request and could not be given one. It carries its own
stylesheet and picks light or dark from `prefers-color-scheme` instead, which
needs no script at all.

## Merging duplicates

The scan matches on a shared email address or phone number and **never on a
name**: merging cannot be undone, and two people who share an address are
almost always one person where two people who share a name very often are not.

Privacy-filtered like every other read, and the reason is easy to miss — a
suggestion *names* both people, so offering a private contact as the duplicate
of a public one would put a hidden name on a screen the lock exists to keep it
off. Both the scan and the merge run through `contactPrivacyWhere`, and both
merge actions are lock-gated: merging can move private rows, and it is not
something to do on behalf of somebody who cannot see what they are merging.

**The survivor is private if either side was.** Never a choice, and the one
field the review screen does not offer: folding a private person into a public
record would publish everything they carried, and the safe direction is the
only one.

The merge itself is in `src/server/services/contact-merge.ts`, which moves every
one of the twenty-four tables carrying a contact key plus `CustomFieldValue`,
whose `entityId` is deliberately not a foreign key. Eight of those carry a
unique constraint a straight repoint would violate, and two can become
self-referential. A test enumerates the schema and fails when a table is added
that the merge does not name — the alternative being that a new relation goes
over the cascade with the losing record and nobody finds out until they look
for a birthday that is no longer there.

## Two-factor sign-in

Optional, per account, and off until somebody turns it on. A time-based code
(RFC 6238) from an authenticator app, with ten single-use recovery codes behind
it. The algorithm is written out in `src/server/crypto/totp.ts` rather than
taken from a package — it is a HMAC, a counter and a truncation, the RFC
publishes vectors to prove it against, and a dependency in the sign-in path is a
dependency that can be compromised into the sign-in path.

Three properties are load-bearing:

- **A `Session` row still means every factor cleared.** Between a correct
  password and a correct code there is no session — the pending state is a
  short-lived encrypted cookie naming the account, and nothing is written to the
  database. A half-authenticated session would put the check on every page and
  every action, and the first one that forgot would be a password-only sign-in.
- **An unconfirmed enrolment gates nothing.** The secret is stored when the key
  is shown, but sign-in is not affected until a code proves the authenticator
  holds the same one. Confirming on the first screen is how a mistyped key locks
  somebody out — permanently, on an app with no password recovery.
- **A code cannot be replayed inside its own window.** A code is valid for a
  whole 30-second step, so the step it was accepted for is recorded and refused
  thereafter. Without that, one seen over a shoulder stays usable until it rolls
  over.

The second step is throttled on the same counter as the password, because it is
the other half of the same sign-in and six digits are worth far less than a
password to guess at speed. The form cannot name an account — only the pending
cookie can — or it would be a way to spend somebody else's attempts.

Turning it off, replacing the recovery codes, and beginning enrolment all
re-confirm the account password, on the throttled path. These are the changes
somebody holding a borrowed unlocked laptop would make. Turning it off also ends
every other session, so the change takes effect everywhere rather than only on
the device that made it.

Rotating `AUTH_SECRET` makes the stored secret undecryptable, and verification
fails closed. The recovery codes are the way back, which is one more reason they
are worth keeping somewhere that is not the phone.

The code is drawn on the server and delivered as a `data:` URI in an `<img>`,
so the page needs no client-side library and the content security policy needs
no relaxing — `img-src` already allows `data:`. The generated SVG carries only
path data; the URI is encoded into the modules and never echoed into the
markup, so there is nothing to escape. It stays white in both themes, because a
scanner wants the contrast a code is specified with. The typed key and the
`otpauth://` link sit beside it, and are what enrolment falls back to if the
code cannot be drawn.

## Sign-in throttling

The privacy lock has always backed off after repeated wrong PINs. The front
door did not, which left the secondary lock better defended than the primary
one. It does now, on the same schedule: five attempts at full speed, then a
wait doubling from five seconds to a ceiling of fifteen minutes, measured from
the last attempt. A successful sign-in clears the record; a run of failures is
forgotten after twenty-four hours, so five typos last week do not throttle the
first attempt today.

**What it is keyed on, and why.** One counter per *address-and-client pair*,
not a counter on the account. A counter on the account would hand anyone who
knows your email address a way to lock you out of it, which trades one denial
of service for another. The pair also means the throttle covers addresses that
have no account behind them — necessary, because a throttle that only fired for
real accounts would answer the question the login error carefully refuses to:
whether that address is one of ours. Both the refusal and the rejection read
the same for an address that has never existed.

**Confirming your current password is throttled by the same counter.**
Changing the sign-in address or the password asks for the current one first,
and that check is what stands between a stolen session and a theft made
permanent — so it is gated exactly as the front door is, keyed the same way and
reserved before the comparison rather than after it. A correct password clears
the count. Ungated it took unlimited guesses, each costing a full password
comparison, which also made it a way for one member of a shared instance to
spend the machine.

**It lives in the process, not in a table.** This started as a database table
and five rounds of review took it apart, every time over the same tension.
Counting an attempt *before* the password is checked is the only way to stop a
burst — but on disk that means a write per attempt, which makes the store
something whoever is knocking can grow. Bounding that store then means dropping
records, and dropping records is the throttle switching itself off. Both halves
of the key come from the caller, so there was no honest way to have it both
ways.

The counters hang off `globalThis`, which here is a correctness requirement
rather than the convenience it is for the database client: a production build
emits that module into more than one chunk, so a plain module-level map would
be one map per chunk — the login action counting against one, the scheduled
prune tidying another, and the same action posted to a route served by a
different chunk finding an allowance nobody had spent.

In memory both halves come free. Reserving is one synchronous mutation, so
nothing interleaves between reading a count and writing it back and a burst
cannot slip through the gap — an asynchronous gate, however fast, yields before
the password check, and then every request in the burst reads the same
pre-threshold count and each takes a turn. The map holds a fixed number of
entries and never more — and each key is truncated, since a ceiling on how many
keys are held is not a ceiling on how large they are and nothing upstream
bounds the address. An entry still refusing somebody is never evicted to make
room, so filling the
limiter cannot reset a throttle that is already holding; if every entry is
live, a new pair is refused rather than admitted, because admitting would make
filling it the way to switch it off.

**What that costs.** Counters do not survive a restart — though anyone who can
restart the container already has the database. And each replica keeps its own,
so a deployment running several allows that many times the attempts before
backoff bites; the intended shape is one container, and volumetric defence
belongs at the proxy in front of it either way.

**What capacity costs, when it is reached.** A limiter of fixed size has to
discard something to admit something, and whatever it discards can be aimed at.
Both of these are real:

- An un-penalised counter is dropped when the un-penalised map is full, and a
  counter at four failures still says four guesses have been spent. Pushing a
  particular one out takes roughly `MAX_FRESH_PAIRS` distinct junk pairs — tens
  of thousands of requests — and buys back at most four guesses.
- A penalised counter quiet for longer than the longest wait the schedule can
  produce may be dropped to admit a newly penalised one. Doing that on purpose
  means filling every protected slot, five failures apiece, and waiting out the
  target's backoff first.

Neither is closed by tightening the rule, and the attempts to do so are
instructive: evict less and capacity fills with counters nothing may drop, so
pairs nobody has ever seen start being refused — the same denial arriving from
the other direction. The honest statement is that per-key throttling degrades
under flood, and that the volume required to make it degrade is itself the
thing a reverse proxy is for.

It is also worth putting these next to what used to be the cheaper bypass.
Resetting a counter through eviction costs four or five figures of requests.
Varying the forwarded client address used to cost one — which is why the
eviction path was never the thing worth closing first.

### Which client an attempt is counted against

`X-Forwarded-For` is a list each proxy appends to, so the **leftmost** entry is
whatever the original caller wrote and every entry right of the last trusted hop
is equally unverifiable. This app read the leftmost one, which handed the key
straight to whoever was knocking: one varied header bought a fresh allowance on
every request.

The entry worth anything is the one your own proxy appended, and its position is
counted from the right. The app cannot discover how many proxies it sits behind
— guessing is the mistake — so it is told:

| `TRUSTED_PROXY_HOPS` | Behaviour |
| --- | --- |
| `0` (default) | Forwarded headers are ignored outright. A directly-reached install receives none in legitimate traffic, so any that arrive were written by the caller |
| `1` | The last entry in the chain, which your reverse proxy appended and the caller could not have written. `X-Real-IP` is honoured when a proxy sets that instead |
| `n` | The nth entry counted from the right |

Spoofed entries are prepended, so padding the header only lengthens the chain
and never moves the trusted entry. A chain **shorter** than configured is
treated as untrusted rather than falling back to the leftmost entry: a
misconfiguration fails closed, because failing open is how the original bug
would return.

**The trade-off, stated plainly.** With nothing trustworthy to key on — the
default — every caller shares one counter per email address. That is
account-level throttling: it genuinely stops password grinding, and it also
means somebody who can reach your sign-in page can hold one account in backoff
by attempting it. The window is bounded by the same schedule as any other
lockout, the message still says nothing about whether the address has an account
behind it, and setting `TRUSTED_PROXY_HOPS` behind a real proxy restores
per-client granularity and removes the lockout entirely. The previous behaviour
had no such lockout and no such protection, which is the trade being made.

**What it still does not do.** Counters live in the process, so they reset when
the container restarts and each replica keeps its own — single-container is the
intended shape. Volumetric defence belongs at the proxy. None of this is a
substitute for a strong password or for keeping the instance off the open
internet.

## What the app never does

- No telemetry, no analytics, no crash reporting. `NEXT_TELEMETRY_DISABLED=1`
  is set in the image.
- **Four ways out, all of them yours to open.** Assisted reading and address
  lookup are both off until switched on and configured, and neither sends
  anything except when you ask it to. Reminder delivery is the one that acts on
  its own, hourly — and only to channels you added yourself, so a fresh install
  has nowhere to send and sends nothing. What a reminder carries is written out
  under [What a reminder sends](#what-a-reminder-sends). The calendar
  subscription is the fourth and the odd one: it is the only route where
  something outside *pulls* rather than this app pushing, so it keeps working on
  a schedule you do not control until you turn it off. It does not exist until
  you create an address, and what it can retrieve is bounded by a permanently
  closed privacy lock — [the calendar
  subscription](#the-calendar-subscription).
- No third-party fonts, scripts or asset CDNs at runtime. The holiday card label fonts are bundled and served by the app, never fetched from a font service.
