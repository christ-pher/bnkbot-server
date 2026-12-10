#!/usr/bin/env bash
set -euo pipefail

PERSIST_CRONTAB="/pi-agent/crontab.txt"

# Restore persisted user crontab across container restarts and image rebuilds.
if [ -s "$PERSIST_CRONTAB" ]; then
  /usr/bin/crontab.real "$PERSIST_CRONTAB" || true
fi

# Propagate container TZ into /etc/environment so Debian cron jobs inherit the VM timezone.
if [ -n "${TZ:-}" ]; then
  if [ -f /etc/environment ]; then
    grep -v '^TZ=' /etc/environment > /tmp/bnk-env.tmp 2>/dev/null || true
    printf 'TZ=%s\n' "$TZ" >> /tmp/bnk-env.tmp
    mv /tmp/bnk-env.tmp /etc/environment 2>/dev/null || true
  else
    printf 'TZ=%s\n' "$TZ" > /etc/environment 2>/dev/null || true
  fi
fi

# Start Linux cron daemon automatically so container crontabs run out of the box.
cron

exec "$@"
