import fs from "node:fs";
import path from "node:path";

export interface BuiltInSkill {
  name: string;
  content: string;
}

export const DEFAULT_BNK_SKILLS: BuiltInSkill[] = [
  {
    name: "bnk-brain",
    content: `---
name: bnk-brain
description: Query and update your persistent SQLite + FTS5 brain database (memories, lessons, past episodes/turns, entities) for fast, low-token recall. Trigger BEFORE asking the user to repeat prior context, before guessing server/repo/project details, or whenever you learn durable facts or infrastructure details.
---

# BNK SQLite Brain (\`/pi-agent/brain.db\`)

Your long-term memory lives in a persistent SQLite + FTS5 database instead of bloating chat context or \`AGENTS.md\`. Every completed turn is auto-indexed into \`episodes\`, so past work stays searchable even after compaction or a new session.

## Schema
- \`memories(id, category, topic, content, confidence, source, recall_count, created_at, updated_at)\`
  - \`category\`: \`preference\` | \`fact\` | \`infra\` | \`rule\` | \`project\`
- \`lessons(id, domain, trigger_pattern, mistake_or_context, takeaway, skill_ref, applied_count, created_at, updated_at)\`
- \`episodes(id, title, user_prompt, summary, outcome, tags, tools_used, created_at)\`
- \`entities(id, kind, name, attributes_json, notes, updated_at)\`
  - \`kind\`: \`server\` | \`repo\` | \`service\` | \`url\` | \`person\` | \`credential_ref\`
- \`brain_fts(source_table, row_id, title, body, tags)\` — BM25 full-text index across all 4 tables.

## Recall Workflow (Low-Token First)
1. **Start with FTS5 search** (BM25-ranked, ~200 tokens):
   \`\`\`json
   { "mode": "fts", "query": "proxmox backup vlan", "limit": 6 }
   \`\`\`
   - Use plain keywords (avoid stray punctuation like \`/\`, \`:\`, or \`-\` inside FTS queries).
   - Narrow to one table with \`"table": "lessons"\`, \`"episodes"\`, \`"entities"\`, or \`"memories"\`.
2. **Use read-only SQL** when you need timelines, exact filters, or JSON attributes (always include \`LIMIT\`):
   - Recent turns: \`SELECT id, title, outcome, tools_used, created_at FROM episodes ORDER BY id DESC LIMIT 10\`
   - Known hosts/services: \`SELECT kind, name, attributes_json, notes FROM entities ORDER BY kind, name LIMIT 30\`
   - Domain lessons: \`SELECT id, trigger_pattern, takeaway, skill_ref FROM lessons WHERE domain = 'browser' ORDER BY id DESC LIMIT 10\`

## Writing & Hygiene (\`bnk_brain_write\`)
- **Facts / preferences:** \`action: "memory"\` with concise atomic \`content\`, \`category\`, and \`topic\`.
- **Servers / repos / services / credential refs:** \`action: "entity"\` with \`kind\`, \`name\`, structured \`attributes\`, and \`notes\` (**never** store raw secrets — store only vault key names like \`{"credentialKey": "proxmox"}\`).
- **Stale/wrong rows:** Remove them with \`action: "delete"\`, \`table\`, \`rowId\`.
`,
  },
  {
    name: "bnk-learning",
    content: `---
name: bnk-learning
description: Closed learning loop — distill reusable lessons into brain.db after tricky debugging, environment quirks, or user corrections, and crystallize repeatable multi-step workflows into skills via bnk_manage_skill. Trigger before non-trivial work (to check past lessons) and right after solving a hard problem or receiving a correction.
---

# Closed Learning Loop (Recall -> Execute -> Reflect -> Crystallize)

Get measurably sharper across sessions without growing your system prompt.

## 1. Check Prior Lessons First
Before tackling an unfamiliar or tricky domain, query past lessons:
\`\`\`json
bnk_brain_query({ "mode": "fts", "query": "<domain keywords>", "table": "lessons", "limit": 5 })
\`\`\`

## 2. Record Lessons After Real Friction
Save a \`lesson\` via \`bnk_brain_write\` when you hit a **non-obvious error, environment quirk, API gotcha, or user correction**:
\`\`\`json
{
  "action": "lesson",
  "domain": "python",
  "triggerPattern": "Installing Python CLI packages inside Debian container",
  "mistakeOrContext": "pip rejects system install with externally-managed-environment",
  "takeaway": "Create /workspace/.venv or pass --break-system-packages inside this isolated container"
}
\`\`\`
Skip trivial typos or one-off mistakes that won't recur.

## 3. Crystallize Repeatable Procedures into Skills
When a workflow takes 3+ steps and you'll likely run it again:
1. Check existing skills first: \`bnk_manage_skill({ "action": "list" })\` and \`read\` any close match.
2. **Patch over rewrite:** If an existing custom skill is outdated or incomplete, update it with \`bnk_manage_skill({ "action": "patch", "name": "...", "oldText": "...", "newText": "...", "reason": "..." })\`. (Built-in \`bnk-*\` skills are read-only.)
3. Otherwise create a concise skill (<120 lines) with a clear routing \`description\`, link its name in \`lesson.skillRef\`, and call \`bnk_reload_self\` so Pi advertises it on the next turn.
`,
  },
  {
    name: "bnk-browser",
    content: `---
name: bnk-browser
description: Browse the live web with a built-in stealth Chromium browser (bnk-browse CLI and Playwright). Trigger whenever you need to read JS-rendered sites, check live dashboards, click/fill web forms, take screenshots, or automate web workflows with persistent cookies.
---

# Stealth Chromium Browser (\`bnk-browse\`)

Your container includes Playwright + Chromium and \`bnk-browse\` with stealth patches (\`navigator.webdriver\` masked, realistic Chrome UA/headers) and a persistent profile at \`/workspace/.browser-profile\` so cookies and sessions survive across runs.

## Fast CLI Commands (Run via \`bash\`)
- **Clean LLM-ready Markdown scrape (BEST DEFAULT for reading articles, docs, or product pages):**
  \`bnk-browse markdown "https://example.com" [--max-chars 12000] [--wait-for "<css>"] [--full] [--json]\`
  *(Alias: \`bnk-browse scrape\`)* — Strips navbars, footers, ads, scripts, and cookie modals automatically, converts headings, lists, code blocks, tables, and absolute links into clean Markdown. Pass \`--wait-for ".price"\` to wait for dynamic JS elements, \`--full\` to include nav/footer chrome, or \`--json\` for \`{ title, url, description, markdown, links }\`.
- **Discover URLs on a page / site section (Firecrawl-style \`map\`):**
  \`bnk-browse map "https://example.com" [--limit 100] [--filter "deals"] [--all-origins]\`
  Returns deduplicated JSON \`{ url, count, links: [{ text, href }] }\` (same-origin by default; pass \`--all-origins\` for external links too).
- **Compact interactive snapshot (when you need form inputs & button CSS selectors):**
  \`bnk-browse snapshot "https://example.com" [--max-chars 6000]\`
  Returns JSON with \`title\`, \`url\`, cleaned visible \`text\`, top \`links\`, and interactive \`inputs\`/\`buttons\` with CSS selectors. Never dump raw HTML into context unless debugging markup.
- **Visible text only:**
  \`bnk-browse text "https://example.com" [--max-chars 8000]\`
- **Screenshot:**
  \`bnk-browse screenshot "https://example.com" /workspace/page.png [--full-page]\`
- **Evaluate JS on a page:**
  \`bnk-browse eval "https://example.com" "document.querySelectorAll('h2').length"\`
- **Multi-step Playwright script (click, fill, wait, scrape):**
  \`bnk-browse run /workspace/scripts/flow.mjs\`
  \`\`\`js
  import { launchStealthContext } from "/usr/local/lib/bnk-browser/stealth.mjs";
  const ctx = await launchStealthContext();
  try {
    const page = ctx.pages()[0] || (await ctx.newPage());
    await page.goto("https://example.com", { waitUntil: "domcontentloaded" });
    console.log(await page.title());
  } finally {
    await ctx.close();
  }
  \`\`\`
- **Reset cookies/profile:** \`bnk-browse reset-profile\`

## Authenticated Sites (Pair with Credential Vault)
1. Check/request site credentials via \`bnk_credentials\` (NEVER ask for passwords in chat).
2. Run your login script via \`bnk_credentials({ action: "run", keys: ["mysite"], command: "bnk-browse run /workspace/scripts/login.mjs" })\` reading \`process.env.CRED_MYSITE_USERNAME\` / \`process.env.CRED_MYSITE_PASSWORD\`.
3. Cookies persist in \`/workspace/.browser-profile\`, so later \`bnk-browse\` commands reuse the logged-in session automatically.

## Hard Boundary
- If a site presents a CAPTCHA, Cloudflare Turnstile, or "verify you are human" anti-bot gate, **STOP immediately** and tell the user — never attempt to solve or bypass CAPTCHAs.
`,
  },
  {
    name: "bnk-credentials",
    content: `---
name: bnk-credentials
description: Securely list, request (via private masked iOS modal), and execute commands with passwords, API keys, tokens, or logins from the host encrypted vault. Trigger ALWAYS whenever a task requires authentication, API tokens, SSH/service logins, or secrets.
---

# Secure Per-Agent Credential Vault (\`bnk_credentials\`)

Credentials are encrypted at rest on the host VM (AES-256-GCM) and **never** written to chat history, Pi sessions, \`AGENTS.md\`, \`brain.db\`, or container disk.

## Hard Rules
- **NEVER** ask the user to type or paste a password, API key, or secret token into chat.
- **ALWAYS** check \`bnk_credentials({ "action": "list" })\` first so you don't re-prompt for a credential already in the vault.
- **NEVER** write \`$CRED_*\` values into files inside \`/workspace\`.

## Workflow
1. **List existing credentials (metadata only):**
   \`bnk_credentials({ "action": "list" })\`
2. **Request a missing credential (opens private iOS modal):**
   \`\`\`json
   {
     "action": "request",
     "key": "proxmox",
     "label": "Proxmox API",
     "service": "10.0.20.10:8006",
     "reason": "Query VM status and backups",
     "fields": [
       { "name": "token_id", "label": "Token ID", "secret": false, "placeholder": "root@pam!bnk" },
       { "name": "token_secret", "label": "Token Secret", "secret": true }
     ]
   }
   \`\`\`
   - If the user cancels the modal, acknowledge cleanly and stop the authenticated step without nagging.
   - Optionally store a non-secret \`credential_ref\` entity in \`brain.db\` linking the service URL to key \`"proxmox"\`.
3. **Run commands with ephemeral env vars (auto-redacted output):**
   \`bnk_credentials({ "action": "run", "keys": ["proxmox"], "command": "curl -sk -H \\"Authorization: PVEAPIToken=$CRED_PROXMOX_TOKEN_ID=$CRED_PROXMOX_TOKEN_SECRET\\" https://10.0.20.10:8006/api2/json/nodes" })\`
   - Env vars are named \`CRED_<UPPER_KEY>_<UPPER_FIELD>\` (plus shorthand \`CRED_<UPPER_KEY>\` when a credential has only one field).
   - Raw, URL-encoded, and base64 occurrences of secret values in stdout/stderr are automatically masked as \`[REDACTED]\`.
`,
  },
  {
    name: "bnk-self-extend",
    content: `---
name: bnk-self-extend
description: Build permanent custom Pi TypeScript tool extensions in /pi-agent/extensions/ and hot-reload. Trigger when a user asks for a new first-class tool, reusable API client tool, or custom Pi capability beyond a procedural skill.
---

# Self-Extending Pi Capabilities

- **Skill vs. Extension vs. Pi Package:** Use \`bnk_manage_skill\` for procedural recipes that combine existing tools (\`bash\`, \`bnk-browse\`, \`bnk_credentials\`). Write a Pi extension in \`/pi-agent/extensions/<name>.ts\` when you need a dedicated typed tool or lifecycle hook. To install a community Pi package, run \`PI_CODING_AGENT_DIR=/pi-agent pi install npm:<pkg>\` (or \`git:...\`) and then \`bnk_reload_self\`.
- Extensions in \`/pi-agent/extensions/\` persist across container rebuilds. Never overwrite built-in \`bnk-*.ts\` extensions.

## Minimal Extension Template
\`\`\`ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "my_custom_tool",
    label: "My Custom Tool",
    description: "Clear description of what this tool does and when to call it.",
    parameters: Type.Object({
      query: Type.String({ description: "Input parameter" }),
    }),
    async execute(_id, params) {
      return {
        content: [{ type: "text", text: \`Result for \${params.query}\` }],
        details: {},
      };
    },
  });
}
\`\`\`

After writing the extension, call \`bnk_reload_self({ "reason": "Loaded <name> extension" })\` so it activates on the next turn.
`,
  },
  {
    name: "bnk-workspace",
    content: `---
name: bnk-workspace
description: Organize persistent scripts, projects, and user-uploaded files inside the agent container cleanly. Trigger when inspecting user attachments, creating scripts/projects, or installing packages.
---

# BNK Container Workspace

- **Persistent storage:** \`/workspace\` and \`/pi-agent\` (brain.db, extensions, skills) persist across container restarts and rebuilds. Put durable scripts in \`/workspace/scripts/\` and projects in \`/workspace/<project>/\` rather than \`/tmp\`.
- **User attachments:** Files uploaded from the mobile app arrive in \`/workspace/uploads/\` and are referenced in the user's message. Inspect them directly with \`read\` or \`bash\`.
- **Container packages:** You may install apt, npm, or pip packages freely to solve tasks; remember OS-level installs reset if the container image is rebuilt, so keep project dependencies in \`/workspace\` (e.g. \`.venv\` or \`package.json\`).
`,
  },
  {
    name: "bnk-automations",
    content: `---
name: bnk-automations
description: Choose and manage recurring jobs, event-driven background watchers/monitors, self-wakeups (/pi-agent/bnk-wake), container Linux cron scripts, host-scheduled LLM crons (bnk_manage_cron), and tracked tasks (bnk_manage_tasks). Trigger whenever the user asks to monitor, watch for changes, schedule, check, pause, or automate recurring work.
---

# Automations, Watchers, Cron & Tasks

Pick the lightest mechanism that fits the job — all are visible to the user on your Agent Details screen:
- **Event-driven watchers (BEST for frequent monitoring — zero GPU while polling, instant AI review on change):** Run a lightweight shell/Python script on Linux \`cron\` (e.g. every 1–5 min) that checks prices, stock, APIs, RSS, or logs with **no LLM calls**. Only when it detects a real diff/change, call \`/pi-agent/bnk-wake\` to wake yourself immediately to review it.
- **Lightweight shell checks (no LLM needed at all):** Linux \`cron\` and \`procps\` (\`ps\`, \`pgrep\`, \`free\`) are pre-installed and running automatically inside your container. Put scripts in \`/workspace/scripts/\` and manage entries with \`crontab\` — crontabs automatically persist across container restarts and rebuilds.
- **Intelligent scheduled runs (LLM + tools needed on a fixed schedule):** Use \`bnk_manage_cron\` (\`list\`, \`create\`, \`toggle\`, \`delete\`) with a 5-field cron expression for periodic digests, briefings, or checks that always need AI reasoning (runs serialize cleanly without colliding with active chat).
- **Task tracking:** Use \`bnk_manage_tasks\` (\`list\`, \`create\`, \`complete\`) to manage queued or ongoing work items.
- **Direct phone alerts (rare — mid-run or zero-LLM only):** Every non-silent final reply (chat, cron, task, and \`/wake\`) **already pushes to the user's phone automatically** when your turn finishes — do **not** call \`bnk_notify\` at the end of a turn or you will double-notify the user. Reserve \`bnk_notify({ title, body })\` only for urgent **mid-run** pings during a long multi-minute job, or use \`POST $BNK_INTERNAL_URL/api/agents/$BNK_AGENT_ID/notify\` from zero-LLM shell scripts (e.g. server down / disk full) that don't need AI review.

## Event-Driven Watcher Pattern (\`/pi-agent/bnk-wake\`)
Use this whenever a user wants fast monitoring (deal/stock watchers, server alerts, feed monitors, file/API triggers) without burning local inference tokens when nothing changed:
1. **Poll cheaply:** A script in \`/workspace/scripts/\` runs via container \`crontab\` (or a lightweight loop), compares current state against saved state (e.g. \`/workspace/state.json\` or \`brain.db\`), and exits silently if nothing changed.
2. **Wake yourself only on changes:** Save the detected diff (e.g. \`/workspace/pending_changes.json\`) and invoke \`/pi-agent/bnk-wake\` (it returns \`202\` immediately so your script never hangs):
   - **From Bash / crontab:**
     \`\`\`bash
     /pi-agent/bnk-wake --label "Deal Watcher" --cooldown 30 --if-busy queue \\
       "New stock/price changes detected in /workspace/pending_changes.json — review and alert the user only if legit."
     \`\`\`
   - **From Python:**
     \`\`\`python
     import subprocess
     subprocess.run([
         "/pi-agent/bnk-wake",
         "--label", "Deal Watcher",
         "--cooldown", "30",
         "Price drop detected: Item X is $179 at Store Y (link: ...). Review and alert if worthwhile."
     ], check=False)
     \`\`\`
   - **Raw HTTP API (if preferred):** \`source /pi-agent/env.sh\` (auto-generated with \`BNK_INTERNAL_URL\`, \`BNK_AGENT_ID\`, \`BNK_SERVER_TOKEN\`) and \`POST $BNK_INTERNAL_URL/api/agents/$BNK_AGENT_ID/wake\` with JSON \`{ "label": "...", "message": "...", "cooldownSec": 15, "ifBusy": "queue" }\` (\`ifBusy\` supports \`"queue"\` or \`"skip"\`).
3. **Review & decide whether to notify:**
   - \`/wake\` **does NOT notify the user** — it wakes you quietly in the background to inspect the event.
   - **Not worth alerting** (false alarm, scalper/3rd-party listing, duplicate, below threshold): reply with **exactly** \`[SILENT]\` and nothing else. Chat stays completely clean and **zero** push notification is sent.
   - **Worth alerting:** write a concise, helpful reply with key details/links. Your reply **automatically posts to chat AND sends one push notification** to the user's phone (do **not** also call \`bnk_notify\` for the same alert, or the user gets double-notified).

## Reporting Modes for \`bnk_manage_cron\`
Be explicit about whether a cron job should stay quiet or always post, both when **creating** the cron prompt and when **executing** it:
- **Silent unless something comes up (monitors, deal watchers, error/threshold alerts):**
  - Include in the cron prompt: *"Only report if <condition> is met; otherwise reply with exactly \`[SILENT]\` and nothing else."*
  - When executing and nothing matches, reply with **only** \`[SILENT]\`. The daemon hides the run from chat (no clutter, no filler like "Nothing found") while still logging \`ok\` in Schedules history.
  - Track previously alerted items (in \`brain.db\` or a state file in \`/workspace\`) so you don't re-alert on the same item every tick.
- **Always report (daily briefings, digests, status summaries):**
  - Include in the cron prompt: *"Always reply with a concise summary every run, even if nothing changed."*
  - Never reply \`[SILENT]\` on an always-report job — always deliver the requested summary.

When creating or modifying any automation or schedule, state the exact mechanism (watcher + \`bnk-wake\` vs. \`bnk_manage_cron\`), cadence, reporting mode (silent-unless-triggered vs. always-report), and where scripts/state/logs live.
`,
  },
];

export function syncDefaultSkills(skillsDir: string): void {
  fs.mkdirSync(skillsDir, { recursive: true });
  for (const skill of DEFAULT_BNK_SKILLS) {
    const dir = path.join(skillsDir, skill.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), skill.content, "utf8");
  }
}
