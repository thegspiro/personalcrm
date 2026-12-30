# Write surface: server actions

There is no REST API. Every mutation is a Next.js **server action** in
`src/server/actions/`. Route handlers exist only where something outside the
app has to make the request: the container healthcheck, the avatar read, and
the calendar subscription.

Contact birthdays are updated by `updateContactBirthday`. It validates a
partial date (including `MONTH_DAY`), scopes the contact by owner, and applies
the live privacy-lock filter before writing `Contact.birthDate`; it never
creates an `ImportantDate` shadow row.

## The contract

Every action returns `ActionResult` from
[`actions/helpers.ts`](../src/server/actions/helpers.ts):

```ts
interface ActionResult<T = void> {
  ok: boolean;
  error?: string;                        // form-level message
  fieldErrors?: Record<string, string>;  // keyed by input name
  data?: T;
}
```

and follows the same five steps:

1. `await owner()` → `{ ownerId, timezone }` (redirects when signed out).
2. Parse `FormData` with the typed helpers — `str`, `num`, `bool`, `strList`,
   `instant`, `partialDate`, `plainDate`.
3. Validate with Zod; `invalid(err)` maps issues onto `fieldErrors`.
4. Write — in `prisma.$transaction` whenever more than one table is touched.
5. Re-derive denormalised state, `revalidatePath`, return.

**A server action is a public POST endpoint.** Three consequences the code
enforces rather than documents:

- Every value is re-validated server-side. The browser is not a validator.
- Every dating write re-checks the privacy lock instead of trusting that the
  page was gated.
- Every query is scoped by `ownerId`, or by a parent that is. The exception is
  the handful of actions that write installation-wide settings and reference
  data — `geo-settings.ts`, `ai-settings.ts`, `postal-codes.ts` — where there is
  no owner to scope to. Those are gated on `isAdmin()` instead, which is a
  stronger check, not a waived one.

## Reference

### Auth — `actions/auth.ts`

| Action | Notes |
| --- | --- |
| `loginAction` | Failures are indistinguishable between an unknown email and a wrong password. Throttled per address-and-client pair *before* the password is checked, and synchronously, so a burst cannot slip through between the read and the write; an unknown address is counted too and cannot be told apart by whether it backs off — see [privacy.md](privacy.md#sign-in-throttling) |
| `setupAction` | First-run wizard; the first account becomes `ADMIN`, a label nothing checks yet. Hands off to `/welcome` |
| `signupAction` | Refused when `DISABLE_SIGNUP=true` |
| `logoutAction` | Deletes the session row and clears the cookie |

### Account — `actions/account.ts`

All mutations derive the account from the authenticated session; no caller may
choose an owner. `updateDisplayName` changes the navigation/profile label.
`updateEmail` uses registration's trim-and-lowercase normalization, requires the
current password, and relies on the database uniqueness constraint; like
`changePassword` its write is conditional on the row still carrying the hash it
confirmed, so a request in flight on a session a password change has just
revoked cannot still move the sign-in address. Password
changes reuse the signup strength and bcrypt helpers, preserve the current
session, revoke every other session, and clear `privacyUnlockedAt` and the
label page's `reauthenticatedAt` on the preserved session — which is also re-keyed, so copies of its cookie stop
resolving. The write is conditional on the row still carrying the hash that was
just confirmed, so of two changes racing only one applies: written blindly, the
loser's session sweep ended the winner's newly issued session and left the
account with none. `secureSessionsAfterPasswordChange` returns the callback that writes
the new cookie, and `changePassword` invokes it after the transaction commits;
writing it inside would leave the browser holding a token a rollback removed. Individual and bulk revocation predicates include `userId`
and explicitly exclude the current token hash.

### Export and import — `actions/export.ts`, `actions/import.ts`

| Action | Notes |
| --- | --- |
| `previewImport` | Reads a `.vcf` or `.csv` and says what would happen. Writes nothing. Flags rows that match somebody already here, and rows that repeat within the file itself |
| `commitImport` | Writes the confirmed rows. Parses the file **again** rather than trusting what the browser sends back — the client chooses which rows, never what is in them, so nothing absent from the file can be written by a crafted request. Imported contacts are never private; activity columns are seeded through `contact-activity.ts` rather than written directly |
| `exportAccount` | Returns the file rather than serving one. There is no route handler for it by design — a download the signed-in browser can assemble itself does not need one, and doing it this way keeps the export out of the service worker's fetch handling. Refuses outright while the privacy lock is closed over an account that holds anything private: every read here filters those rows, so an export built the same way would be a file that claims to be everything and silently is not |
| `mergeDuplicate` | Folds one contact into another, permanently. Lock-gated. Takes a **side** per field, never a value — the server reads the answer off the record that was chosen, so a crafted request can at worst pick the other person's real answer. A date's precision travels with the date (invariant 8). Holiday card memberships move to the survivor |
| `dismissDuplicate` | Records that two people are not the same, so the scan stops offering them. Lock-gated |
| `startTwoFactorEnrolment` | Confirms the account password, then returns the key to show once. Refuses while a confirmed factor exists — re-enrolling is disabling and enrolling again, said explicitly |
| `confirmTwoFactorEnrolment` | Proves the authenticator holds the same secret and returns the recovery codes. Until this succeeds nothing gates a sign-in |
| `regenerateTwoFactorRecoveryCodes` | Password-confirmed. Replaces every code already issued |
| `turnOffTwoFactor` | Password-confirmed. Deletes the secret and every recovery code, and ends every other session |
| `verifyTwoFactorAction` | The second sign-in step. Takes an authenticator code or a recovery code — the person cannot be asked which they hold without telling an attacker which to try. Throttled on the same counter as the password |
| `regenerateCalendarFeed` | Creates the subscription, or replaces the existing one — the same action, because one account has one address and replacing it *is* how you revoke it. Lock-gated |
| `disableCalendarFeed` | Deletes the subscription; the address stops resolving immediately. Lock-gated |


### Contacts — `actions/contacts.ts`

`createContact`, `updateContact`, `updateContactBirthday`, `patchContact`,
`snoozeContact`, `setPartner`, `deleteContact`, `setContactArchived`,
`searchPeople`.

`searchPeople` reads only. It is the People page's search, offered in the list
beside a person: same fields, same privacy filter, input cut at 100 characters
and at most 30 rows back, with the uncapped total beside them.

`setPartner` recomputes the contact's activity in the same transaction. A
partner's `nextTouchAt` is always null; `cadenceDays` is kept, so unmarking
them brings their old reminder back.

`patchContact` writes `cadenceDays`, `isFavorite`, `isArchived` and `summary`,
and refuses the whole edit when it carries anything else. The list is checked at
runtime: the argument arrives from the network, where its type means nothing.

`deleteContact` also deletes every interaction that names this person and nobody
else. Anything another person took part in or is mentioned in stays, with its
custom field values. It sweeps the `CustomFieldValue` rows of everything that
goes explicitly — `entityId` is not a foreign key, so nothing cascades. In the same transaction it
reads which holiday cards the person is on, deletes them, and then removes any
card recipient left with no one on it (`removeMemberlessRecipients`), with its
cards in every year. That sweep takes no privacy scope on purpose: counting
members through a closed lock would read a recipient whose only remaining
person is private as empty and delete it.

`createContact` and `updateContact` accept an `avatar` file and `updateContact`
a `removeAvatar` flag. The bytes are checked for being a whole JPEG, PNG or WebP
and written under a server-generated name *before* the transaction, so a failed
save removes the new file rather than leaving a row pointing at nothing; the
previous file is removed only after the row points elsewhere. `deleteContact`
unlinks the file after the row is gone. An avatar-bearing contact that is
private is refused while the lock is closed, before any byte is written.

### Interactions — `actions/interactions.ts`

`createInteraction`, `updateInteraction`, `deleteInteraction`,
`loadInteractionForEdit`, `loadAssociateMentionOptions`.

All three writes run `contact-activity` recomputation for every participant, so
backdating and deletion cannot corrupt a cadence. `updateInteraction` recomputes
for the people it *removed* as well as the ones it kept — a contact dropped from
an interaction must not keep a last-contact date from a meeting they were not at.

`occurredAt` arrives as the picker sends it — a wall clock with no zone,
`2026-12-03T19:30` — and `instant` (`actions/helpers.ts`) reads it in the
account's timezone, never the server's; the same holds for the date log and for
logging a plan as done. A value carrying its own offset is taken as that
instant. `DateTimeField` shows its value in the same zone, from
`AccountTimezoneProvider` in the app shell, so an edit form saved untouched
leaves the time where it was.

Both writes read an optional `endsOn` (`YYYY-MM-DD`) through `resolveEndsOn`
(`src/lib/interaction-span.ts`), as do `createDateEntry`, `updateDateEntry` and
`confirmQuickAdd`. Blank is no end, and so is an end on the start day; an
unreadable one, one before the start, or one more than 366 days after it is
**refused** rather than dropped, because it moves a reminder. On the two update
actions a form that does not carry the field at all keeps the stored end, and
one that sends it blank removes it — unlike `durationMinutes`, which an absent
field clears. The kept end is still checked against the start being saved.

Both `updateInteraction` and `loadInteractionForEdit` filter through
`interactionPrivacyWhere`, so an id hidden behind a closed lock can be neither
read back into a form nor written to by guessing at it. `typeId` is checked
against the account's own taxonomy on the way in — the column is a plain foreign
key, so an unchecked id from another account would otherwise be accepted.

`loadInteractionForEdit` is a read behind `"use server"`, called when the edit
sheet opens rather than embedded in the timeline payload: a feed of a hundred
rows should not ship a hundred contact pickers to the browser. It returns
participants who are archived or currently hidden alongside the picker's own
list, because a person missing from the form would be silently dropped on save.

`createInteraction` and `updateInteraction` also read `associateMentions`: a
JSON array of "they talked about…" lines, each an existing associate or a new
name, who told you, and the news. It is parsed with a schema and bounded to 20
lines, and each line is checked before anything is written — the source must
be a participant and visible, an existing associate must be visible, not
promoted, and in the source's life. Each becomes an `UPDATE` note dated to the
conversation's day in the owner's timezone, heard from that participant and
pointing back at the interaction; a new name becomes an associate in the
source's life. They are written inside the interaction's own `transact`, so a
refused line leaves no half-logged conversation, and each existing associate
is locked unpromoted first — the lock `promoteAssociate` takes — so one
promoted in between is refused rather than given a note after its notes were
copied. On an edit the lines only add: notes already written are corrected on
the associate's page. `loadInteractionForEdit` returns them, privacy-filtered,
for the sheet to show.

`loadAssociateMentionOptions` is the picker's read: the visible, unpromoted
associates in each visible participant's life.

`deleteInteraction` (and `deleteDateEntry`, which deletes through the
interaction) first deletes the associate notes heard in a conversation the
lock would withhold — marked private, or with a private participant or
mention. Their link to the conversation is `SET NULL`, so an ordinary deleted
conversation leaves its notes; a withheld one's notes would otherwise be left
with nothing hiding them.

### Everything hanging off a contact — `actions/details.ts`

| Group | Actions |
| --- | --- |
| Contact methods | `createContactMethod`, `updateContactMethod`, `deleteContactMethod`, `setPrimaryContactMethod`, `moveContactMethod` |
| Addresses | `createAddress`, `updateAddress`, `deleteAddress` |
| Facts | `createFact`, `updateFact`, `deleteFact` |
| Important dates | `createImportantDate`, `updateImportantDate`, `deleteImportantDate` |
| Significant moments (`LifeEvent`) | `createLifeEvent`, `updateLifeEvent`, `deleteLifeEvent` |
| Going on in their life (`Happening`) | `createHappening`, `updateHappening`, `acknowledgeHappening`, `deleteHappening` |
| Ideas | `createIdea`, `updateIdea`, `setIdeaStatus`, `deleteIdea` |
| People in their life (`Associate`) | `createAssociate`, `updateAssociate`, `updateAssociateDetails`, `linkAssociate`, `updateAssociateLink`, `unlinkAssociate`, `mergeAssociates`, `promoteAssociate`, `deleteAssociate` |
| What you know about them (`AssociateNote`) | `createAssociateNote`, `updateAssociateNote`, `deleteAssociateNote` |
| Plans | `createPlan`, `updatePlan`, `schedulePlan`, `completePlan`, `setPlanStatus`, `setPlanChecklistItem`, `deletePlan` |
| Tasks | `createTask`, `updateTask`, `setTaskDone`, `deleteTask` |
| Gifts | `createGift`, `updateGift`, `setGiftStatus`, `deleteGift` |
| Debts | `createDebt`, `updateDebt`, `settleDebt`, `deleteDebt` |
| Dietary needs | `createDietaryNeed`, `updateDietaryNeed`, `deleteDietaryNeed`, `updateAllergyStatus` |
| Relationships | `createRelationship`, `updateRelationship`, `deleteRelationship` |

`createAssociate` either writes a new associate or, given `associateId`, links
one already noted through another contact — which is what keeps one colleague
shared by two friends one row. An optional first note goes on as a detail heard
from the contact whose page it was written on. `updateAssociate` reads the name
and privacy marker from the form, and the wording of one link when it carries a
`contactId`; `updateAssociateLink` changes only the wording, for the
associate's own page, where a form about one link does not carry the name and
would otherwise clear it. `updateAssociateDetails` replaces the job, birthday,
place, phone and the rest as one form, and is separate for the same reason: the
forms that correct a name do not carry them. `unlinkAssociate` deletes the associate with its last
link. A note's `heardFromContactId` must be a visible contact the associate is
linked to — except that an edit may keep the source it already has.

Every write that adds to an associate first takes its row lock through
`lockUnpromoted`, the same lock `promoteAssociate` takes: a note saved in one
tab while another promotes either lands first and is copied, or waits and is
refused, rather than landing on the entry after the copy.

`promoteAssociate` is the one action here that creates a `Contact`. It runs
in a transaction that creates the person with the entry's details in the
profile's own fields (the phone and email as `ContactMethod` rows, filed under
the `mobile` and `email` terms, or untyped if the account deleted them), claims
the entry, copies every note
onto the person as a fact (each still saying who it was heard from, private
where its source is), and writes both halves of the reciprocal `Relationship`
to the contact named by `contactId` — or to the only visible link, when there
is one — sharing `writeRelationshipPair` with
`createRelationship` so the second half cannot go missing on one path and not
the other.

The claim is a compare-and-set on `promotedContactId: null` rather than a
read-then-write. A second submission — two tabs, or a retried request, neither
of which a disabled button catches — blocks on the first writer's row lock and
then loses, and the action answers with the contact that already exists rather
than an error, because a stale tab should land on the person, not on a red
toast.

**Losing that race looks different on different servers, and both have to be
handled.** MariaDB 10 reports nought rows matched, so the claim throws and
rolls its own half-built person away. MariaDB 11 refuses the write outright
with 1020 (`ER_CHECKREAD`, "Record has changed since last read") and never
returns a count at all. `isConcurrentRowChange` (`src/lib/db-errors.ts`)
recognises the second; both then re-read the row and let its committed state
decide the answer, rather than either branch guessing who won. Once the pointer is
set the entry refuses every edit and addition — renaming, linking, and adding
or correcting a note: it is a record of what was written before the profile
existed, and the profile is where that person is edited now. Deleting a note,
a link or the entry is still allowed, and takes nothing about the created
person with it.

The new person inherits privacy from both the entry and the contact the
relationship is written to, so promoting a note from behind the lock does not
publish the name.

`ContactMethod` and `Address` carry no `ownerId` of their own, so these are the
actions where the ownership check is indirect: each looks its row up through
`contact: { ownerId, ...contactPrivacyWhere(scope) }`. Passing an id alone
would be a way back into a private contact's phone number using an id
remembered from an unlocked session.

The happening actions each write inside a `$transaction` with
`syncFollowUpTask`, because the "ask how it went" reminder is an ordinary
`Task`: creating, re-dating or standing one down has to land with the dates it
was derived from, or an edit leaves a task asking about a trip that no longer
exists. They revalidate `/tasks` as well as the profile whenever one was
touched. `acknowledgeHappening` only stamps `acknowledgedAt` — it is what
dismisses a finished happening from the dashboard, and it destroys nothing.

An *incomplete* follow-up is deleted when the box is cleared or the happening
removed. A *completed* one always survives: it records that you did ask.

`setPrimaryContactMethod` is separate from `updateContactMethod` on purpose. As
a checkbox it would be written on every save, so ticking it on a second row
leaves two rows claiming to be primary and the header silently picks whichever
sorts first; as its own action it clears the others in the same transaction.

Life-event ranges compare the possible interval represented by each partial
date. The create and update actions reject only ranges that are definitively
inverted and return the problem against `endDate`; overlapping fuzzy dates
remain valid.

`createRelationship` writes **both** reciprocal rows under one `pairId`;
`updateRelationship` re-types both and keeps the `pairId`; `deleteRelationship`
removes both. `settleDebt` records a date rather than deleting the row; it is
given a moment and stores the day that moment falls on for the account.

Plan create and update parse the checklist as JSON and validate at most 25
items, each with a bounded id and non-empty, 191-character text. Checklist
completion is changed only by a submitted user edit. It is stored on the owned
`Plan`, so the existing owner lookup and contact-inherited privacy query also
scope the checklist. `plannedFor` remains a calendar date parsed by
`plainDate`; no server-timezone conversion is involved. The optional
`plannedStartTime` and `plannedDurationMinutes` are read by `parsePlanMinute`
and `parsePlanDuration`, which refuse anything they cannot read rather than
coercing it — filing a plan at midnight because the form sent "half seven"
would put it at a time nobody chose. A day that is present but unreadable is
refused for the same reason: `plainDate` answers `undefined` to both that and an
empty field, and folding the two together saved a malformed date as a plan with
no date at all and reported success.

A time arriving without a day is dropped rather than refused, so clearing the
day does not become an error to understand. A **duration** without a day is
kept: how long a thing takes belongs to the thing, not to the day picked for it,
so "the observatory takes most of an evening" survives on a plan nobody has
scheduled. Only the start minute needs a day to hang on, and it is stored as a
local wall-clock reading against that day, never converted to an instant here.

`schedulePlan` pencils a plan in and is the one place a plan changes hands —
only ever from nobody to somebody. `updatePlan` still never moves a plan between
people, and a plan saved against nobody is a shared library that `listPlans`
offers on everyone's page, so scheduling one *with* a person copies it by
default and leaves the original open for next time; the copy takes a fresh,
unticked checklist, because inherited ticks would claim a booking nobody made.
`keepInList` chooses, and only has a say when the plan is unattached.

The write is a compare-and-set on both the status *and* the contact, not just an
update after the read: several awaits separate the two, and on status alone a
second stale form would overwrite the person the first one attached and still
report success. The reminder policy is pinned in that predicate too, but only
when the submission means to write one — it is the single field a second tab can
change without touching the day, the time or the person, so nothing else in the
claim catches it. It is deliberately not folded into `planAsRead`:
`completePlan` never writes the policy, and pinning it there would refuse a
completion over a change that cannot affect what completion records. The copy re-checks both of the plan's foreign keys against the
owner before taking them — `ownedPlanRefs`.

Both the plan form and the schedule sheet carry the reminder control, and
`planReminderPatch` puts two gates in front of it.

**Presence.** A submission without a `reminderMode` field leaves the stored
policy exactly as it was. Read by value instead, every save from a form that
does not ask about reminders would land as "no reminders" and switch them off.

**Change.** A submission *with* the control still writes nothing unless the
value differs from the one the form was rendered with, which the form reports in
a hidden `reminderPolicyWas`. Presence cannot do this on its own: the schedule
sheet always submits its select, so a sheet drawn before another tab switched a
reminder on would post its own stale "no reminders" over the newer choice.
Comparing against `Plan` as read in the action does not catch it either — by
then the row already holds the newer value, so it would be comparing that value
with itself. The comparison is semantic, so null and the empty list count as the
same answer (`samePlanReminderPolicy`) and re-submitting one over the other is
not a change.

It skips rather than refuses, deliberately. The sheet's job is the day, the time
and the person; rejecting the whole arrangement over a preference the user never
touched would be the worse answer.

The scheduling copy path inherits the original's policy when this submission
names none, the same rule it already applies to the duration. All three writers
report an unreadable offset with the same message rather than folding it into
`planFields`' generic one, which names none of the fields it can fail on.
Offsets go through `parseReminderDays` unchanged; what differs is the reading of
null, which for a plan means no reminders rather than the account default —
`effectivePlanReminderDays` and `planReminderPolicyLabel` are the plan-side
pair, and `effectiveReminderDays` / `reminderPolicyLabel` stay correct for
important dates.

`completePlan` refuses outright on a plan that is already `DONE` or `ARCHIVED`.
Both of its claims carry the status, but the shared-idea path has no claim — it
never writes to the original — so that precondition is what stops a stale form
or a direct POST filing a second evening from a closed idea. All three write
paths name the contact they read as well as the status, including the
nobody-attached one: a request attaching the row in between would otherwise have
*their* plan marked done with no interaction and no cadence recomputed. The two
that write to the plan itself also name the day and start time they read, since
`occurredAt` is derived from those — a reschedule for the same person changes
neither status nor contact, so on those alone the evening would be filed on the
old day and the newly arranged one marked done before it happened. The shared
path claims the source with an `UPDATE` rather than re-reading it, before either
record is created: it leaves the row in circulation so there is no status to
consume, and a read under REPEATABLE READ takes no lock, but an `UPDATE` locks
every row it matches even when the value it writes is the one already there, and
its row count is the refusal. A `PLANNED` idea is released back to the list by
that same statement. An unreadable `occurredAt` is refused rather than falling
through to the scheduled time, the way `planFields` already refuses a malformed
day, and scheduling writes `plannedDurationMinutes` only when the form carried
one — the sheet has no duration control, so writing back what was read would
undo an edit to the one field the claim does not watch. What each predicate expects lives in one `planAsRead` fragment rather
than being restated at each site, because restating it is how four of these
paths each ended up missing a different field.

`updatePlan` refuses a plan that is already `DONE` or `ARCHIVED`. Closed plans
were unreachable while nothing rendered them; the Done view reaches them, and
`completePlan` has by then copied the title, the venue and the occurrence time
into an `Interaction` — so an edit afterwards leaves the history saying one
thing and the plan another. Ownership and the lock are checked first and the
status only after, so a plan that is not yours still answers "Not found."
rather than being confirmed to exist by a more specific refusal.

It also no longer writes the checklist unconditionally. The row's tickboxes made
that column a two-writer field, and `updatePlan` posts the whole array, so an
editor drawn before a tick would put the pre-tick list straight back;
`setPlanChecklistItem`'s row lock serialises ticks against each other and this
write never joins it. The form reports what it was drawn with in a hidden
`checklistWas` — the same device as `reminderPolicyWas` — and
`planChecklistPatch` separates three cases: a list the user left alone is
skipped, so a tick that landed meanwhile survives; an edited list is written
when nothing moved underneath it; and an edited list whose stored value *has*
moved is refused, because skipping would drop a real edit and writing would drop
a real tick. A submission carrying no `checklistWas` writes as it always did, so
`createPlan` and any older form are unaffected.

`setPlanChecklistItem` ticks one preparation item off from the plan's own row.
It is positional rather than a `FormData` action because it is a checkbox and
not a form, and `updatePlan` cannot stand in: that rewrites every field the form
carries, so driving it from a tickbox would post a form nobody filled in.

It locks before it reads. The checklist is one JSON column, so a tick is a read,
an edit and a write — and a plain read inside a transaction is a non-locking
snapshot read under MariaDB's default isolation, which is how two ticks landing
together lose one of each other. `SELECT … FOR UPDATE` is a current read that
waits for a tab still writing, the same tool `promoteAssociate` uses before it
decides a privacy flag. The `checklist` value itself is then read back through
the client rather than pulled out of that raw statement: a JSON column comes
back from a raw query as whatever the driver decided, and a string reaching
`readPlanChecklist` would parse as empty and take the whole list with it.

The item is addressed by id, never by index — two tabs can hold lists of
different lengths, and an index would tick whatever had moved into that
position. An id that is no longer there is refused rather than written back from
the caller's stale copy. Closed plans are refused outright, by the same
`PLAN_STILL_OPEN` predicate `completePlan` uses, because the Done view now puts
those rows on screen.

All three arguments are type-checked at runtime rather than trusted from the
signature. `completed` is the one that matters: a non-boolean written into the
JSON column makes `readPlanChecklist` reject the *whole* array on the next read,
so a single crafted call would empty a checklist everywhere it is shown. The
rewritten list is parsed back through `planChecklistSchema` before it is
written, so no write from here can be the one that produces a list the reader
will not accept.

`completePlan` records what a plan became. `setPlanStatus(id, "DONE")` closes a
plan and *clears* `usedInInteractionId` — right for undoing a mistake, wrong for
actually doing the thing — and until now only `createDateEntry` ever pointed a
plan at an interaction, so a hike with a friend ended as a status and nothing
else. It writes a plain `Interaction` through
`closePlanAsInteraction` (`src/server/services/plans.ts`, shared with
`createDateEntry` so the scoping cannot drift), takes `occurredAt` from the day
and time already on the row when the form does not override it, and runs
`recomputeContactActivity` rather than assigning the date it just wrote.

Finishing a shared idea *with somebody* copies it, the same way scheduling one
does: `listPlans` offers a contact-less plan on everyone's page, so closing the
shared row because one evening happened would take it off every other person's
list. The copy is the evening; the original stays open. `createDateEntry` still
consumes in that case — pre-existing behaviour, deliberately left alone. The
A shared idea scheduled through "Nobody yet" stays unattached and `PLANNED`, so
once that evening has happened with somebody the original is handed back to the
list: `OPEN`, with the day and start time cleared and the duration kept, claimed
on the day that was read so a re-scheduling in between keeps its newer one. The
day is not lost — the copy carries it, along with what it became. Leaving it
would present a spent arrangement as an outstanding one on every person's list.

The copy path has no row to claim, so the copy instead carries a `completionKey` —
`<sourcePlanId>:<contactId>:<local day>`, unique per owner — and a replayed POST
or a second tab collides on it rather than filing the evening twice. The key is
derived on the server, not minted by the browser: a client token would stop only
a literal replay, because two tabs would mint two of them. Its day is the one
the completion is being recorded on, or the one the form named — never
`occurredAt`, which folds in the plan's own schedule that this same request then
clears, so a replay would work out a different day and miss the index
altogether. Nothing the completion changes may be read into its key. The violation is
caught *outside* `transact`, on a transaction the database has already rolled
back — catching it inside and carrying on is the trap invariant 9 describes.

Both of the plan's pointers — `locationId` and `categoryId` — are re-checked
against the owner by `ownedPlanRefs` before either is copied into the
interaction or the copy. `Interaction.place`, `Plan.place` and `Plan.category`
are all keyed on the target id alone rather than on `(ownerId, id)`, because
`SET NULL` needs every column of the key nullable and `ownerId` is not, so a
restored or imported row can point at another account's `Location` or
`TaxonomyTerm`. `listPlans` loads both with no owner predicate, so the other
account's label, colour and coordinates would surface here, and their delete
would reach through. The free-text venue name is kept either way; only the
foreign keys are dropped.

It never writes a `DateEntry`, even for someone romantic: plans are deliberately
not behind the privacy lock and a `DateEntry` is, so writing one from here would
be a way round the lock. Logging a date properly stays the date log's "From a
saved idea", which is guarded. A plan with nobody attached and nobody named just
closes — an interaction with no participants would sit in the timeline belonging
to no one.

Important-date and life-event updates and deletes also filter through their
contact's privacy marker. The timeline exposes these controls, so an id retained
from an unlocked view must become unreachable when that contact is locked.

**An `update*` writes the whole form.** These are `PUT`s, not `PATCH`es: an
absent field is stored as absent, not left alone. A form that offers a field
when adding and not when editing therefore clears it on the first correction,
which is why the add and edit forms for each entry are rendered from one shared
field-set component rather than written twice. An empty Important-date reminder
policy is explicitly stored as database null so it returns to the account
default rather than retaining a previous per-date override. The three deliberate
exceptions each keep a state change out of a text correction: `updateGift` falls back to
the stored status, `updateDebt` never touches `settledOn`, and `updateTask`
never touches `completedAt`.

`setGiftStatus` is what the one-tap Bought and Given buttons call. It writes the
status and, when a gift is given with no day recorded, today in the account's
timezone; nothing else on the row is sent, so a tap cannot overwrite a
correction made in another tab. Its optional third argument puts back the day a
gift had before, which is how the button's Undo works.

**The privacy marker is not freely writable.** `updateFact` and `updateDebt`
scope their lookup through the privacy where-fragment, so a private row is out
of reach while the lock is closed rather than merely hidden, and they refuse a
change to `isPrivate` unless the lock is open — hiding a row from a session
that could not then reach it is exactly what `setPrivate` refuses for the same
reason. `updateDateEntry` may write it freely because the dating guard has
already established the lock is open.

### Family — `actions/family.ts`

`createHousehold`, `updateHousehold`, `deleteHousehold`, `addHouseholdMember`,
`removeHouseholdMember`, `acceptSuggestion`, `dismissSuggestion`,
`endRelationshipLink`.

Suggestions are never written without a press. `endRelationshipLink` re-types
both halves to their `former` counterparts; it never deletes. `updateHousehold`
is reached from the rename control on each household card on `/family`; it
rejects a name already taken by another household of the same owner, which is
what the `@@unique([ownerId, name])` constraint would otherwise surface as a
raw database error.

Linking two relatives from `/family` goes through `createRelationship` in
`actions/details.ts` — the same action the contact page uses — rather than a
second write path, so both halves of a pair are still written together.

### Dating — `actions/dating.ts`

`upsertRomanticProfile`, `setDatingStage`, `endRelationship`, `markAsRomantic`,
`convertToFriend`, `createDateEntry`, `updateDateEntry`, `deleteDateEntry`,
`createFlag`, `updateFlag`, `deleteFlag`.

Every one re-checks the lock. `createDateEntry` writes an `Interaction` **and**
a `DateEntry`, recomputes activity from full history, and renumbers `sequence`
so a date remembered late slots in where it happened. `deleteDateEntry` goes
through the `Interaction` so the pair cannot be left half-removed, and
recomputes activity for everyone on that interaction — read before the delete,
since the participant rows cascade with it — as `updateDateEntry` does.
All three keep the profile's `firstDateOn` in step with the log
(`services/first-date.ts`), as do `updateInteraction` and `deleteInteraction`
for an entry that is a date. It moves only when it was empty, when it was the
day the log had given, or when something earlier is logged: a first date typed
by hand stands.
Create and update validate and persist the nullable `wouldDoAgain` and
`nextTimeNotes` retrospective fields. Saved-plan preparation notes are shown as
context and are never silently copied into that private retrospective.
A `planId` on `createDateEntry` is claimed before anything is written
(`claimPlanForDate`), so a second tab or a replayed POST is refused with "already
finished" instead of logging the evening twice. Where the dating layer is on
screen, ticking off a plan that names someone opens this action's short form, so
it becomes a date; everywhere else, `/ideas` included, `completePlan` still files
a hangout. `completePlan` takes an optional `isPrivate`, so saving as a hangout
from that form keeps the choice to hide it.
`markAsRomantic` and `convertToFriend` are mirrors, and each sets nothing but
the one flag the pipeline reads: `convertToFriend` clears `isRomantic` and keeps
the profile, dates, flags and notes, and `markAsRomantic` sets it again without
creating a profile, so someone put back gets the history they already had.
`markAsRomantic` lives here rather than reusing `patchContact`, which checks
ownership only — right for a favourite, wrong for the flag that decides whether
a page renders someone's private notes. `updateFlag` can re-type a flag between green, red and dealbreaker: a
second look often moves one, and re-typing keeps the wording and the day you
first noticed it rather than starting over.

### Quick add — `actions/quick-add.ts`

| Action | Notes |
| --- | --- |
| `interpretQuickAdd` | Parses a line **locally**; optionally asks a model when assistance is on and no named contact is private. Returns a proposal, writes nothing. A range of days ("3-10 Dec", "Friday to Sunday") is proposed as a start and an end; a range of hours is one day. The range is only ever the local reading — the model is asked for one day, and an end is dropped when the model disagrees about the start |
| `confirmQuickAdd` | Writes what you approved, through the same activity machinery as any other log |
| `searchPalette` | ⌘K search, through the same privacy filter as every other read |

A name two contacts share is never guessed: both candidates are surfaced and
saving is blocked until you pick.

The venue is read the same way. `interpretQuickAdd` matches the line against the
account's own places — filtered by the predicate the Places directory uses, since
where you have been is itself a disclosure — and otherwise proposes one from an
"at ..." cue. `confirmQuickAdd` resolves it from the **confirmed text**, never
from a posted id: `resolveLocation` get-or-creates on `(ownerId,
normalizedName)`, which is owner-scoped by construction, so neither a forged form
nor an assisted reading can point an interaction at somebody else's row.

The place picker beside every "Where" box follows the same rule, and for the
same reason. It writes the chosen place's **name** into the box and posts
nothing of its own — no hidden `locationId`. Since `normalizedName` is unique
per owner, the name already identifies the row, so an id would buy no precision
while giving a forged form something to smuggle in. Picking a place and typing
its name are therefore the same write, which is why none of the six
`resolveLocation` call sites changed when the picker was added. Its feed,
`listPlaceSuggestions`, is a sibling of `listLocationOptions` rather than a
replacement: the latter is the parser's vocabulary and is deliberately uncapped,
because past a cap a known venue silently stops being recognised and part of its
name gets offered as a person instead.

`updateLifeEvent` changes who shares the event only when the form says it asked,
with a `participantsPresent` field or at least one `contactIds`. The timeline's
editor has no picker, and its silence used to be read as "nobody".

`createLifeEvent` and `updateLifeEvent` resolve a place the same way, and both
run through `transact` for it. They pass no `LocationDetails` — a significant
moment carries no city or address, so it cannot overwrite what a place already
knows.

### Places — `actions/locations.ts`

| Action | Notes |
| --- | --- |
| `updateLocation` | The practical fields: address, city, region, country, phone, link, notes. Also renames, recomputing `normalizedName` |
| `applyLocationLookup` | Writes what an address lookup found, including the OSM reference. The only writer of `osmType`/`osmId`/`latitude`/`longitude` |
| `lookupLocationAddress` | Asks the configured endpoint for candidates. **Writes nothing** — the user picks, then `applyLocationLookup` writes |
| `setLocationArchived` | Sets the flag. Nothing is deleted and no label is rewritten |

Each of these looks the place up through `locationVisibleWhere` rather than by
`{ id, ownerId }`. Scoping by owner alone would let a locked session edit a place
known only through a hidden interaction — and the difference between "not found"
and a field error is itself enough to confirm one exists, so both answers are the
same sentence.

A rename onto a name already in use is **refused**, never merged: two real venues
can be spelled alike, and folding one into the other would take a history with it.

While the lock is closed, both a rename and a change to a place's alternate
names are refused outright — every one, not only the ones that collide. Asking
whether a name is taken is asking whether a hidden place answers to it, and the
refusal itself was the answer. `updateLocation` compares the submitted aliases
with the stored ones so only a *change* is held back: every other field stays
editable, and a save that resubmits the aliases it was rendered with goes
through.

A lookup is reached from an explicit button, or — where an administrator has
separately switched it on and the endpoint permits it — after a pause in typing.
Never on a page load: the query a form would send is a join of the fields it is
showing, so an already-filled address would otherwise go out on open;
`shouldSuggest` in `src/lib/typeahead.ts` is what refuses that. The `interactive`
flag the browser posts is a claim, not a grant — `searchPlaces` re-checks it
against the stored setting. See [privacy.md](privacy.md) for what is sent.

The gate itself — the toggle check, the dynamic `import()` of the optional
directory, and turning every failure into a sentence rather than an error page —
lives once in `src/server/geo/lookup.ts` (`searchPlaces`). All three callers use
it, so they cannot drift into three different failure stories.

`lookupContactAddress` (in `actions/details.ts`) is the same lookup for a
person's home. It is **refused outright for a private contact** — the promise the
assisted-reading layer already makes, applied here because a home address
identifies somebody more precisely than a name does. Their coordinates are typed
by hand instead, which is why the form offers the fields directly. For everyone
else only the address is sent: the lines, the city, the region, the country.
Never the label, never the notes, never the person's name.

`placeUnplaced` (in `actions/bulk-place.ts`) is the same lookup applied to
everything at once: a bounded batch of **ten rows**, returning a cursor the
browser passes back until there is nothing left. No queue, no job table, no
background worker — the loop lives in the settings panel, so closing the tab
stops it and pressing the button again resumes.

Three rules make it safe to run unattended. It is **refused outright against the
public OpenStreetMap service** (`isRateLimited`), whose usage policy asks
applications not to geocode in bulk against hardware the foundation runs on
donations. It writes **only an unambiguous match** — anything other than exactly
one candidate is left for a person, because nobody is present to choose and a
pin in the wrong city looks answered when it is not. And it selects **only rows
with no coordinates**, re-checking that in the `updateMany` where-clause, so a
row placed by hand in another tab is never overwritten by a machine's guess.
Private contacts are excluded by the query that feeds it, not filtered
afterwards, and places go through `locationVisibleWhere` for the same reason —
one known only through a private interaction is neither counted nor sent while
the lock is closed.

"Exactly one candidate" is necessary but not sufficient: a geocoder handed a
half-written address returns a single fallback, often the wrong locality
entirely. Where the row already names a city, the candidate has to agree — a
comparison of facts already held rather than a similarity score on the street or
venue name, which differ legitimately in wording. An `osmId` is validated for
digits and the signed `BIGINT` range before conversion, so a malformed one from a
custom endpoint skips that row rather than throwing and killing the batch. Each
call also stops asking after twenty seconds and returns its cursor, so an
endpoint that accepts connections and never answers cannot hold one action for
the provider timeout times ten.

`lookupHomeBase` and `updateHomeBase` (in `actions/settings.ts`) do the same for
your own address. `updateHomeBase` follows `updateDefaults`' presence-not-value
rule for `distanceUnit`, so a panel that omits the field never resets it, and it
refuses half a coordinate pair out loud rather than storing a prime-meridian
guess.

### Tags — `actions/tags.ts`

| Action | Notes |
| --- | --- |
| `createTag` | Name plus a `normalizeTagSlug` key, unique per owner. The key keeps letters and numbers in any script, so a name with no ASCII spelling is not refused as empty. Refused while locked — see below |
| `renameTag` | Recomputes the key; a rename onto an existing one is refused rather than merged. Refused while locked, and the tag itself must be one `tagVisibleWhere` admits |
| `mergeTag` | Moves the source's assignments onto the destination and deletes the source. Refused while locked if either tag is on someone private — the move would carry the hidden assignment |
| `deleteTag` | Removes the tag; assignments go by cascade, contacts are untouched. Refused while locked on the same condition, since the cascade destroys the hidden assignment |
| `setContactTag` | Assigns or unassigns one tag on one contact |

Creating and renaming are refused while the lock is closed, because both answer
"is this name taken" and a taken name you cannot see belongs to a tag used only
by private people — the same reasoning that holds back a place rename.
Assigning an existing tag changes no name and is unaffected.

Every one of these scopes by `ownerId`, and each that names a tag by id asks
`tagVisibleWhere` rather than ownership alone — as do `createContact` and
`updateContact` when they replace a contact's tags. A form rendered while
unlocked keeps the ids it listed, and closing the lock in another tab does not
empty it, so the write is the only place that check can be made. See
[privacy.md](privacy.md) for what the predicate admits.

### Holiday cards — `actions/cards.ts`

| Action | Notes |
| --- | --- |
| `createRecipientAction` | People as repeated `contactIds`, in order, 1 to 12. `envelopeName` and `greetingName` (up to 191) are suggested from the people when blank, falling back to shorter forms for a large card; a name that would still be blank is refused. `notes` up to 2,000; optional `cardTypeId` and `addressId` — with no `addressId`, a card whose people hold exactly one address between them is addressed to it. Returns the new id |
| `updateRecipientAction` | By `id`. Present-key rule (below) for every field; `contactIds` replaces the people only when the form carries the key at least once. A present but empty name is refused, not blanked. A `cardTypeId` or `addressId` equal to the stored one is unchanged (not re-validated), so the form's re-sent address of someone just taken off the card saves, and the address is then cleared. `isActive` takes someone off the list without deleting their history |
| `removeRecipientAction` | By `id`. Deletes the recipient and its cards in every year — explicit deletion |
| `addHouseholdRecipientAction` | By `householdId`. One card for the household, members in its order, addressed to the household's one address if it has exactly one |
| `startSeasonAction` | `year`. Gives every active recipient a card for that year, with the recipient's usual type unless that type has been turned off (then no type). Returns no count: the service's includes recipients the closed lock hides |
| `saveSeasonMessageAction` | `year`, `cardTypeId`, `body` (up to 2,000). An empty `body` removes the message; an absent one is refused rather than read as empty |
| `updateCardAction` | By `id`. `cardTypeId`, `personalNote`, `fromLine`, `skipped`, `sent`, `printed`, each only when present; a `cardTypeId` equal to the stored one is unchanged, even if that type has been turned off since. `printed: true` stamps the label printed only when it is not already (never re-stamps), `false` clears it; setting it by hand needs no password re-entry, since it reveals no address |
| `saveCardSettingsAction` | `cardFromLine`, the return address (`returnLine1`, `returnLine2`, `returnCity`, `returnRegion`, `returnPostalCode`, `returnCountry`), `cardLabelWidthIn`, `cardLabelHeightIn` (1 to 8.5 inches), `cardLabelFont` (one of `LABEL_FONTS`, otherwise a field error on `cardLabelFont`) |
| `confirmLabelAccessAction` | `currentPassword`. `confirmPasswordForOwner` (throttled like sign-in), and only on success `markReauthenticated`, which opens a ten-minute window on this session's row. A refusal is returned as that function gave it |
| `markLabelsPrintedAction` | Repeated `cardIds`, 1 to 500. Refused with "Enter your password again to continue." unless this session re-entered the password within the window. Marks only visible, unskipped cards of the caller's own that are not yet printed — a reprint keeps its first date — and returns how many it newly marked |

Each scopes by the session's owner and, where it names a person or a card,
reads the privacy scope live and passes it to the service
(`src/server/services/cards.ts`), which re-checks ownership and the lock
inside its own transaction. An id that is another account's, hidden by the
lock or nonexistent answers "That wasn't found." in every case. Without
`DATA_ENCRYPTION_KEY` a write that needs it answers "Card data can't be saved
because the encryption key isn't configured."; a request the service refuses
after validation passed answers "Please check what you entered and try again."

**The present-key rule.** A stored encrypted value that cannot be read — a
different key, damage — is shown as unreadable and must never be overwritten
unless the user chose to. So an action editing an existing row sends a field
to the service only when its key is present in the `FormData`, and an absent
field is never defaulted to empty; the pages leave out or disable the input
for an unreadable value, and its ciphertext stays byte for byte as it was. A
present but empty `notes`, `personalNote`, `fromLine` or `cardFromLine` clears
the column to NULL; a present but empty `cardTypeId` or `addressId` clears the
reference. `skipped` and `sent` are read as the `bool` helper reads them, but
only when present, so a missing box is not a "no".

The return address is one encrypted JSON value. When any of its six fields is
present, all six are read — an absent one as empty — and the whole value is
re-encrypted; all six empty stores NULL; none present leaves the column alone.
Settings need the key only when `cardFromLine` or a return-address field is in
the form, so the label size and font can be set without it. Nothing in a
settings form is saved unless all of it validates.

Four card actions read no privacy scope, each because it names no person or
card the lock could be hiding:

- `startSeasonAction` — the service takes none: a recipient the closed lock
  hides still gets its card, which discloses nothing because every read of
  cards goes through the recipient. It returns no count for the same reason.
- `saveSeasonMessageAction` — a standard message belongs to a card type and a
  year, not to anyone; nothing about it changes with the lock.
- `saveCardSettingsAction` — the account's own from line, return address and
  label setup.
- `confirmLabelAccessAction` — it checks the account's password and marks this
  session's row; the label page it opens still filters every card by the lock.

`markLabelsPrintedAction` checks the re-entry window before it reads the
privacy scope, so a session without a fresh password reads nothing at all.

### Customization

| File | Actions |
| --- | --- |
| `actions/taxonomy.ts` | `createTerm`, `updateTerm`, `setTermActive`, `deleteTerm`, `moveTerm`, `restoreMissingDefaults` |
| `actions/custom-fields.ts` | `createFieldDefinition`, `updateFieldDefinition`, `setFieldActive`, `deleteFieldDefinition`, `moveFieldDefinition` |
| `actions/dashboard.ts` | `setWidgetEnabled`, `moveWidget`, `setWidgetSetting`, `resetDashboardLayout` |
| `actions/settings.ts` | `updateAppearance`, `updateDefaults`, `updateDigest` |

`deleteTerm` refuses while the term is still referenced — the foreign keys
would null the reference or cascade the row away. `setTermActive(false)` is the
supported alternative. The guard counts every table that points at a term of
that kind — for a card type, its recipients, its cards and its season messages;
for a happening type, its happenings. It is deliberately not filtered by the
lock. A card type is the exception: while the lock is closed its delete is
refused before anything is counted, with "Unlock to delete a card type."
whether or not anything uses it, because its filtered tally can read 0 while a
hidden card uses it. A relationship type keeps its reciprocal paired in both
directions, and `metadata` is not editable from the UI because family tiers and
pipeline ordering are read from it by code.

`updateDigest` is the switch and local hour for the daily digest, the one
message the scheduler sends on its own initiative. It lives under Settings →
Reminders beside the channels it reaches. The hour is validated as a whole
number from 0 to 23 and refused per field otherwise.

### Onboarding — `actions/onboarding.ts`

`updateProfileName`, `completeOnboarding`, `markPwaInstalled`. The welcome flow
runs once per account and records that it did in
`UserPreference.onboardingCompletedAt`, so skipping counts as finishing.

### Privacy — `actions/privacy.ts`

`unlockPrivacyAction`, `lockPrivacyAction`, `privacyActivityHeartbeat`,
`setPinAction`, `clearPinAction`, `setPrivacyLockEnabled`,
`updatePrivacyPreferences`, `setPrivate`.

Unlock, PIN replacement, and PIN removal return the same retry duration from a
shared account-level verifier. Its counter is serialized in the database, so
requests from separate sessions cannot race around the backoff.

`setPrivate` is refused while locked — otherwise a row vanishes with no way back
to it.

Disabling an enabled lock is handled only by `setPrivacyLockEnabled`. The action
requires either an unlocked current session or a verified current PIN; posting a
`privacyLockEnabled` field to the general preference action cannot lower the
lock boundary.

### Address lookup settings — `actions/geo-settings.ts`

| Action | Notes |
| --- | --- |
| `updateGeoEnabled` | The toggle. Off until switched on |
| `updateGeoTypeahead` | Suggestions while you type. A second opt-in, off until switched on, refused for an endpoint whose policy forbids it |
| `saveGeoConnection` | Provider and, for a self-hosted one, the endpoint. A fixed public endpoint is not editable from the app |

### Postal codes — `actions/postal-codes.ts`

| Action | Notes |
| --- | --- |
| `importPostalCodes` | Administrator. Takes the unzipped GeoNames country `.txt` as an upload, one country per file. Replaces that country rather than merging, so a re-import is how a country is brought up to date |
| `clearPostalCodes` | Administrator. Removes one country and leaves the others |
| `lookupPostalCode` | Signed in, *not* administrator. What a code names, for an address form to fill in |

Nothing here is owner-scoped, and nothing here fetches. The data is published
reference data under CC BY 4.0 — identical for every account, so there is
nothing one account could learn about another, which is why reading is not
restricted and writing is gated on the role instead of an owner.

The import is deliberately **not one transaction**. A country runs to tens of
thousands of rows, which would sit well past Prisma's transaction timeout; it is
batched instead, and the `PostalCodeSource` row is written last, so an
interrupted import reads as "not imported" and the next one replaces whatever
landed.

`lookupPostalCode` searches by code alone. An address holds its country as free
text ("United States", "USA", "us") while the table is keyed by ISO code, and
there is no mapping between the two — so a code is searched across whatever has
been imported, and the form fills itself in only when exactly one place answers.
Inventing a country mapping to narrow the search would be the guess.

### AI settings — `actions/ai-settings.ts`

`updateAiEnabled`, `saveAiConnection`, `removeApiKey`. A connection is tested
against the provider before it is stored; the key is encrypted at rest and
never shown again.

### Notification channels — `actions/notifications.ts`

`createChannel`, `updateChannel`, `setChannelEnabled`, `deleteChannel`,
`sendTestNotification`.

Where a reminder is allowed to go. Until these existed nothing could create a
`NotificationChannel`, so the hourly job found none on every account and sent
nothing — the delivery engine had been complete and unreachable for months.

The kind is fixed at creation. Changing it would leave a config shaped for the
old one, and the sender reads that JSON with raw `typeof` guards.

Credentials never round-trip. The settings query returns a redacted channel, so
a blank password field means *keep what is stored* rather than *clear it*; an
explicit checkbox does the clearing. See
[data model](data-model.md#notificationchannel) for how they are encrypted, and
why one that will not decrypt stops delivery instead of degrading to an
unauthenticated send.

Unlike the AI and address-lookup settings, nothing here is administrator-only.
That is not an oversight: `NotificationChannel` carries an `ownerId`, so each
account's channels are its own and `owner()` scoping is the whole guard. The
other two store an `AppSetting`, which belongs to the *installation* and has no
owner to scope by — which is why they need a role check and this does not.

`resumeChannel` clears an automatic pause. It deliberately does not touch
`isEnabled` or the ledger: the switch is the operator's own answer, and the
history is what the channel's health is read from — starting from a clean slate
would hide the failures rather than fix them, and a channel that is still
broken pauses again on its next run of them. A successful `sendTestNotification`
clears a pause for the same reason a probe would.

`sendTestNotification` is separate from saving on purpose. Verifying before
storing is right for the AI key — one global value, where a bad key means
silent nothingness — and wrong for a row: a Gotify box down for ten minutes
must not stop you recording its address.

What it sends is the fixed sample digest in `src/lib/sample-digest.ts`:
invented people and invented dates, rendered by the same `digestMessage()` the
scheduler uses. Nothing is interpolated and no record is read, because Settings
stays reachable while the privacy lock is closed and this is the one button
there that could otherwise put a private person's name on the wire. Going
through the real formatter is what makes the sample worth sending — it shows
how a genuine digest will wrap, truncate and group on that channel — and the
sample carries one entry of every kind and every timing word so no section
goes unexercised. Its subject says "sample" rather than only its body: a push
notification is often read as a single collapsed line.

It writes no `ReminderLog`: the ledger's unique key is the occurrence, and a
test has none. It is rate-limited per account rather than per channel, being a
public POST that makes an outbound request to a caller-supplied URL — keyed by
channel, the guard would reset by creating another one. A send that succeeds
means the transport accepted the payload, not that a mail provider,
notification service or recipient device will display it.

## Custom fields on a form

Two failure modes the shared helper
([`services/custom-field-values.ts`](../src/server/services/custom-field-values.ts))
exists to prevent:

- **Absence is ambiguous in a `FormData`.** An unchecked checkbox and a field
  that was never on screen look identical. Forms therefore submit a hidden
  `cf_rendered` input listing the definitions they rendered, so saving from a
  form that omits custom fields cannot clear every boolean on the record.
- **A failing field aborts the whole save** rather than leaving a record
  half-written.

## The three HTTP endpoints

`GET /api/health` → `200` with `{ status, database, setup, latencyMs, version,
uptimeSeconds }`, or `503` with `{ status: "error", database: "down", message }`.
`cache-control: no-store`, runtime `nodejs`, `force-dynamic`. The `503` message
is a fixed sentence, never the driver's: this endpoint is unauthenticated and
the driver quotes the connection string. The real error is logged instead.

`setup` is `"complete"` or `"pending"`, so an operator can tell a
booted-but-unconfigured instance from a working one without opening a browser.

`GET /api/calendar/[token].ics` → `200` with `text/calendar; charset=utf-8` and
`cache-control: private, no-store`, or `404`. The trailing `.ics` is optional and
stripped; some calendar clients refuse a URL without it.

This is the only endpoint with no session at all — the fetch is made by Google
or Apple on the user's behalf, so there is nobody present to sign in. Two
consequences, both load-bearing:

- **The privacy lock is treated as permanently closed.** `buildCalendarFeed`
  passes a shut scope to `getCalendarEntries`, so private contacts and private
  rows are excluded by construction. What the URL can retrieve is a strict
  subset of what a locked browser already shows — which includes a plan naming a
  romantic contact, since plans are not behind the lock. See
  [privacy.md](privacy.md#the-calendar-subscription).
- **Every refusal is the same `404`** — a token never issued, one that has been
  regenerated, a deactivated account — because whether a URL was ever valid is
  itself a disclosure. Same rule as the avatar route.

`GET /api/avatars/[filename]` → the image bytes with `cache-control: private,
no-store` and `x-content-type-options: nosniff`, or `404`. It is `404` for every
refusal alike — no session, a name the server did not generate, another owner's
contact, a private contact while the lock is closed, a missing file — because
whether a file exists is itself a disclosure. Authorisation is one query beyond
the session (`queries/avatars.ts`), which folds the privacy lock into the
contact lookup so a page of two hundred avatars is two hundred queries, not a
thousand.
