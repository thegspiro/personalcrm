# Installing

Personal CRM ships as one container with MariaDB built in. There is one thing to
map — a folder for your data — and one thing to decide: the URL you'll reach it
on.

## There is no published image — you build it

No image is published to a registry yet: there is nothing to `docker pull`, and
Personal CRM is not listed in Community Applications. Every install builds the
image from this repository, which Docker can do straight from the GitHub URL —
no clone, no Node, nothing else on the host:

```bash
docker build -t personalcrm:local https://github.com/thegspiro/personalcrm.git#main
```

That takes several minutes and produces `personalcrm:local`, the name every
example below runs. CI builds the same Dockerfile and boots it on an empty
volume on every change, so `main` is what has passed that check.

## Unraid

Two ways, both ending in one container and one appdata folder.

### Compose Manager (recommended)

With the **Compose Manager** plugin installed, add a stack named `personalcrm`
and give it this file. Compose builds the image itself, so there is no separate
build step, and upgrading is one command ([upgrade.md](upgrade.md)).

```yaml
services:
  personalcrm:
    build:
      context: https://github.com/thegspiro/personalcrm.git#main
    image: personalcrm:local
    container_name: personalcrm
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      PUID: "99"
      PGID: "100"
      TZ: "America/New_York"
      DISABLE_SIGNUP: "false"
      # APP_URL: "https://crm.example.com"
    volumes:
      - /mnt/user/appdata/personalcrm:/config
```

Every variable in the table below can go under `environment:`. Change the left
side of `ports:` to serve on another host port.

### Docker template

Build the image first, from the Unraid terminal, with the `docker build` command
above. Then save the template where Unraid keeps your own templates:

```bash
curl -fsSL -o /boot/config/plugins/dockerMan/templates-user/my-personalcrm.xml \
  https://raw.githubusercontent.com/thegspiro/personalcrm/main/unraid/personalcrm.xml
```

On the **Docker** tab, choose **Add Container**, pick **personalcrm** from the
**Template** list, review the settings below and click **Apply**.

The template runs `personalcrm:local`. Unraid pulls an image on **Apply** only
when it is not already on the server, so the build has to come first — without
it, Apply fails trying to pull a name no registry has. For the same reason the
Docker tab's update check cannot see new versions; [upgrade.md](upgrade.md) has
the rebuild.

| Setting | Default | What it does |
| --- | --- | --- |
| Port | `3000` | The web interface. |
| Appdata | `/mnt/user/appdata/personalcrm` | Database, uploads, backups and secrets. **This is the thing to back up.** |
| `PUID` / `PGID` | `99` / `100` | Unraid's `nobody:users`. The container adopts this identity so appdata stays readable from the host. |
| `TZ` | `America/New_York` | The fallback timezone. Each account sets its own, which wins. |
| `APP_URL` | — | The address you actually open the app on. See below — this one is worth getting right. |
| `DISABLE_SIGNUP` | `false` | Set `true` once your accounts exist, so nobody who reaches the page can make one. |
| `DATABASE_URL` | — | Leave empty to use the bundled MariaDB. |
| `DATA_ENCRYPTION_KEY` | — | Leave empty and the container generates one into `secrets.json`. To choose your own, use 32 or more random characters (`openssl rand -base64 48`); a shorter value stops the container at startup. Either way, **back it up apart from your database backups** — it encrypts holiday card text, and losing it loses that text. The Unraid template lists it under the advanced settings, empty and masked. |

## Plain Docker

Build the image as above, then:

```bash
docker run -d --name personalcrm \
  -e PUID=99 -e PGID=100 -e TZ=America/New_York \
  -e APP_URL=http://localhost:3000 \
  -v /path/to/appdata:/config \
  -p 3000:3000 \
  personalcrm:local
```

## Docker Compose

[`docker-compose.yml`](../docker-compose.yml) runs the app against a separate
MariaDB container, which is the bring-your-own-database arrangement below.

## Getting `APP_URL` right

`APP_URL` is the external address of the app — `https://crm.example.com`, not
the container's internal one.

It matters more than it looks. Session cookies are marked `secure` only when
`APP_URL` starts with `https://`. Behind a reverse proxy terminating TLS, an
`APP_URL` of `http://…` produces a login form that accepts your password and
then returns you to the login form, with nothing in the logs to explain it. If
sign-in doesn't stick, check this first.

The container's preflight check warns about a plain-`http` `APP_URL` on a
non-local host, and refuses to start if the value isn't a URL at all.

## Bring your own database

Set `DATABASE_URL` and the bundled MariaDB never starts:

```
DATABASE_URL=mysql://user:password@dbhost:3306/personalcrm
```

The database must exist and the user must be able to create tables in it —
migrations run at every container start.

## What lives in `/config`

| Path | Contents |
| --- | --- |
| `db/` | MariaDB data directory |
| `uploads/` | Contact avatars. Keep this persistent and back it up with the database |
| `backups/` | Daily compressed database dumps (02:00 in `TZ`, 30-day retention by default); plaintext, so encrypt the destination |
| `logs/` | MariaDB error log |
| `cache/` | Next.js cache — safe to delete |
| `secrets.json` | Generated on first boot: session signing key, database password and the data encryption key for holiday card text |

`secrets.json` is created once and reused, which is what lets sessions and the
database survive an image upgrade. Back up the whole folder — automatic database dumps do not include uploads or secrets, and the data encryption key in `secrets.json` should be kept apart from the dumps. See [backup.md](backup.md) for scheduling, retention, encryption limitations, and restore steps.

## Next

[First run](first-run.md) — what happens when you open it.
