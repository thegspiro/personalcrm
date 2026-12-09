# Upgrading

Rebuild the image from `main` and replace the container. Migrations are applied
automatically at startup, so there is no separate step. There is no published
image to pull — see [install.md](install.md#there-is-no-published-image--you-build-it).

**Back up first.** Migrations that change the schema cannot be undone by going
back to an older image. Stop the container so the database files are copied at
rest, and copy the whole appdata folder ([backup.md](backup.md)):

```bash
docker stop personalcrm
cp -a /mnt/user/appdata/personalcrm /mnt/user/appdata/personalcrm-backup-$(date +%Y%m%d)
```

If a folder of that name already exists, `cp` copies *into* it rather than
failing, so pick a new name.

Keep the image you are running under a second name, so you can go back to it:

```bash
docker tag personalcrm:local personalcrm:pre-upgrade
```

## Compose (including Unraid's Compose Manager)

From the folder holding the compose file — on Unraid,
`/boot/config/plugins/compose.manager/projects/<stack name>`:

```bash
docker compose -p personalcrm -f compose.yaml build --pull --no-cache
docker compose -p personalcrm -f compose.yaml up -d --no-build
```

`--no-cache` matters: the build context is a URL, and without it Docker can
reuse the layers from the last build and hand you the version you already have.
Use the stack's own project and file names if yours differ.

## Unraid Docker template, or plain `docker run`

```bash
docker build --pull --no-cache -t personalcrm:local https://github.com/thegspiro/personalcrm.git#main
```

Then replace the container. With the template, open the **Docker** tab, click
the container, choose **Edit**, and click **Apply** without changing anything;
Unraid recreates it from `personalcrm:local`. The Docker tab's update check
cannot see a locally built image, so it never offers this itself. With plain
Docker, `docker rm personalcrm` and re-run your original `docker run`.

## Checking it worked

```bash
docker logs personalcrm 2>&1 | grep -E "migrations found|Applying migration|schema up to date"
docker exec personalcrm curl -fsS http://127.0.0.1:3000/api/health
```

The health check reports `"status":"ok","database":"up"` once the app is
serving. If the container stops instead, the log names the migration that
failed — see [the first boot](#what-happens-on-the-first-boot-of-a-new-version).

## Going back

```bash
docker stop personalcrm
mv /mnt/user/appdata/personalcrm /mnt/user/appdata/personalcrm-failed
cp -a /mnt/user/appdata/personalcrm-backup-YYYYMMDD /mnt/user/appdata/personalcrm
docker tag personalcrm:pre-upgrade personalcrm:local
```

Then start the container again (`docker compose … up -d --no-build`, or **Apply**
on Unraid). Restore the folder *and* the image together: the old image will not
start against a database the new one has migrated.

## What survives, and why

`secrets.json` is generated once and then left alone. It holds the session
signing key and the bundled database's password, which is what lets a replaced
container open the same database and honour the sessions issued by the old one —
you are not signed out by an upgrade.

The same file now also holds the **data encryption key** that protects holiday
card text. An install that predates it gains one on the first boot after
upgrading: the container adds `dataEncryptionKey` to the existing
`secrets.json`, and leaves the session key and database password exactly as
they were, so nobody is signed out. Back the new key up apart from your database
backups — losing it loses the card text for good ([backup.md](backup.md#the-data-encryption-key)).

If you would rather supply your own key, set `DATA_ENCRYPTION_KEY` (32 or more
characters; `openssl rand -base64 48`) in the container's environment **before**
the first boot of this version. A value in the environment wins over the one in
`secrets.json`. A value shorter than 32 characters stops the container at
startup — when it gets to migrations — with a message naming the variable. Decide before you use cards: once
card data exists, changing the key is not supported, and text written under the
old one shows as "Can't be read with the current key".

Your `/config` folder is the installation. The image is disposable.

## What happens on the first boot of a new version

`init-migrate` runs `prisma migrate deploy` before the app is allowed to start.
If a migration fails, the app **does not start** — the container stops with the
error rather than serving requests against a schema it doesn't match. That is
deliberate: a half-migrated database serving traffic is worse than a container
that is plainly down.

If that happens, the log line names the migration. Restore your backup and open
an issue with that name.

## Holiday cards

The release that added holiday cards is additive: five new tables and a few
new columns, nothing existing changes, and every existing row reads as before.
The default card types (Merry Christmas, Happy Holidays, Happy Hanukkah) are
added to every account at that first boot. Mailing addresses on people are still
plain text; only card text is encrypted.

An internet-facing install should set `DISABLE_SIGNUP=true` once its accounts
exist; it ships `false`.

## Existing accounts and the first-run wizard

The release that added the setup wizard also added an `onboardingCompletedAt`
column, and its migration backfills every existing account. Upgrading does not
drag anyone back through setup — the wizard is only ever shown to accounts
created after the upgrade.

## Downgrading

Only safe back to a version with the same schema. If you must go further back,
restore the `/config` folder from a backup taken on that version, and run the
image you tagged before upgrading ([going back](#going-back)). Pointing an
older image at a newer database is not supported and will fail at startup rather
than corrupt anything.
