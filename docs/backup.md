# Backing up and restoring

Everything worth keeping is under `/config`. The bundled container also creates
a consistent SQL backup automatically, but that dump complements rather than
replaces a copy of the entire volume.

| Path | Why it matters |
| --- | --- |
| `db/` | The database. Everything you've recorded. |
| `uploads/` | Contact avatars. The database stores only their generated paths, so the directory and database must be backed up and restored together. |
| `secrets.json` | The session signing key, **the database password** and the **data encryption key**. Without the first two, a restored `db/` cannot be opened; without the third, the holiday card text in it cannot be read. See [the data encryption key](#the-data-encryption-key). |
| `backups/` | The automatic SQL dumps described below. They hold the database only — not `uploads/`, and not `secrets.json`. |
| `logs/`, `cache/` | Not worth keeping. |

## The data encryption key

Holiday card text is encrypted in the database under `DATA_ENCRYPTION_KEY`
(names, notes, messages, from lines and the return address; mailing addresses
are not encrypted). The key is either the environment variable you set or the
`dataEncryptionKey` the container generated into `secrets.json`.

**Losing the key loses that text permanently.** There is no recovery, and a
restored database without it shows the card text as "Can't be read with the
current key".

**Back the key up apart from your database backups.** That is the point of
encrypting at all: a dump or a copy of `db/` that sits next to the key it needs
is no better protected than plain text. The automatic dumps in `backups/` do not
contain `secrets.json`, so a dump alone restores everything *except* the key;
keep a copy of `secrets.json` (or of the value you supplied) in a password
manager or another place a thief of the backup would not also reach. A backup of
the whole `/config` volume does carry the key beside the database, so encrypt
that destination.

Restoring a dump onto a new installation: put the same key back first (supply it
as `DATA_ENCRYPTION_KEY`, or restore `secrets.json`). A new installation left to
generate its own key cannot read card text written under the old one, and
changing the key after card data exists is not supported.

## Automatic database dumps

The `svc-backup` s6 service starts only after MariaDB is ready and migrations
have completed. It runs daily at `BACKUP_TIME` (default `02:00`) in the
container's `TZ` and writes:

```text
/config/backups/personalcrm-YYYYMMDDTHHMMSSZ.sql.gz
```

`mariadb-dump --single-transaction --quick` gives a transactionally consistent
snapshot without stopping the app (the application tables use InnoDB). Output
is first written as a hidden/partial file on the same filesystem and renamed
only after both the dump and gzip succeed, so consumers see either the old
backup or a complete new one. An advisory file lock rejects overlapping manual and scheduled runs. Failures go to `docker logs personalcrm` with a `[backup]`
prefix; partial output and the mode-`0600` temporary client file are removed.

Before dumping, the service requires `BACKUP_MIN_FREE_MB` MiB free (default
`512`). This is a starting-space guard, not a quota guarantee: a database can
still grow or consume more than the remaining space. On any failure, existing
completed backups are retained. Monitor the container log and filesystem; the
service does not send notifications.

After a successful dump, completed dumps older than
`BACKUP_RETENTION_DAYS` (default `30`) are deleted. Age is based on file mtime
and means strictly older than the configured whole-day threshold. Retention
covers SQL dumps only, not uploads or `secrets.json`.

Run an extra backup at any time:

```bash
docker exec personalcrm s6-setuidgid abc /etc/s6-overlay/scripts/backup-now
```

The service and manual command run as the `PUID`/`PGID`-backed `abc` account, so
published files have the configured host ownership. Database credentials are
read from `DATABASE_URL` (or generated secrets for bundled MariaDB), written to
a short-lived mode-`0600` MariaDB option file, and never placed in process
arguments or logs. That file lives under `/run` — volatile storage, not the
`/config` volume the dumps are published on — so a run killed outright, or a
host that loses power, cannot leave the password sitting next to the backups
for a host-level sync job to copy. Each run also sweeps anything an earlier
one left behind. The directory is created and handed to the `PUID`/`PGID`
account during startup, because `/run` belongs to root and the backup does not
run as root; `BACKUP_RUNTIME_DIR` points it elsewhere, at a path you have made
writable by that account.

The dump connects the way the application does, not merely to the same host.
A `socket=` in `DATABASE_URL` is used as a socket rather than forced onto TCP,
and `sslcert=` becomes `ssl-ca` with server-certificate verification on unless
`sslaccept=accept_invalid_certs` says otherwise. Pool sizing and timeouts —
`connection_limit`, `pool_timeout`, `connect_timeout`, `socket_timeout` — say
nothing about how to connect and are ignored. Any other connection option makes
the backup **stop with a message naming it** rather than connect on weaker
terms than the application; the names are printed, never the values.

A client identity for mutual TLS works too. Prisma takes `sslidentity=` as a
PKCS#12 bundle and the MariaDB client will not read one, so the backup unpacks
it into the certificate and key the client wants, using `sslpassword=` if the
bundle has one. Both PEM files are written mode `0600` beside the option file in
the volatile runtime directory and deleted with it when the run ends; the
passphrase reaches `openssl` through a file rather than its command line,
because arguments are readable from `/proc`. A bundle that cannot be opened
stops the run and names the file, so a wrong `sslpassword` is a message rather
than a backup that quietly connects without the identity.

> **Backups are not encrypted.** SQL dumps can contain every private note and
> stored application secret. Files are mode `0600`, but anyone with host/root
> access can read them. Holiday card text inside a dump is encrypted, but
> everything else, mailing addresses included, is plain text. Encrypt the host
> backup or destination and restrict `/config`; copying only `backups/` also omits
> uploads and `secrets.json`.

## Restore a SQL dump

Test restores in a disposable MariaDB 11 server first. For an in-place bundled
restore, prevent web traffic and stop only the app service while MariaDB remains
available:

1. Keep a safety copy of the current `/config`, including the selected dump.
2. Put the site behind maintenance mode, then stop the application service:

   ```bash
   docker exec personalcrm s6-svc -d /run/service/svc-app
   docker exec personalcrm s6-svc -d /run/service/svc-backup
   ```
3. Remove the existing database and import the dump through the local root
   socket (root socket authentication needs no password):

   ```bash
   docker exec personalcrm mariadb --socket=/run/mysqld/mysqld.sock \
     -e 'DROP DATABASE IF EXISTS personalcrm'
   gzip -dc personalcrm-20260902T020000Z.sql.gz | \
     docker exec -i personalcrm mariadb --socket=/run/mysqld/mysqld.sock
   ```

   For an external database, stop app traffic and use that server's
   administrator-approved clean-database procedure and client option file;
   never put its password on the command line.
4. Restore the matching `uploads/` and `secrets.json` from the volume backup.
   `secrets.json` carries the data encryption key. Without that key (or the same
   value supplied as `DATA_ENCRYPTION_KEY`) holiday card text restores but cannot
   be read. A `secrets.json` backed up before the key existed has none, so the
   container generates a new one, which cannot read card text written since.
5. Restart the container. Startup migrations safely advance an older restored
   schema.
6. Sign in and verify representative contacts, private records, interactions,
   and attachments before declaring the restore usable.

The dump includes `CREATE DATABASE`/`USE` statements for the configured database.
An external-database operator should restore into an isolated server or edit a
copy deliberately if the test database must use another name.

`--databases` dumps every table, `_prisma_migrations` included, so restoring a
dump taken before an upgrade rewinds the ledger with the schema and step 5
re-applies the same migrations to the same data. That is what keeps the
same-owner key repair honest across a restore: a pre-upgrade dump can carry a
row joining two accounts — `mariadb-dump` writes `SET FOREIGN_KEY_CHECKS=0`, so
the constraint does not stop it going back in — and the migration that adds the
key removes it again on the way through. See
[data-model.md](data-model.md#same-owner-foreign-keys).

## Whole-volume backup

For the simplest complete backup, stop the container and copy all of `/config`:

```bash
docker stop personalcrm
tar czf personalcrm-config-$(date +%F).tar.gz -C /path/to/appdata personalcrm
docker start personalcrm
```

That captures the live database directory, the uploads, `secrets.json` and the
automatic dumps together. Stopping first is the point: never filesystem-copy
`/config/db` while MariaDB is running.

### A dump on demand, container running

The scheduled dump above is the supported way to do this, and it can be run at
any moment without waiting for `BACKUP_TIME`:

```bash
docker exec personalcrm s6-setuidgid abc /etc/s6-overlay/scripts/backup-now
```

`--single-transaction` is what makes that consistent without locking — for the
database. The copy of `uploads/` is a separate step, and nothing holds avatars
still between the two: a photo replaced or removed in that gap is referenced
by one and absent from the other. What that costs on restore is exactly one
thing: that person shows their initials instead of a photo, and uploading one
again fixes it. Nothing else is affected. If you want the avatars exact as
well, take the stopped-container backup above.

On an external database the scheduler still runs and still writes to
`/config/backups`, reading its credentials from `DATABASE_URL`; `/config` then
holds `uploads/`, `secrets.json` and those dumps.

## Restoring

Onto a fresh container:
