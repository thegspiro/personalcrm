#!/usr/bin/env bash
# Wait for the container's health endpoint to report the database up.
#
#   wait-healthy.sh <container> [attempts]
#
# Exits 0 once healthy, 1 if it never is within `attempts` tries two seconds
# apart (default 90), or as soon as the container has stopped running, since
# a container that exited will not become healthy by waiting.
set -uo pipefail
container="$1"
attempts="${2:-90}"

for attempt in $(seq 1 "${attempts}"); do
    if curl -fsS http://127.0.0.1:3000/api/health 2>/dev/null | grep -q '"database":"up"'; then
        echo "healthy after ${attempt} attempt(s)"
        exit 0
    fi
    if [[ "$(docker inspect -f '{{.State.Running}}' "${container}" 2>/dev/null)" != "true" ]]; then
        echo "${container} is not running" >&2
        exit 1
    fi
    sleep 2
done
echo "${container} never reported healthy" >&2
exit 1
