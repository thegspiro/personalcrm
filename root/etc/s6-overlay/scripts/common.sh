#!/usr/bin/env bash
# Shared helpers for the s6 service scripts.
#
# Sourced, never executed. Everything here must be idempotent — s6 runs the
# oneshots on every container start, not just the first.

DB_NAME="${DB_NAME:-personalcrm}"
DB_USER="${DB_USER:-personalcrm}"
SECRETS_FILE="${SECRETS_FILE:-/config/secrets.json}"

# True when the operator pointed the app at their own MariaDB/MySQL server.
using_external_database() {
    [[ -n "${DATABASE_URL:-}" ]]
}

# Read one field out of /config/secrets.json.
read_secret() {
    local key="$1"
    node -e '
      const fs = require("node:fs");
      try {
        const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const value = data[process.argv[2]];
        if (typeof value === "string" && value) process.stdout.write(value);
      } catch { /* handled by the caller checking for empty output */ }
    ' -- "${SECRETS_FILE}" "${key}"
}

# Create /config/secrets.json on first boot with a random database password,
# session-signing secret and data encryption key. All three stay put across
# upgrades, so sessions survive a container replacement, the database keeps
# working and encrypted card data stays readable.
#
# The early return requires every generated secret, not just the first one: an
# install that predates dataEncryptionKey has an authSecret and would otherwise
# never be given the key. Existing values are never regenerated.
#
# That makes the first boot after an upgrade rewrite a file every existing
# install depends on, so the write is atomic: a temporary file, fsynced, given
# its owner and mode, then renamed over the original. A full disk or a kill
# part-way leaves the old file whole, never an empty one that the next boot
# would read as a fresh install and fill with a new database password and
# authSecret.
#
# A file that exists but is not a JSON object is refused, never replaced:
# regenerating it would lock the app out of its own database and make every
# card encrypted under the old key unreadable. A missing or zero-length file is
# the fresh-install path.
ensure_secrets() {
    if [[ -s "${SECRETS_FILE}" ]]; then
        if ! node -e '
          const fs = require("node:fs");
          try {
            const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
            process.exit(data && typeof data === "object" && !Array.isArray(data) ? 0 : 1);
          } catch { process.exit(1); }
        ' -- "${SECRETS_FILE}"; then
            echo "[secrets] ${SECRETS_FILE} is not valid JSON; refusing to start rather than replace the secrets it holds. Restore it from a copy, or move it aside to start over with new secrets (the database password and encryption key it held would be lost)." >&2
            exit 1
        fi
        if [[ -n "$(read_secret authSecret)" ]] && [[ -n "$(read_secret dataEncryptionKey)" ]]; then
            return 0
        fi
    fi

    echo "[secrets] generating ${SECRETS_FILE}"
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const crypto = require("node:crypto");
      const [file, uid, gid] = process.argv.slice(1);
      const tmp = `${file}.tmp`;

      // Missing or empty is a fresh install; anything else was checked above
      // and must parse. Never fall back to {} on a parse error.
      let data = {};
      if (fs.existsSync(file) && fs.statSync(file).size > 0) {
        data = JSON.parse(fs.readFileSync(file, "utf8"));
      }
      if (!data.dbPassword) data.dbPassword = crypto.randomBytes(24).toString("base64url");
      if (!data.authSecret) data.authSecret = crypto.randomBytes(48).toString("base64url");
      if (!data.dataEncryptionKey) data.dataEncryptionKey = crypto.randomBytes(48).toString("base64url");

      // A leftover temporary file from an interrupted boot would keep its old
      // mode through a plain open, so it goes first.
      fs.rmSync(tmp, { force: true });
      const fd = fs.openSync(tmp, "wx", 0o600);
      try {
        fs.writeSync(fd, JSON.stringify(data, null, 2) + "\n");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.chownSync(tmp, Number(uid), Number(gid));
      fs.chmodSync(tmp, 0o600);
      fs.renameSync(tmp, file);
      // The rename itself is durable only once the directory is synced.
      const dir = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
    ' -- "${SECRETS_FILE}" "${PUID:-99}" "${PGID:-100}" || {
        echo "[secrets] could not write ${SECRETS_FILE}; the previous file, if any, is unchanged" >&2
        exit 1
    }
}

# Resolve DATABASE_URL, AUTH_SECRET and DATA_ENCRYPTION_KEY, then publish them
# to the rest of the s6 supervision tree via the container environment
# directory.
export_runtime_env() {
    ensure_secrets

    if ! using_external_database; then
        local password
        password="$(read_secret dbPassword)"
        if [[ -z "${password}" ]]; then
            echo "[env] could not read the database password from ${SECRETS_FILE}" >&2
            exit 1
        fi
        # The password is URL-encoded: base64url can't produce reserved
        # characters, but an operator-supplied one could.
        #
        # `--` is not decoration. base64url's alphabet includes `-`, so roughly
        # one generated password in sixty-four starts with one, and node reads
        # that as an option it does not have: "node: bad option: -JRaFy...",
        # exit 9, and the container refuses to boot on a fresh volume. It fails
        # only for the unlucky, which is the worst way for it to fail.
        local encoded
        encoded="$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' -- "${password}")"
        export DATABASE_URL="mysql://${DB_USER}:${encoded}@127.0.0.1:3306/${DB_NAME}"
    fi

    if [[ -z "${AUTH_SECRET:-}" ]]; then
        AUTH_SECRET="$(read_secret authSecret)"
        export AUTH_SECRET
    fi

    # An operator-supplied key wins, as AUTH_SECRET does. Compose passes an unset
    # variable through as empty, which `-z` reads as absent.
    if [[ -z "${DATA_ENCRYPTION_KEY:-}" ]]; then
        DATA_ENCRYPTION_KEY="$(read_secret dataEncryptionKey)"
        export DATA_ENCRYPTION_KEY
    fi
    # Refuse a short key here, at boot, rather than at first use: the card
    # feature would otherwise just report itself unavailable. The value is never
    # printed.
    if [[ -n "${DATA_ENCRYPTION_KEY}" && ${#DATA_ENCRYPTION_KEY} -lt 32 ]]; then
        echo "[env] DATA_ENCRYPTION_KEY is shorter than the 32-character minimum; set a longer one or leave it empty to have one generated" >&2
        exit 1
    fi

    # Publish to the container environment directory as well, so `docker exec`
    # sessions and any later service see the same values. Best-effort: each
    # service computes these itself, so this is a convenience, not a dependency.
    if mkdir -p /run/s6/container_environment 2>/dev/null; then
        printf '%s' "${DATABASE_URL}" > /run/s6/container_environment/DATABASE_URL || true
        printf '%s' "${AUTH_SECRET}" > /run/s6/container_environment/AUTH_SECRET || true
        printf '%s' "${DATA_ENCRYPTION_KEY}" > /run/s6/container_environment/DATA_ENCRYPTION_KEY || true
    fi
}
