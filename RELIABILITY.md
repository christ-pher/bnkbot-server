# Operations and recovery

Use Node 24, npm, Bun for the nested relay tests, GNU tar and GnuPG. Install dependencies in each checkout with npm ci. From the server checkout, run the following with the path to the matching mobile checkout.

```sh
bash scripts/check.sh ../mobile-work
```

This runs both type checks, daemon and relay tests, mobile lint and tests, contract checks and a cross-repository test. The cross-repository test starts a loopback daemon with temporary data and a local model stub. It exercises the actual mobile HTTP client and a WebSocket. To sync changes to the operations contract or ServerEvent union, run `node scripts/contracts.mjs ../mobile-work --write` and review the mobile diff.

## Deployment

Update the daemon before the app. The daemon exposes the new Activity APIs to admins. Health returns inference configuration immediately. Read /api/models for live availability. Discovery is cached for ten seconds and explicit sync requests refresh it. Docker availability on health reflects startup. Individual container statistics remain available in the agent inspector.

Run history starts on installation. activity.sqlite records model, tool names, reported tokens and timing. Active background jobs and group turns can be interrupted by a restart. Review the thread and any external effects before resubmitting. Interrupted jobs are never automatically replayed. Steering messages during a turn share the running turn. The app shows the 200 most recent entries. Cron results remain in the existing per-job history. The profile timezone drives both predictions and execution. A skipped local minute does not run and a repeated local minute can run twice.

The canonical push relay lives under push-relay in this repository. Muting applies to agent-tagged push notifications across registered devices. Explicit test notifications bypass mute.

## Backup and restore

Stop the service and all processes writing to its data directory before making a snapshot. Run as an account that can read every workspace file. The encrypted archive contains the data directory including the vault key, encrypted vault, model settings, SQLite databases, sessions and workspace files. Keep the passphrase separate. Back up any external mounts, Docker volumes, service environment and remote relay configuration separately.

```sh
scripts/snapshot.sh backup ./data /secure/backups/bnk-2026-12-12.gpg
scripts/snapshot.sh restore /secure/backups/bnk-2026-12-12.gpg ./data-review
```

GnuPG prompts interactively or accepts a protected passphrase file via BNK_PASSPHRASE_FILE. Restore only trusted archives. The destination must be new. Validate the restored directory before switching BNK_DATA_DIR. Keep the old directory until the replacement is verified.

Malformed critical JSON stops initialization. A missing file still uses its first-run default. Inspect the named file and its .bak and .bak.2 copies before restoring. Those copies cover agent, group, task, schedule, profile, inference and search metadata. They do not cover the full workspace. Preserve unreadable originals for diagnosis. A startup failure must be diagnosed in the service log because the daemon cannot serve the app until initialization succeeds.

## Browser operations

The full check also needs Docker. It builds the separate `bnk-browser-additive:isolated` image and uses disconnected containers with local fixtures. It runs the general browser suite, browser controls and the authenticated mobile client integration. The general suite excludes the access challenge and external doctor checks. To run only the non-browser checks, set `BNK_SKIP_BROWSER=1`.

The browser inspector needs an admin token, a Docker agent and a protocol 2 image. It reports mismatches and lets an administrator request an upgrade when the agent and browser are idle. Pending upgrades and recent command records are in memory. A daemon restart loses this state. Verify uncertain effects before repeating a command.

### Session behavior

- Plain names share the interactive profile and its login state. Closing one collection leaves tabs in other collections open. Dialog preferences and download lists belong to the collection.
- Prefix a name with `isolated-` for a separate persistent profile. Scheduled work and groups use the reserved prefixes `scheduled-` and `group-`. Names starting with `research-` and `sensitive-` use temporary profiles removed on close. Up to four profiles can run concurrently.
- An unnamed standalone script retains the original interactive profile behavior and requires the browser to release it first. Named scripts use a separate directory under `/pi-agent/browser-scripts`. Select one using `--profile-name`.
- Screenshots and previews mask form inputs and `[data-private]`/`[data-sensitive]` elements across frames, and vault secrets are redacted from text output. Explicit `sensitive-*` sessions additionally disable screenshots, previews, checkpoints and PDF export. Use separate agents for different trust boundaries. Browser profiles share the container and operating system account.
- The explicit handoff action pauses the session for user review. A preview tap requires a paused session, a fresh still image and confirmation. Resuming does not replay previous actions.

### Shared and local skills

Publish reviewed procedures as `shared-<name>.md` files in the server data directory under `shared-skills`. The YAML header starts with a matching name and a one-line description. Workspace sync tracks the installed versions in `.managed.json`. Locally changed copies take precedence during sync. Use `local-<name>` for additions to managed instructions.

Use the skill manager's history and read actions to inspect saved revisions. Rollback restores a local revision and archives the current file. Archives and the local change ledger live under the agent's skills directory. Keep secrets out of both.
