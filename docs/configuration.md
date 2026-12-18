# Configuration

Everything the app reads from its environment, and everything it keeps on disk.

## Environment variables

### Deployment

| Variable | Default | Required | Notes |
| --- | --- | --- | --- |
| `APP_URL` | — | Behind HTTPS | Your external URL, e.g. `https://crm.example.com`. Session cookies are marked `secure` only when this starts with `https://`, so sign-in fails silently behind a TLS proxy if it is unset. It is also the address a Gotify reminder links back to, and the address the calendar subscription URL is built on — without it the URL is built from the request's own host, which is the wrong answer if you administer the app on `localhost` and subscribe from elsewhere |
| `DATABASE_URL` | generated | No | Set it and the bundled MariaDB never starts. Format: `mysql://user:password@host:3306/personalcrm` |
| `AUTH_SECRET` | generated | No (container) / Yes (bare) | 32+ random bytes. Signs sessions **and** derives the keys that encrypt a stored AI key and every notification channel credential. Generated into `/config/secrets.json` on first boot. Rotating it signs everyone out, makes a stored AI key undecryptable — treated as no key — and **stops reminder delivery** on any channel with a saved password or token until it is re-entered |
| `DATA_ENCRYPTION_KEY` | generated | No (container) / Yes, for cards (bare) | 32+ characters; `openssl rand -base64 48` makes a good one. Encrypts holiday card text at rest: names, notes, messages, from lines and the return address. **Mailing addresses are not encrypted.** Separate from `AUTH_SECRET`. A value set here wins; otherwise the container generates one into `/config/secrets.json` on first boot, and an existing install gains one on the first boot after upgrading, leaving everything already in the file alone. A value shorter than 32 characters **stops the container at startup**. [`.env.example`](../.env.example) ships it empty. **Back it up apart from your database backups: losing it loses the encrypted card text for good.** Changing it after card data exists is not supported — text written under the old key shows as "Can't be read with the current key" and is never overwritten unless re-entered. Without a key the card pages say so and stop; the rest of the app is unaffected. See [privacy.md](privacy.md#holiday-cards-encrypted-text-and-the-lock) |
| `CSP_REPORT_ONLY` | `false` | No | Send the Content-Security-Policy as `Content-Security-Policy-Report-Only` instead of enforcing it. The escape hatch for a deployment the policy trips: violations are reported to the browser console and nothing is blocked. Enforcing is the default because a report-only policy mitigates nothing |
| `TRUSTED_PROXY_HOPS` | `0` | Behind a proxy | How many reverse proxies sit in front of the app. `0` ignores `X-Forwarded-For` entirely, which is correct for a directly-reached install and means sign-in throttling counts per email address rather than per client. Set `1` behind a single proxy so the throttle can tell clients apart — see [privacy.md](privacy.md#which-client-an-attempt-is-counted-against). Anything that is not a whole number is read as `0` |
| `DISABLE_SIGNUP` | `false` | No | Set `true` once your accounts exist. The first-run wizard still works on an empty instance. It ships `false`, so an install reachable from the internet should set it once accounts exist, or anyone who finds the sign-up page can register |
| `TZ` | `Etc/UTC` (image) | No | Container clock. Note the account's own `UserPreference.timezone` is what every reminder and "overdue" calculation actually uses — this only affects logs and the default for a brand-new account. A start time picked in a form is read in the account's timezone too, not this one |
| `LOG_LEVEL` | `info` (production) / `debug` | No | `debug`, `info`, `warn`, `error` or `silent`. A value that is none of these falls back to the default rather than refusing to boot |
| `LOG_FORMAT` | `text` | No | `text` or `json`. `text` keeps the `[scope]` prefix the log has always carried, with a timestamp and level in front of it; `json` writes one object per line for a log shipper. Either way, a password inside a connection string and any field named after a secret are masked before the line is written |
| `PUID` / `PGID` | `99` / `100` | No | Unraid's `nobody:users`. `/config` is chowned to this |
| `PORT` / `HOSTNAME` | `3000` / `0.0.0.0` | No | Set in the image |
| `APP_VERSION` | `dev` | No | Reported by `/api/health` |
| `UPLOADS_DIR` | `/config/uploads` | No | Server-only avatar storage. For a bare install, set this to a persistent directory writable by the app. A path inside `public/` or the `.next/` build output is refused, symlinks followed — everything there is served as a static asset to anyone who knows the name — so an upload fails and is logged rather than published |
| `BACKUP_TIME` | `02:00` | No | Daily automatic dump time in 24-hour `HH:MM`, interpreted in `TZ`. On the day the clocks go forward the configured hour may not exist — `02:00` does not, in `America/New_York` — and the run moves to the first hour that does. A repeated hour in autumn takes the first of the two |
| `BACKUP_RETENTION_DAYS` | `30` | No | Completed SQL dumps strictly older than this many days are deleted after a successful backup |
| `BACKUP_MIN_FREE_MB` | `512` | No | Refuse to start a dump when `/config/backups` has less than this many MiB free; `0` disables the starting-space guard. Compared as a decimal string, so neither a leading zero nor a value beyond the shell's arithmetic range can turn the guard off |
| `BACKUP_RUNTIME_DIR` | `/run/personalcrm` | No | Where the short-lived MariaDB option file holding the database password is written. Deliberately volatile and never the `/config` volume the dumps are published on, so a killed run cannot leave the credential beside them. The default is created and handed to the `PUID`/`PGID` account at boot; if you point this elsewhere, that directory must already be writable by it, since the backup does not run as root |

### Optional assisted reading

Only consulted when the feature is switched on in Settings. First match wins:

| Variable | Notes |
| --- | --- |
| `AI_API_KEY` | The neutral name — prefer this |
| `OPENAI_API_KEY` | Accepted because it is what people already have set |
| `ANTHROPIC_API_KEY` | Same |
| `GEMINI_API_KEY` | Same |

An env-supplied key wins over one pasted in Settings, cannot be edited from the
app, and keeps the key out of the database and therefore out of your backups.
Provider, base URL and model are configured in Settings (stored in
`AppSetting`), not in the environment.

### Optional address lookup

No environment variables. Provider, endpoint and both switches live in Settings
→ Places (stored in `AppSetting`), and everything is off until an administrator
turns it on. The endpoint belongs to the installation rather than to a person,
which is why only an administrator may change it: anyone else could otherwise
point it at a server they control and collect what every account looks up.

Three providers ship. **OpenStreetMap (Nominatim)** is free and run by the
OpenStreetMap Foundation on donated servers; its usage policy caps an
application at one request a second and forbids search-as-you-type, so it is
always a button. **Photon** is the same data behind a search index built for
typing, and is the only public option that may suggest as you type.
**Self-hosted or other** is anything speaking the Nominatim search API.

#### Suggesting as you type

A second switch beside the lookup's own, off until asked for and offered only
where the endpoint permits it. Turning the lookup on is consent to send an
address when you ask for one; this is consent to send one every time you pause,
so it is a separate decision. Nothing is ever sent on a page load, and a private
contact's address is never sent at all — see [privacy.md](privacy.md).

#### Running Photon yourself

The option where no address leaves your network. Photon is a separate container:
it is not bundled, and the published image does not change.

```yaml
# Alongside the app. Not part of docker-compose.yml: the index is large enough
# that nobody should pull it by running `docker compose up`.
services:
  photon:
    image: ghcr.io/rtuszik/photon-docker:latest
    container_name: photon
    restart: unless-stopped
    environment:
      # A country rather than the planet. GraphHopper publishes weekly extracts
      # for 200-plus of them; the planet index is roughly two orders of
      # magnitude larger and wants an SSD and a great deal of memory.
      REGION: "us"
    volumes:
      - photon-data:/photon/photon_data
    ports:
      - "2322:2322"

volumes:
  photon-data:
```

Then in Settings → Places choose **Photon** and give the endpoint as
`http://photon:2322` — the base address only, since the `/api` path is added for
you. The first start downloads and unpacks the index, which takes a while and
needs several gigabytes for a country extract; the app degrades to "found
nothing" until it is ready, and the address fields stay typeable throughout.

### Optional postal codes

No environment variables, and nothing is ever fetched. An administrator
downloads a country file from
[GeoNames](https://download.geonames.org/export/zip/), unzips it, and uploads
the `.txt` in Settings → Places. An installation with no outbound network at
all can therefore still fill in a city and a state from a postal code — which
is the whole reason this is stored rather than asked of a geocoder.

One country at a time: `US.txt`, `GB.txt`. `allCountries.txt` is refused, and
the refusal names the countries it found, because that is the file somebody
reaches for by mistake. A re-import replaces a country rather than adding a
second copy of it.

The data is stored per *installation* rather than per account — it is published
reference data, the same for everybody — which is why importing and removing
are administrator-only, the same reasoning as the address lookup's endpoint.
Reading it is not restricted: there is nothing there that one account could
learn about another.

Published by GeoNames under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Attribution is a
licence condition, not a courtesy, and appears in the settings panel.

### Development and test only

| Variable | Notes |
| --- | --- |
| `TEST_DATABASE_URL` | Integration tests truncate this database between runs — it must **never** point at real data |
| `E2E_BASE_URL` | Playwright target, default `http://127.0.0.1:3200` |
| `PLAYWRIGHT_CHROMIUM_PATH` | Use an already-installed Chromium instead of downloading one |
| `SEED_DEMO` | `1` to create the demo account and sample data |
| `SEED_DEMO_EMAIL` / `SEED_DEMO_PASSWORD` | Override the demo credentials |

[`.env.example`](../.env.example) is the starting point for local development.

## `/config` — the only volume

| Path | Contents | Back up? |
| --- | --- | --- |
| `db/` | MariaDB data directory | **Yes** |
| `uploads/` | Contact avatars, stored under random server-generated names and served only through the authenticated, privacy-filtered avatar endpoint | **Yes** |
| `secrets.json` | `authSecret`, `dbPassword` and `dataEncryptionKey`, mode `0600` | **Yes — without it the database is unreadable, and without `dataEncryptionKey` the encrypted holiday card text is unreadable for good** |
| `backups/` | Daily atomic, gzip-compressed MariaDB dumps; mode `0600`, retained for 30 days by default | **Yes, but dumps are not encrypted and omit uploads/secrets** |
| `logs/` | MariaDB error log | No |
| `cache/` | Scratch | No |

Back up the whole folder. Automatic dump files are plaintext and may contain private records; encrypt the
backup destination. `secrets.json` is generated once and reused, which is
why sessions and the database survive an image upgrade — losing it while keeping
`db/` leaves you with a database nobody can log into. The dumps in `backups/`
leave `secrets.json` out, so they restore only beside a copy of it; keep that
copy, and in particular `dataEncryptionKey`, somewhere other than where the dumps
go ([backup.md](backup.md#the-data-encryption-key)).

## Per-account settings (not environment)

Account name, email, password, and active sessions are managed under **Settings
→ Account**. Email and password changes require the current password. Changing
the password keeps the requesting session, revokes all other sessions, and
closes the requesting session's privacy unlock. The session that is kept is
issued a new token and a new cookie, so a copied cookie — which carries the
same token as the session it was copied from, and so is not an "other" session
at all — stops working too. Password recovery remains
disabled until the installation has a trusted delivery or administrator-assisted
mechanism; no environment variable enables an unsafe token-in-logs fallback.

These live in the database and are edited in **Settings**, not in the container
config:

| Where | What |
| --- | --- |
| `UserPreference` | Theme, accent, density, **timezone**, week start, default cadence, digest hour, privacy lock switch, hide-dating, blur-private-notes, home base and distance unit |
| `DashboardLayout` | Which home-screen widgets are on, in what order, with what row counts |
| `TaxonomyTerm` | Every type list in the app — labels, colours, icons, order |
| `CustomFieldDefinition` | User-defined fields on contacts, dating profiles, interactions and dates |
| `AppSetting` | Instance-wide: first-run state, AI provider/base URL/model/key, address-lookup provider/base URL and whether it may suggest while you type |

The account timezone is the one to get right: every cadence, every "overdue",
every date parse in quick add is anchored to it rather than to the server clock.

The home base (Settings → Places) is optional and entirely local: only its
coordinates are used, they are never sent anywhere, and an account that leaves it
blank simply never sees a distance. `distanceUnit` is `mi` or `km` and defaults
to `mi`, matching the other shipped defaults rather than guessing from the
timezone.
