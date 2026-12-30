# Documentation

A self-hosted personal relationship manager. Next.js 15 + Prisma + MariaDB,
packaged as one container with the database built in.

## Running it

| Document | For |
| ---------------------------------------- | --------------------------------------------------------------- |
| [install.md](install.md) | Unraid, Docker, Compose, and bring-your-own-database |
| [first-run.md](first-run.md) | The startup sequence, the admin account, and installing the app |
| [backup.md](backup.md) | What to keep and how to restore it |
| [upgrade.md](upgrade.md) | Pulling a newer image |
| [troubleshooting.md](troubleshooting.md) | When it doesn't come up |
| [configuration.md](configuration.md) | Every environment variable, and what lives in `/config` |

## Working on it

| Document | For |
| ------------------------------------------- | -------------------------------------------------------------------------- |
| [architecture.md](architecture.md) | How the app is put together — layering, request context, container startup |
| [data-model.md](data-model.md) | Every table, column, enum and migration |
| [server-actions.md](server-actions.md) | The write surface, action by action |
| [privacy.md](privacy.md) | The PIN lock, offline caching, and where data can go |
| [data-model.md](data-model.md#tag--contacttag) | Contact tag assignment and management semantics |
| [testing.md](testing.md) | The three suites and what a change must pass |
| [../CHANGELOG.md](../CHANGELOG.md) | What changed, when, and why — released history |
| [../CHANGELOG.d/](../CHANGELOG.d/README.md) | Entries for changes not yet folded into it |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Development setup and the rules that are not style preferences |
| [deployment.md](deployment.md) | Health endpoint, logs, and the operational detail behind the guides above |

## The shape of it in one page

- **One container.** MariaDB is bundled; s6-overlay orders permissions →
  preflight → database → migrations, then starts the app and daily backup scheduler. Set `DATABASE_URL` and the
  bundled
  server never starts. Everything persistent is in `/config`.
- **No API layer.** Pages are server components querying Prisma directly;
  mutations are server actions. The only route handlers are `GET /api/health`,
  the authenticated avatar read at `GET /api/avatars/[filename]`, and the
  calendar subscription at `GET /api/calendar/[token].ics`, which is addressed
  by a token because the fetch comes from a calendar client with no session.
- **Every "type" is data.** Interaction types, fact categories, relationship
  types, dating stages, plan categories — all `TaxonomyTerm` rows you can
  rename, recolour, reorder or add to. Enums are reserved for states the code
  branches on.
- **Recording the past is a first-class case.** Backdating an interaction never
  reads as "spoke today"; half-remembered dates stay half-remembered.
- **Privacy is enforced in the query layer**, not in components, and it is an
  access gate rather than encryption, other than a few stored secrets and
  holiday card text, which are also encrypted at rest; mailing addresses are
  not.
- **Mobile-first**, with horizontal overflow and input font size covered by a
  permanent end-to-end test rather than by good intentions.

## Feature areas

| Area | Route | Notes |
| --------- | ------------ | ----------------------------------------------------------------------------------------------------------- |
| Dashboard | `/` | Arrangeable widgets |
| People | `/people` | Contacts, phone numbers and addresses, facts, dates, significant moments, gifts, debts, dietary needs |
| Timeline | `/timeline` | Every interaction, unified |
| Family | `/family` | Households, relationship graph, generation banding grouped by tier, suggestions; relatives can be linked and households renamed from the page itself |
| Dating | `/dating` | Optional layer; upcoming dates and how they went, pipeline, date log, flags, comparison, patterns in your ratings |
| Ideas | `/ideas` | Conversation starters, and plans — things to do with someone |
| Follow-ups | `/tasks` | Due contact cadences and manual tasks in separate sections |
| Gifts | `/gifts` | Both directions, grouped by what is left to do: to buy, ready to give, given, received. Add one, open its shop link, or mark it bought or given from here |
| Cards | `/cards` | Holiday cards: a standing list of who gets one, a year at a time, standard messages and personal notes, mailing labels. Card text is encrypted at rest under `DATA_ENCRYPTION_KEY` |
| Places | `/locations` | Venues shared by interactions and plans; who you saw there, what is planned, and an optional address lookup |
| Settings | `/settings` | Account, Look, Fields, Types, Tags, Home, Reminders, Quick add, Places, Privacy, Data (export, import, calendar subscription), App |
| Welcome | `/welcome` | First-run onboarding, once per account |
| Unlock | `/unlock` | The privacy PIN |
| Offline | `/offline` | What the service worker serves for an uncached page |

## Known gaps

Documented so nobody assumes a feature works:

| Gap | State |
| --- | --- |
| **Password recovery delivery** | Account details, passwords, and sessions are manageable in Settings. Password recovery is intentionally not exposed until an operator configures a trusted delivery channel or an explicit administrator-assisted recovery mechanism; reset secrets must never be logged |
| **Sign-in throttling degrades at capacity** | The limiter holds a fixed number of counters, so at capacity admitting one means discarding another, and a determined flood can aim that at a particular counter to reset it. It costs tens of thousands of requests to buy back a handful of guesses — far more than the forwarded-address bypass below, which costs one — and tightening the eviction rule instead starts refusing pairs nobody has seen. Written up in [privacy.md](privacy.md#sign-in-throttling) |
| **Sign-in throttling is per process** | Repeated wrong passwords back off per address-and-client pair, and the client half is now taken from the entry your reverse proxy appended rather than the one the caller sent — set `TRUSTED_PROXY_HOPS` to enable it. Counters still live in the process, so they reset when the container restarts and each replica keeps its own. With no trusted proxy the throttle counts per email address, which stops grinding but lets someone hold one account in backoff. See [privacy.md](privacy.md#which-client-an-attempt-is-counted-against) |
| **Some lists are windows, not pages** | People and the timeline now page: the window is the same size, with a way past it, and `?page=` is part of the URL so a position can be shared. Follow-ups, gifts, ideas and plans still draw a bounded window — 200 rows — and say so rather than paging. Reaching that cap takes real effort, and narrowing the filters is still the way past it |
| **The calendar draws a bounded month** | Each of the calendar's five sources is capped independently at 400 entries for the window it draws, so an account with an extraordinary month could have entries of one kind go unshown. The cap is per source precisely so one busy kind cannot crowd the others out, and a month is small enough that reaching it takes real effort. Tapping an entry opens the page that holds it, which draws its own bounded window — so an old interaction on `/timeline`, or a completed follow-up behind 200 open ones on `/tasks`, can be below the fold of its destination for the same reason listed above |
| **Finding a number by a different format** | Contact search matches the stored string, so someone filed as `+1 (555) 010-4477` is not found by typing `5550104477`. Deliberate: normalising would mean guessing a country nobody supplied |
| **The calendar feed is a rolling window** | The subscription carries one month back and thirteen months forward, re-fetched on your calendar app's schedule, rather than an endless recurring rule. Every annual date therefore appears, but looking years ahead in your calendar will not show them. A single interaction is left out — a subscription is for what is coming — but one with an end date after the day it started is carried as an all-day event across its days. A date log entry is never carried, end date or not: the dating layer stays behind the lock, and the feed is read with the lock shut |
| **The calendar feed omits what is private** | Whoever fetches it is not signed in and cannot unlock, so it is built as though the lock were closed. For an account that uses the privacy marker the feed is deliberately incomplete; see [privacy.md](privacy.md#the-calendar-subscription) |
| **A reminder is given up on after about four hours** | Five attempts, paced by the hourly scheduler. A channel that is unreachable for longer than that loses whatever was owed in the window; the reminders are not re-sent when it comes back. Settings → Reminders now counts them, and pauses a channel after three, so the loss is at least visible rather than silent |
| **Mailing addresses are not encrypted** | Holiday card names, notes and messages are encrypted at rest, but the mailing address a card uses is the person's ordinary `Address` row, which is plain text like every other address. Encrypting addresses is planned and is not implemented. See [privacy.md](privacy.md#holiday-cards-encrypted-text-and-the-lock) |
| **Holiday card data cannot be imported** | The JSON export carries cards, decrypted, but import reads only vCard and CSV. A restore of card data is a database restore, with the same `DATA_ENCRYPTION_KEY` |
| **The data encryption key cannot be changed** | Changing `DATA_ENCRYPTION_KEY` after card data exists is not supported; text written under the old key reads as "Can't be read with the current key" until it is re-entered. There is no rotation tool, and no recovery if the key is lost |
| **Offline writes** | Deliberately absent. Non-GET requests go straight to the network and fail honestly rather than pretending something was saved |

The project is under active development and nothing has been tagged as a
release yet.
