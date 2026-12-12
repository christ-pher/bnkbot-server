import { createHash } from "node:crypto";

const paused = "# BNK-PAUSED: ";

export function parseContainerCrons(agentId: string, text: string) {
  const revision = createHash("sha256").update(text).digest("hex");
  return text.split(/\r?\n/).flatMap((source, index) => {
    const enabled = !source.startsWith(paused);
    const line = (enabled ? source : source.slice(paused.length)).trim();
    if (!line || line.startsWith("#") || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) return [];
    const match = line.match(/^(@\S+|\S+(?:\s+\S+){4})\s+(.+)$/);
    if (!match) return [];
    const id = createHash("sha256").update(JSON.stringify([agentId, index, line])).digest("hex");
    return [{ id, agentId, enabled, schedule: match[1], command: match[2], raw: source.trim(),
      lineNumber: index + 1, revision }];
  });
}

type Entry = ReturnType<typeof parseContainerCrons>[number];

export function publicSchedule({ id, agentId, enabled, schedule, command }: Entry) {
  return { id, agentId, enabled, schedule, command };
}

// Only server-derived positions and hashes enter the shell. The wrapper persists
// the installed table after crontab validates it, including paused comments.
export function toggleScript(entry: Entry) {
  const edit = entry.enabled ? `s/^/${paused}/` : `s/^${paused}//`;
  return `set -eu
file=/pi-agent/crontab.txt
exec 9>/pi-agent/.bnk-cron.lock
flock -w 5 9
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
/usr/bin/crontab.real -l > "$tmp"
cmp -s "$tmp" "$file" || exit 42
echo "${entry.revision}  $tmp" | sha256sum -c --status || exit 42
sed -i '${entry.lineNumber}${edit}' "$tmp"
/usr/bin/crontab "$tmp"
cmp -s "$tmp" "$file"`;
}
