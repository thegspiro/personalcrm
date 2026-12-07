# Troubleshooting

Start here:

```bash
docker logs --tail 50 personalcrm
curl -s http://127.0.0.1:3000/api/health
```

`/api/health` answers three questions at once:

```json
{"status":"ok","database":"up","setup":"pending","latencyMs":3,"uptimeSeconds":42}
```

| Field | Meaning |
| --- | --- |
| `status` | `ok`, or `error` when the database can't be reached. The message is deliberately generic — the endpoint is unauthenticated and the driver's own message quotes the connection string. Look for `[health] database unreachable` in the container log for the real reason. |
| `database` | `up` / `down`. |
| `setup` | `pending` until the first account exists, then `complete`. |

A 503 here is also what makes Docker's healthcheck restart the container when
MariaDB never comes up.

## The container stops immediately

The preflight check refuses to start on a configuration that cannot work. The
log names which:

| Message | Fix |
| --- | --- |
| `APP_URL="…" is not an absolute http(s) URL` | Use a full URL: `https://crm.example.com`, not a bare hostname or path. |
| `DATABASE_URL is set but is not a mysql:// URL` | Use `mysql://user:password@host:3306/personalcrm`, or leave it empty for the bundled database. |
| `PORT="…" is not a number` | Set a port number, or unset it. |
| `/config is not writable` | Check the volume mapping, and that `PUID`/`PGID` own the folder on the host. |

Warnings — a bad `TZ`, an unset `APP_URL`, plain `http` on a real hostname —
are printed and startup continues.

Two later steps also stop the boot with a message of their own:

| Message | Fix |
| --- | --- |
| `[env] DATA_ENCRYPTION_KEY is shorter than the 32-character minimum` | The key you supplied is too short. Set one of 32 or more random characters (`openssl rand -base64 48`), or remove the variable so the container uses the one in `secrets.json`. Changing the key once cards exist makes their text unreadable; if you had one before, put that one back. |
| `[secrets] /config/secrets.json is not valid JSON; refusing to start…` | The file was damaged — often a hand edit or a copy cut short. Restore it from a backup copy of `/config`. Do not just delete it unless you mean to start over: a new file has a new database password (the bundled database will refuse it), signs everyone out, and carries a new encryption key under which existing card text cannot be read. |

## The Cards page says holiday cards are unavailable

"Card data is encrypted, and this installation has no encryption key
configured." The app has no usable `DATA_ENCRYPTION_KEY`: none is set, or it is
shorter than 32 characters. The container always provides one — from
`/config/secrets.json`, or your own variable, refusing a short one at boot — so
this is usually the app run outside the container, as in development. Set
`DATA_ENCRYPTION_KEY` in its environment to the key the cards were written
with (`dataEncryptionKey` in `secrets.json`, if they came from the container)
and restart. Nothing stored was changed while it was missing.

## A card says "Can't be read with the current key"

That value was written under a different `DATA_ENCRYPTION_KEY` — usually the
key was changed, or a database was restored without the `secrets.json` it was
written with. It is kept exactly as stored and never overwritten unless you
type it in again. Put the original key back and restart, and every such value
reads again; there is no other way to recover it. See
[backup.md](backup.md#the-data-encryption-key).

## Signing in doesn't stick

You enter the right password and land back on the login page, with nothing in
the logs.

This is almost always `APP_URL`. Session cookies are marked `secure` only when
`APP_URL` starts with `https://`. If you reach the app over HTTPS through a
reverse proxy but `APP_URL` says `http://`, the browser is handed a cookie it
won't send back. Set `APP_URL` to the `https://` address you actually use and
restart. The preflight check warns about this case on boot.

## `/setup` sends me to the login page

An account already exists. `/setup` only opens on an instance with no accounts —
that's what stops a public instance being claimed by whoever finds it first.

If you've lost the password to the only account, there is currently no reset
flow. Do not use security questions, print a reset token in logs, or delete the
`User` row: deletion cascades through the account's data. Restore a known-good
backup. A future self-hosted recovery flow must first have either a trusted,
operator-configured delivery channel or an explicit administrator-assisted
mechanism that authenticates the administrator and never discloses reset
secrets in logs.

## The setup wizard keeps reappearing

The app sends you to `/welcome` until the wizard is finished or skipped. If it
returns every time you land on the dashboard, the write that marks it done is
failing — check `/api/health` for a database that has gone away.

## There's no Install button

Expected on some browsers. Only Chromium — Chrome and Edge — offers a real
install button. iOS Safari has no install API, so **Settings → App** shows the
Share → Add to Home Screen steps instead; it must be Safari, as Chrome and
Firefox on iOS cannot install. Desktop Firefox cannot install web apps at all,
and says so rather than showing a button that does nothing.

Installing also requires the page be served over HTTPS, or from `localhost`.
Over plain `http` on a LAN address no browser will offer it.

## Reminders aren't arriving

The scheduler runs once at startup and then at the top of every hour. Each
attempt that fails writes one line to the container log with the reason:

```bash
docker logs personalcrm 2>&1 | grep '\[reminders\]'
```

```
WARN  [reminders] delivery failed channel=cm… kind=GOTIFY policy=DAILY_DIGEST attempt=1 maxAttempts=5 reason="connect ECONNREFUSED 127.0.0.1:80" retryAt=…
INFO  [reminders] delivery pass finished sent=0 failed=1
```

`gaveUp=true` means that reminder has used all its attempts; `paused=true`
means the channel has now been paused and will be tried once a day until
something gets through. The line never names who the reminder was for. The same
reason is on the channel's card under Settings → Reminders.

No `[reminders]` line at all means nothing was attempted. The daily digest is
on by default and is sent even when nothing is due, after the digest hour
(08:00 unless changed) in the account's timezone — not the container's `TZ`.
If a whole day passes without one, check the digest switch and the timezone in
Settings, and that the channel is switched on.

For a channel on your own network (Gotify, ntfy, a webhook):

- **`127.0.0.1` and `localhost` are the container itself**, not the machine
  running it. Use the host's LAN address (`http://192.168.1.20:8080`), or the
  other container's name if both are on the same user-defined Docker network.
- **Only an administrator's channel may use a private address.** The first
  account created is the administrator; a member's channel pointed at a LAN
  address is refused, either when it is saved or when it is sent.
- **The test button uses the same sender as the scheduler**, so a channel that
  passes the test will connect for scheduled reminders too.

## An offline page is showing me old data

That's the point of the banner — it says how old the copy is. Only pages with
nothing private on them are ever stored, storage is off by default and opted
into per page, and everything is wiped when you lock the app or sign out.
Reconnect and the live page replaces it.

## Migrations fail on startup

The app deliberately refuses to run against a schema it doesn't match, so the
container stops. The log names the migration that failed. Restore your backup
and open an issue with that name — see [upgrade.md](upgrade.md).
