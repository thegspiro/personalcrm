# Architecture

How the app is put together, and why it is put together that way.

## Stack

| Layer | Choice |
| --- | --- |
| Framework | Next.js 15, App Router, React 19 |
| Writes | Server actions (no REST layer) |
| Data | Prisma 6 → MariaDB |
| Styling | Tailwind CSS v4, Radix primitives, `next-themes` |
| Packaging | One container: s6-overlay supervising MariaDB + the app |
| Tests | Vitest (unit + integration), Playwright (end-to-end) |

There is no separate API service and no client-side data store. Pages are
server components that query Prisma directly; mutations are server actions.
Route handlers are kept to the three that genuinely cannot be server actions:
`/api/health` for the container healthcheck, the authenticated avatar read, and
`/api/calendar/[token]` — the calendar subscription, which exists because the
fetch is made by a calendar client rather than by this app.

## Directory map

```
src/
  app/
    (app)/          signed-in routes — dashboard, people, timeline, dating,
                    family, gifts, ideas, locations, tasks, settings, more,
                    unlock
    (auth)/         login, signup, first-run setup
    (onboarding)/   the welcome flow, once per account
    api/health/     container healthcheck
    api/avatars/    authenticated, owner- and privacy-filtered avatar reads
    api/calendar/   token-addressed .ics subscription; no session, so it reads
                    under a permanently closed privacy lock
  middleware.ts     the only middleware: a per-request CSP nonce. Edge runtime
    offline/        what the service worker serves for an uncached page
    manifest.ts     PWA manifest;  icon.tsx / apple-icon.tsx draw them at build
                    time;  not-found.tsx is the 404 and global-error.tsx the
                    last-resort boundary. Each route group has its own
                    error.tsx
  components/       UI, grouped by feature; ui/ is the Radix-backed primitives
  lib/              pure logic — no Prisma, no request context, unit-testable
  server/
    actions/        server actions ("use server") — the write surface
    queries/        read queries for pages
    services/       multi-step writes shared by several actions
    privacy/        the lock: state, where-fragments, offline eligibility
    auth/           password hashing, sessions, first-run provisioning
    taxonomy/       seed definitions and per-account provisioning
    ai/             optional assisted parsing (off by default — see below)
    db/             Prisma client, app settings
    user/           per-request user + preferences context
    log.ts          the log sink — levels, scopes, redaction on the way out
    startup.ts      idempotent boot tasks
prisma/             schema, migrations, seeds
root/               s6-overlay service definitions baked into the image
tests/              unit | integration | e2e
```

## The layering rule

```
component ──▶ server action ──▶ service ──▶ Prisma
     │                │
     │                └──▶ lib/ (pure)
     └──▶ server query ──▶ Prisma
```

- **`src/lib/`** is pure. No Prisma import, no `server-only`, no request
  context. Cadence maths, date precision, quick-add parsing, reciprocity,
  debt balances, dietary grouping, custom-field coercion and family metadata
  all live here — which is why they can be unit-tested against a fixed clock
  with no database.
- **`src/server/services/`** holds writes that more than one action needs to
  get identically right (activity recomputation, custom-field persistence,
  ending a family pair). Services take a Prisma transaction client, so they
  compose inside a caller's transaction.
- **`src/server/actions/`** is the public write surface. Every action starts by
  resolving the owner and validating input; see
  [server-actions.md](server-actions.md).
- **`src/server/queries/`** holds the read queries pages use, each applying the
  privacy filter.

## Request context

Two `react.cache`-memoised helpers anchor a request:

- `getCurrentUser()` / `requireUser()` — [`server/auth/session.ts`](../src/server/auth/session.ts).
  Resolves the `pcrm_session` cookie to a `Session` row (matched on the token's
  SHA-256 hash), rejects expired or inactive accounts, and slides the expiry
  once a session is more than 75% through its 30-day life.
- `getUserContext()` — [`server/user/context.ts`](../src/server/user/context.ts).
  The user plus preferences plus **the account timezone**.

> Every date calculation in the app anchors to `UserContext.timezone`, never to
> `process.env.TZ`. The server's clock does not get to decide whether a birthday
> is today.

## Writes: the server-action contract

Every action in `src/server/actions/` follows the same shape:

1. `await owner()` — resolves `{ ownerId, timezone }`, redirecting if signed out.
2. Parse `FormData` through the typed helpers in
   [`actions/helpers.ts`](../src/server/actions/helpers.ts) (`str`, `num`,
   `bool`, `strList`, `instant`, `partialDate`, `plainDate`).
3. Validate with Zod.
4. Write inside `prisma.$transaction` when more than one table is touched.
5. Re-derive anything denormalised (activity, date sequences).
6. `revalidatePath`, then return `ActionResult` — `{ ok, error?, fieldErrors?, data? }`.

Two rules that are easy to lose:

- **Server actions are public POST endpoints.** They re-check the privacy lock
  themselves rather than trusting that the page was gated, and they re-validate
  every value — a `NUMBER` custom field cannot be talked into holding `"banana"`
  by a hand-rolled post.
- **Ownership is a `where` clause, not an assumption.** Every read and write is
  scoped by `ownerId` (or by a parent that is).

## Denormalised activity

`Contact.lastInteractionAt` and `Contact.nextTouchAt` are the only denormalised
fields, and [`services/contact-activity.ts`](../src/server/services/contact-activity.ts)
is the only writer. It always recomputes from the full interaction history:

- Logging something from three months ago must not read as "spoke today" — that
  would silently clear the person off the overdue list, the one thing this app
  exists to get right.
- Deleting the most recent interaction must fall back to the one before it.
- Future-dated interactions are excluded: a planned dinner is not something you
  have done.
- A snooze holds the next reminder back until the day it ends and no further.
  It does not restart the cadence. `repairSnoozedReminders` runs at boot to
  correct reminders stored when it did.

Every write path that touches interactions — including the dating date log and
quick add — goes through it.

## Privacy enforcement lives in the query layer

The secondary PIN lock is enforced by where-fragments applied to queries
([`server/privacy/where.ts`](../src/server/privacy/where.ts)), not by components
that render nothing. With server components, a hidden section has still been
fetched and serialised into the payload. Full reasoning, including what the lock
does *not* protect against, is in [privacy.md](privacy.md).

## Quick add works without the optional layers

Quick add is [`lib/quick-parse.ts`](../src/lib/quick-parse.ts): chrono-node for
dates resolved in the account timezone, matching against your own contacts and
your own taxonomy slugs. No key, no network, always on.

People are matched before dates are read, because plenty of real names are also
months. A matched name is replaced with a private-use marker rather than cut
out, so neither the date reader nor the type reader can see it — and the marker
is what lets a possessive be put back afterwards. "at Sarah's place" names a
participant *and* is part of the sentence; removing it outright left titles like
"First time at 's place", which nothing downstream could repair.

`src/server/ai/` is a separate, optional layer that produces a better reading of
awkward phrasing when you switch it on and point it at a provider. Switched off
— which is how it ships — nothing in it runs, and quick add is exactly the local
parser above. Its answer is run back through the local matcher
rather than trusted, so an assisted parse cannot do anything the local parse
refuses to do — including the venue it reads, which is re-matched against your
own places rather than taken on the model's word.

`src/server/geo/` is the same arrangement for address lookup: optional and off
by default. Switched off — which is how it ships — nothing in it runs, and a
place's address is simply something you type. Switched on, it is reached from an
explicit button; suggestions while you type are a further opt-in, offered only
where the endpoint's operator permits them and never on a page load either way.

Both layers are reached from their *runtime* path behind a dynamic `import()`
wrapped in a `try`, so an endpoint that is missing, misconfigured or unreachable
degrades to the local reading rather than surfacing an error. That is the
guarantee worth relying on. Deleting either directory outright is a larger job
than it looks: the settings page and settings action import the provider table
and the status reader statically, so removing the folder is a build change as
well as a runtime one.

## Container startup

s6-overlay orders a chain of oneshots before the app is allowed to serve:

```
init-perms → init-preflight → init-mariadb → svc-mariadb → init-db-ready → init-migrate → svc-app + svc-backup
```

| Step | Does |
| --- | --- |
| `init-perms` | Creates the `abc` user from `PUID`/`PGID`, makes `/config` writable, creates `db/ uploads/ backups/ logs/ cache/`. Only chowns recursively when the top-level owner is actually wrong. First, because preflight's writability check needs the directory to exist and be owned correctly |
| `init-preflight` | Validates what the operator supplied — `APP_URL`, a writable `/config` — before any service starts. Ordered ahead of the database deliberately: a wrong value is far easier to read here than as a failure three services later. It validates each setting as its consumer will see it: `configured` means the raw value is non-empty, which is what the shell's `:-` default and `-n` test, rather than what a trim would say |
| `init-mariadb` | Generates `/config/secrets.json` (0600) on first boot with a random DB password, `authSecret` and `dataEncryptionKey`; an existing file gains whichever it lacks and keeps the rest. The file is written to a temporary file, fsynced, and renamed over the original, so an interrupted write leaves the old one whole; an existing file that is not valid JSON stops the boot rather than being regenerated. Then initialises the data directory — the one part skipped when `DATABASE_URL` is set |
| `svc-mariadb` | The bundled server (longrun) |
| `init-db-ready` | Waits for the socket |
| `init-migrate` | Resolves `DATABASE_URL`, `AUTH_SECRET` and `DATA_ENCRYPTION_KEY` (a value in the environment wins over `secrets.json`) and publishes them into the supervision tree; a `DATA_ENCRYPTION_KEY` shorter than 32 characters stops the boot here — in practice a supplied one, since the generated key is longer. Then `prisma migrate deploy` |
| `svc-app` | `node server.js` (Next standalone) |
| `svc-backup` | Daily consistent `mariadb-dump`, starting only after migrations; atomic publication, overlap lock, disk guard, and retention |

Because the secrets file is generated once and reused, sessions and the database
survive an image replacement — upgrading is rebuilding the image and replacing
the container ([upgrade.md](upgrade.md)).

At the application's own boot, [`server/startup.ts`](../src/server/startup.ts)
runs two idempotent tasks: re-provisioning taxonomy defaults for every account
(so a release can add default terms without a manual seed) and purging expired
sessions. Both log and swallow failures — a container that refuses to start is
worse than one that missed a housekeeping pass.

## Paging a list

`src/lib/pagination.ts` is the whole mechanism, driven by a `?page=` parameter
so a position in a list is part of the URL and can be bookmarked or shared.
Offsets rather than cursors: a personal address book is neither large nor being
appended to while you read it, and an offset can say "page 3 of 7" where a
cursor can only say "there is more".

Two shapes, because two kinds of list:

| | People | Timeline |
| --- | --- | --- |
| Rows come from | one query, with `skip`/`take` | five sources merged and projected in memory |
| Total | `count` on the same `where` as the rows | not computed |
| Pager says | "Page 3 of 7" | "Page 3" |
| Built by | `describePage` | `describeFeedPage` |

The timeline's total is absent rather than estimated. Counting it would mean
building the whole feed, and a pager that guesses is worse than one that admits
it does not know. Its offset also costs the pages before it — page five builds
five and discards four — which is bounded by how deep anyone actually goes.

Two rules that are easy to miss and produce the same symptom:

- **A page past the end redirects to one that exists**, rather than rendering
  an empty list under a pager claiming otherwise. That is what a bookmarked
  `?page=6` does once the rows behind it are archived.
- **Every filter control drops `page`.** Narrowing a search from six pages to
  one otherwise lands on page four of one page — an empty list that reads as
  "no matches" when there were plenty.

`list-cap.ts` and `ListCapNotice` remain for the lists that still draw a
bounded window, and for pickers, where paging would be the wrong answer.

## Failure states

Every page is `force-dynamic` and queries Prisma before its first byte, so a
failure anywhere in that round trip is what the reader gets instead of a page.

| File | Catches |
| --- | --- |
| `app/global-error.tsx` | A throw in the root layout or a group layout — including `(app)/layout.tsx`, which loads the user, the privacy state and four queries. It replaces the root layout, so it renders its own `<html>` and depends on nothing but the stylesheet |
| `app/(app)/error.tsx` | Any signed-in page. The shell renders above the boundary, so the nav survives and "Try again" re-runs the segment |
| `app/(auth)/error.tsx` | Sign-in, sign-up, first-run setup. Its second action is `/login`, not `/` — `/` is behind the session these routes exist to create |
| `app/(onboarding)/error.tsx` | The welcome flow. Its second action is `/welcome`, because `/` redirects back there until onboarding completes |

Each boundary shows `error.digest`. In production React replaces the message
with a generic one and keeps only that hash — and writes the same hash to the
server log beside the real stack, so it is the only thing that lets a report
and a log line be matched up.

**There is deliberately no `loading.tsx`.** Adding one at `(app)/` is the
obvious way to stop a navigation leaving the previous page on screen, and it
was tried: it made the e2e suite fail 18 ways across both projects, because a
route-level Suspense fallback loses a link click made shortly after the
previous navigation settles — the router stays on the old URL. That is a real
lost navigation, not a test artefact; Playwright waits for the link to be
visible and stable before clicking. Anything done here has to be measured
against the full e2e suite, and per-page `<Suspense>` around the slow part of a
page is the shape to try next, since it does not change router semantics.

## Logging

[`server/log.ts`](../src/server/log.ts) is the sink; the pure half — levels,
formatting, redaction — is [`lib/logger.ts`](../src/lib/logger.ts) so the rules
can be asserted directly.

- `createLogger(scope)` produces `debug` / `info` / `warn` / `error`, with
  `error` taking the thrown value as its second argument. `child()` nests a
  scope and carries bound fields.
- `warn` and `error` go to stderr, the rest to stdout, so s6 keeps failures
  visible when stdout is collected elsewhere.
- `LOG_LEVEL` and `LOG_FORMAT` are read once per process and both default to
  what the container printed before — see
  [configuration.md](configuration.md#environment-variables).
- **Redaction happens on the way out, not at the call site.** A credential
  inside a connection string is masked wherever it appears, and any field whose
  name contains a secret word (`password`, `token`, `apiKey`, `pin`, …) is
  replaced with `***`. Matching is by whole word, so `passes` and `attempts`
  survive — but the plain names `key` and `auth` do not, so prefer `setting`
  and `scheme`. This is why `/api/health` can log the driver error that it
  refuses to return.

## Client-side pieces

- **Offline reading** — a service worker (`public/sw.js`) caches pages you have
  visited, but only when the server has decided the account is safe to cache.
  Network-first, never cache-first, and every offline page shows how stale it
  is to the minute. Locking or signing out wipes the cache. Deployments use a
  deliberately cold update: activation deletes obsolete page caches first and
  only then deletes obsolete asset caches. Thus an interrupted cleanup may
  leave unused assets, but it can never preserve HTML after removing the asset
  generation that HTML references. Users revisit pages to make the new
  generation offline-capable. Rules in [privacy.md](privacy.md#offline-caching).
- **Installable** — `src/app/manifest.ts` plus an icon drawn at build time in
  `src/app/icon.tsx`, so there is no binary asset to keep in sync with the theme.
- **Command palette** — ⌘K, searching people through the same privacy filter as
  every other read.

### Offline-support matrix

Offline support is an explicit allow-list. “Cacheable read-only” means a page
renders `CacheThisPage` only after `offlineCacheable(ownerId)` approves the
whole account: either the PIN lock is enabled and currently closed (so query
filters have removed private rows), or the account contains no private contact,
fact, interaction, or debt. It does **not** mean that controls on a saved page
can mutate data while disconnected.

| Route | Classification | Offline/privacy rule |
| --- | --- | --- |
| `/` | Cacheable read-only | Allowed by the account-wide gate only when the dating layer is not rendered. The list of people and the next person due read through the same filtered queries as `/people/[id]`. |
| `/people` | Cacheable read-only | Contact query is privacy-filtered; account-wide gate still applies. |
| `/people/[id]` | Cacheable read-only | Conditional: only a non-private contact with no dating section, plus the account-wide gate. The people list beside the person carries other names and due dates, all privacy-filtered and covered by that same gate. Query strings are cached as distinct pages. |
| `/people/friends` | Cacheable read-only | Associates, their links and their note counts are privacy-filtered — an associate known only through private contacts, and a note heard from one, are withheld; account-wide gate applies. |
| `/people/friends/[id]` | Cacheable read-only | Conditional: only a non-private associate, plus the account-wide gate. Its links and notes take the same filters as the roll-up. |
| `/timeline` | Cacheable read-only | Interactions and their participants are privacy-filtered; account-wide gate applies. |
| `/locations` | Cacheable read-only | Canonical places aggregate only privacy-filtered interactions and plans; counts use the same scope. |
| `/tasks` | Cacheable read-only | Due cadences for visible contacts, plus tasks without a contact and tasks attached to a visible contact; account-wide gate applies. |
| `/gifts` | Cacheable read-only | Gifts inherit contact privacy; account-wide gate applies. |
| `/ideas` | Cacheable read-only | General ideas/plans and those attached to visible contacts only; contact pickers are filtered; account-wide gate applies. |
| `/family` | Cacheable read-only | Relationships, contacts, suggestions, household members, and every household associated with a private contact are privacy-filtered; empty households remain visible. The account-wide gate applies, and each `anchor` query is a distinct saved page. |
| `/dating`, `/dating/compare`, `/dating/patterns` | Deliberately unavailable | Dating content is never written to offline storage. |
| `/people/new`, `/people/[id]/edit`, `/people/[id]/backfill` | Deliberately unavailable | Create/edit forms require live reads and server-action validation. |
| `/locations/[id]` | Deliberately unavailable | Has not opted in: a place page names everyone recorded there, and the set changes as soon as the lock does. |
| `/offline` | Cacheable read-only | Precached by the worker at install. It is what an uncached page falls back to, so it has to be there before the network is not. |
| `/settings` | Deliberately unavailable | Contains security, privacy, account, notification, and integration controls. |
| `/more` (labelled Lists) | Deliberately unavailable | Navigation-only page has not opted in; its destinations retain their own policies. |
| `/unlock` | Deliberately unavailable | The privacy boundary must always be evaluated live. |
| `/login`, `/signup`, `/setup`, `/welcome` | Deliberately unavailable | Authentication and onboarding state must always be evaluated live. |
| `/api/health` | Deliberately unavailable | A cached health response would be false; the worker never handles `/api/*`. |
| `/api/avatars/[filename]` | Deliberately unavailable | Authenticated and privacy-filtered; `private, no-store`, and the worker never handles `/api/*`. |
| `/_not-found` | Deliberately unavailable | Framework error output is not an application data page and never opts in. |
| `/manifest.webmanifest` | Deliberately unavailable | Installation metadata is fetched from the network and is not a saved application page. |
| `/icon` | Cacheable read-only | Public generated artwork contains no account data and may be stored in the asset cache; it does not opt a page into the page cache. |
| `/apple-icon` | Deliberately unavailable | Public installation artwork, but it is not on the worker's explicit asset-cache allow-list. |

Versioned Next.js resources may likewise be cached as public assets; doing so
does not make the route that referenced an asset offline-capable.

There are currently **no routes eligible for offline mutation**. In particular,
the worker sends every non-GET request directly to the network and never queues
or replays a server-action POST. If offline quick capture is introduced later,
it must be a separate feature with a narrow draft schema: validate before
writing to IndexedDB, visibly label drafts unsynced, encrypt sensitive fields
or exclude them under the privacy model, and require an explicit conflict
review/reconciliation after reconnecting. Contact and interaction mutations
must never use blind background replay.

## Mobile-first constraints that are tested, not assumed

Two classes of bug were frequent enough to earn a permanent test
(`tests/e2e/layout.spec.ts`):

- **Horizontal overflow.** `truncate` only shrinks when *every* flex and grid
  ancestor carries `min-w-0`; both default to `min-width: auto`. A long name
  otherwise sets the page width and pushes buttons off-screen where they look
  tappable but are not. The spec asserts no route scrolls horizontally, ignoring
  containers that legitimately scroll.
- **Input font size.** Anything under 16px makes iOS zoom in on focus and never
  zoom back out. The floor sits outside `@layer` so no utility can defeat it.
