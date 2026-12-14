# Personal CRM

A self-hosted personal relationship manager — for the people in your life, not for sales leads.

Track who you know, log the interactions you have, keep the things worth remembering, never miss an important date, and save both kinds of idea for next time — things to bring up, and things to do. Keep-in-touch cadences tell you who you're overdue to reach out to. An optional dating layer adds a pipeline, a date log with ratings, green and red flags, and compatibility notes. Holiday cards keep a standing list of who gets one, a year at a time: the card type and greeting each person gets, what you wrote to them last year, and mailing labels to print. Card text is encrypted at rest; mailing addresses are not yet.

Mobile-first for reading and quick logging, comfortable on a desktop for bulk entry. **MariaDB is built into the image**, so a deployment is one container and one appdata folder.

## Status

Under active development; nothing tagged as a release yet. See
[`CHANGELOG.md`](CHANGELOG.md) for what has landed.

## Documentation

Running it:

- [Installing](docs/install.md) — Unraid, Docker, Compose, bring-your-own-database
- [First run](docs/first-run.md) — the startup sequence, the admin account, installing the app
- [Backing up](docs/backup.md) · [Upgrading](docs/upgrade.md) · [Troubleshooting](docs/troubleshooting.md)

Working on it:

- [Architecture](docs/architecture.md) · [Data model](docs/data-model.md) · [Server actions](docs/server-actions.md)
- [Privacy](docs/privacy.md) · [Configuration](docs/configuration.md) · [Testing](docs/testing.md)
- [Contributing](CONTRIBUTING.md) — setup and the invariants that have each been a bug

## Deploying

No image is published to a registry yet, so every install builds one from this
repository — Docker does it straight from the GitHub URL:

```bash
docker build -t personalcrm:local https://github.com/thegspiro/personalcrm.git#main
```

### Unraid (recommended)

Use a **Compose Manager** stack, which builds the image for you, or build it as
above and add the [Docker template](unraid/personalcrm.xml), which runs
`personalcrm:local`. It is not in Community Applications.
[Installing](docs/install.md#unraid) walks through both.

| Setting | Default | Notes |
| --- | --- | --- |
| Port | `3000` | Web interface |
| Appdata | `/mnt/user/appdata/personalcrm` | Database, uploads, backups, secrets — **back this up** |
| `PUID` / `PGID` | `99` / `100` | Unraid's `nobody:users` |
| `TZ` | `America/New_York` | Drives reminders and "overdue" calculations |
| `APP_URL` | — | Your external URL, e.g. `https://crm.example.com`. Required for secure cookies behind HTTPS |
| `DISABLE_SIGNUP` | `false` | Set `true` once your accounts exist |
| `DATABASE_URL` | — | Leave empty to use the bundled MariaDB |

Open the WebUI and create your account — the first one is the administrator.
Setup continues from there: your timezone, how the app looks, your first few
people, and putting it on your home screen. See [first run](docs/first-run.md).

### Plain Docker

```bash
docker run -d --name personalcrm \
  -e PUID=99 -e PGID=100 -e TZ=America/New_York \
  -e APP_URL=http://localhost:3000 \
  -v /path/to/appdata:/config \
  -p 3000:3000 \
  personalcrm:local
```

### Bring your own database

Set `DATABASE_URL` and the bundled MariaDB never starts:

```
DATABASE_URL=mysql://user:password@dbhost:3306/personalcrm
```

[`docker-compose.yml`](docker-compose.yml) runs the app against a separate MariaDB container this way.

## What lives in `/config`

| Path | Contents |
| --- | --- |
| `db/` | MariaDB data directory |
| `uploads/` | Contact avatars — back it up with the database |
| `backups/` | Daily compressed database dumps — see [backing up](docs/backup.md) |
| `logs/` | MariaDB error log |
| `secrets.json` | Generated on first boot — session signing key, database password and the key that encrypts holiday card text |

`secrets.json` is created once and reused, so sessions and the database survive an image upgrade. Back up the whole folder — including `secrets.json`, without which a restored database cannot be opened. Keep a copy of the data encryption key in it apart from your database backups: losing it loses the encrypted card text for good. To choose your own, set `DATA_ENCRYPTION_KEY` to 32 or more characters; see [configuration](docs/configuration.md).

## Development

Requires Node 22 and a MariaDB you can reach.

```bash
npm install
cp .env.example .env          # point DATABASE_URL at your database
npx prisma migrate dev        # create the schema
SEED_DEMO=1 npm run db:seed   # optional: demo account and sample data
npm run dev
```

| Command | What it does |
| --- | --- |
| `npm run dev` | Development server |
| `npm run build` | Production build |
| `npm run typecheck` | TypeScript, no emit |
| `npm test` | Unit tests (Vitest) |
| `npx playwright test` | End-to-end tests against a running instance |
| `npm run db:migrate` | Create and apply a migration |
| `npm run db:studio` | Browse the database |

End-to-end tests expect an instance at `http://127.0.0.1:3200`; override with `E2E_BASE_URL`.

Setup, conventions and the rules that are not style preferences are in
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## Architecture

- **Next.js 15** (App Router) with React 19 and server actions — one codebase for UI and API
- **Prisma** against **MariaDB**, migrations applied automatically at container start
- **Tailwind CSS v4** with Radix primitives
- **s6-overlay** supervises MariaDB and the app in one container and orders their startup, with a preflight check on the supplied configuration ahead of both
- **Installable** — a PWA with an offline reading mode; `/api/health` reports database and setup state

Every "type" in the app — interaction types, fact categories, relationship types, dating stages — is a database row you can rename, recolor, reorder, or add to, not a hardcoded list.


## Credits

Holiday card labels can print in three bundled open-licensed typefaces, served
by the app itself with nothing fetched from a font service: Dancing Script,
EB Garamond and Playfair Display, each under the SIL Open Font License 1.1. The
license texts and copyright lines are in
[`public/fonts/cards/`](public/fonts/cards/README.md).

## Licence

Apache 2.0. See [LICENSE](LICENSE).
