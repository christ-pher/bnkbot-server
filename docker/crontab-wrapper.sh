#!/usr/bin/env bash
set -uo pipefail

PERSIST_CRONTAB="/pi-agent/crontab.txt"

rc=0
/usr/bin/crontab.real "$@" || rc=$?

if [ $rc -eq 0 ] && [ -d /pi-agent ]; then
  if out=$(/usr/bin/crontab.real -l 2>/dev/null); then
    printf '%s\n' "$out" > "$PERSIST_CRONTAB"
    chmod 644 "$PERSIST_CRONTAB" 2>/dev/null || true
  else
    rm -f "$PERSIST_CRONTAB"
  fi
fi

exit $rc
