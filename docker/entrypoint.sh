#!/usr/bin/env bash
set -euo pipefail

PERSIST_CRONTAB="/pi-agent/crontab.txt"

# Restore persisted user crontab across container restarts and image rebuilds.
if [ -s "$PERSIST_CRONTAB" ]; then
  /usr/bin/crontab.real "$PERSIST_CRONTAB" || true
fi

# Configure container /etc/localtime, /etc/timezone, and /etc/environment from TZ so
# shell commands, Pi, Chrome, and Debian cron all run in the configured timezone.
if [ -n "${TZ:-}" ]; then
  if [ -f "/usr/share/zoneinfo/$TZ" ]; then
    ln -snf "/usr/share/zoneinfo/$TZ" /etc/localtime 2>/dev/null || true
    printf '%s\n' "$TZ" > /etc/timezone 2>/dev/null || true
  fi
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
