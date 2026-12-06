#!/usr/bin/env bash
set -euo pipefail

PERSIST_CRONTAB="/pi-agent/crontab.txt"

# Restore persisted user crontab across container restarts and image rebuilds.
if [ -s "$PERSIST_CRONTAB" ]; then
  /usr/bin/crontab.real "$PERSIST_CRONTAB" || true
fi

# Start Linux cron daemon automatically so container crontabs run out of the box.
cron

exec "$@"
