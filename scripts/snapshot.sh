#!/usr/bin/env bash
# Offline only. Stop the daemon and all workspace writers first.
set -euo pipefail
umask 077
[[ $# == 3 ]] || { echo "Usage: $0 backup DATA NEW_ARCHIVE | restore ARCHIVE NEW_DIRECTORY" >&2; exit 2; }
src="$(realpath -e -- "$2")"
dst="$(realpath -m -- "$3")"
[[ ! -e "$3" && ! -L "$3" && "$dst" != "$src"/* ]] || { echo "Choose an unused destination outside the source." >&2; exit 1; }
tmp="$(mktemp -d -- "$(dirname "$dst")/.snapshot-XXXXXXXX")"
trap 'rm -rf -- "$tmp"' EXIT
args=(--no-symkey-cache)
if [[ -n "${BNK_PASSPHRASE_FILE:-}" ]]; then
  args+=(--batch --pinentry-mode loopback --passphrase-file "$BNK_PASSPHRASE_FILE")
fi
case "$1" in
  backup)
    test -f "$src/agents.json"
    tar -C "$src" -czf - . | gpg "${args[@]}" --symmetric --cipher-algo AES256 --output "$tmp/archive"
    ln "$tmp/archive" "$dst"
    ;;
  restore)
    gpg "${args[@]}" --output "$tmp/payload" --decrypt "$src"
    mkdir "$tmp/data"
    tar --no-same-owner -C "$tmp/data" -xzf "$tmp/payload"
    test -f "$tmp/data/agents.json"
    mv -Tn "$tmp/data" "$dst"
    test ! -d "$tmp/data"
    ;;
  *) exit 2 ;;
esac
