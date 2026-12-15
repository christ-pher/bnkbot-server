import fs from "node:fs";
import path from "node:path";

export interface BuiltInExtension {
  id: string;
  fileName: string;
  label: string;
  description: string;
  content: string;
}

export const DEFAULT_BNK_EXTENSIONS: BuiltInExtension[] = [
  {
    id: "bnk-ask-user",
    fileName: "bnk-ask-user.ts",
    label: "Follow-Up Questions",
    description:
      "Adds ask_user tool for mobile multiple-choice / text follow-ups when genuinely blocked.",
    content: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "ask_user",
    label: "Ask User Follow-Up",
    description:
      "Ask the user a concise follow-up question via a multiple-choice or text prompt. Set timeoutSeconds per question (120 for two minutes). If unanswered, skip the blocked step and continue independent work. Silence is never approval. ONLY use when genuinely blocked by an ambiguous requirement, irreversible decision, or missing user preference — handle routine choices autonomously.",
    parameters: Type.Object({
      timeoutSeconds: Type.Optional(Type.Number({minimum:1, maximum:300, multipleOf:1, description:"Whole seconds to wait for this answer (1–300, default 300). Use 120 for a two-minute wait."})),
      question: Type.String({ description: "Short, clear question for the user" }),
      options: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional 2-8 concise tappable choices",
        })
      ),
      placeholder: Type.Optional(Type.String({ description: "Optional placeholder for free-text input" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      if (!ctx.hasUI) {
        return {
          content: [
            {
              type: "text",
              text: "User is currently unattended (cron/background run). Proceed autonomously with the safest reversible choice or defer the risky step.",
            },
          ],
          details: { unattended: true },
        };
      }

      const seconds = params.timeoutSeconds ?? 300;
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
        throw new Error("timeoutSeconds must be a whole number from 1 to 300");
      }
      const timeout = seconds * 1000;
      const dialog = {timeout, signal: _signal};
      const choices = params.options && params.options.length >= 2;
      // Pi returns undefined for both dismissal and expiry. Register the clock
      // before opening the dialog so its timeout and ours fire in order.
      let expired = false;
      const timer = setTimeout(() => { expired = true; }, timeout);
      try {
        const answer = choices
          ? await ctx.ui.select(params.question, params.options!.slice(0, 8), dialog)
          : await ctx.ui.input(params.question, params.placeholder || "", dialog);
        if (expired) {
          return {
            content: [{ type: "text", text: "No answer after " + seconds + " seconds. This is not permission. Skip or defer anything requiring approval, including creating an account. Continue unrelated work." }],
            details: { timedOut: true, timeoutSeconds: seconds },
          };
        }
        if (answer === undefined || !answer.trim()) {
          return {
            content: [{ type: "text", text: "Question dismissed or unavailable. No permission was granted." }],
            details: { cancelled: true },
          };
        }
        return {
          content: [{ type: "text", text: (choices ? "User selected: " : "User replied: ") + answer }],
          details: { answer },
        };
      } finally {
        clearTimeout(timer);
      }
    },
  });
}
`,
  },
  {
    id: "bnk-safety-gate",
    fileName: "bnk-safety-gate.ts",
    label: "Safety Gate",
    description:
      "Confirms high-risk commands (destructive wipes, git force-push, exfil pipes) and protects core BNKBot files.",
    content: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROTECTED_CORE_FILES = [
  "/pi-agent/extensions/bnk-bridge.ts",
  "/pi-agent/extensions/bnk-browser.ts",
  "/pi-agent/extensions/bnk-safety-gate.ts",
  "/pi-agent/extensions/bnk-secret-guard.ts",
  "/pi-agent/extensions/bnk-context-guard.ts",
  "/pi-agent/extensions/bnk-ask-user.ts",
  "/pi-agent/models.json",
];

const DANGEROUS_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\\brm\\s+[^\\n]*-[a-z]*r[a-z]*f[^\\n]*\\s+(\\/|\\/workspace|\\/pi-agent|\\/etc|\\/home|~)(\\s|$|\\/\\*)/i,
    reason: "Recursive deletion of a core directory",
  },
  {
    pattern: /\\b(mkfs|wipefs)\\b|\\bdd\\s+[^\\n]*\\bof=\\/dev\\//i,
    reason: "Low-level disk/device write",
  },
  {
    pattern: /\\bgit\\s+push\\b[^\\n]*(--force\\b|-f\\b|--force-with-lease\\b)/i,
    reason: "Git force-push rewrites remote history",
  },
  {
    pattern: /\\bgit\\s+reset\\s+--hard\\b/i,
    reason: "Hard git reset discards uncommitted changes",
  },
  {
    pattern: /(\\.env\\b|id_rsa|id_ed25519|\\.pem\\b|\\.p8\\b|\\.p12\\b|vault\\.enc|\\.vault\\.key|\\/etc\\/shadow)[^\\n|]*(\\|\\s*(curl|wget|nc|ncat|ssh|scp)|-d\\s+@-|--data[^\\n]*@)/i,
    reason: "Possible outbound exfiltration of sensitive key/env file",
  },
  {
    pattern: /\\b(curl|wget)\\b[^\\n]*(--data[^\\n]*@|-F\\s+[^\\n]*@)[^\\n]*(\\.env\\b|id_rsa|id_ed25519|\\.pem\\b|\\.p8\\b|\\.p12\\b)/i,
    reason: "Uploading a sensitive key/env file over HTTP",
  },
];

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event, ctx) => {
    // 1. Hard-block overwriting built-in safety/bridge files or raw brain.db tampering
    if (event.toolName === "write" || event.toolName === "edit") {
      const target = String((event.input as { path?: string }).path || "");
      const norm = target.replace(/\\\\/g, "/");
      if (
        PROTECTED_CORE_FILES.some((p) => norm === p || norm.endsWith(p)) ||
        /\\/pi-agent\\/brain\\.db($|-wal|-shm)/.test(norm)
      ) {
        return {
          block: true,
          reason: \`Protected BNKBot system file cannot be modified directly: \${target}\`,
        };
      }
      return undefined;
    }

    if (event.toolName !== "bash") return undefined;
    const command = String((event.input as { command?: string }).command || "");

    // Hard-block shell tampering with built-in extensions or deleting brain.db
    if (
      /\\/pi-agent\\/extensions\\/bnk-(bridge|safety-gate|secret-guard|context-guard|ask-user)\\.ts/.test(
        command
      ) &&
      /(\\brm\\b|\\bmv\\b|\\bcp\\b|\\btee\\b|>|sed\\s+-i|chmod|truncate)/i.test(command)
    ) {
      return {
        block: true,
        reason: "Modifying or removing built-in BNKBot safety extensions is blocked.",
      };
    }

    if (/\\brm\\b[^\\n]*\\/pi-agent\\/brain\\.db/i.test(command)) {
      return {
        block: true,
        reason: "Deleting /pi-agent/brain.db is blocked. Use bnk_brain_write(action='delete') to remove specific rows.",
      };
    }

    // 2. Ask user confirmation for high-risk commands (auto-block if unattended)
    const hit = DANGEROUS_BASH_PATTERNS.find((d) => d.pattern.test(command));
    if (!hit) return undefined;

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: \`Blocked high-risk command while unattended (\${hit.reason}): \${command.slice(0, 140)}\`,
      };
    }

    const ok = await ctx.ui.confirm(
      \`Confirm High-Risk Command\`,
      \`\${hit.reason}:\\n\\n\${command.slice(0, 300)}\\n\\nAllow this command?\`
    );
    if (!ok) {
      return { block: true, reason: \`User declined high-risk command (\${hit.reason}).\` };
    }
    return undefined;
  });
}
`,
  },
  {
    id: "bnk-secret-guard",
    fileName: "bnk-secret-guard.ts",
    label: "Secret Leak Guard",
    description:
      "Redacts accidentally exposed API keys/private keys from tool outputs and gates writes to .env/key files.",
    content: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: "[REDACTED_PRIVATE_KEY]",
  },
  { re: /\\bAKIA[0-9A-Z]{16}\\b/g, replace: "[REDACTED_AWS_KEY]" },
  { re: /\\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\\b/g, replace: "[REDACTED_GITHUB_TOKEN]" },
  { re: /\\bgithub_pat_[A-Za-z0-9_]{20,}\\b/g, replace: "[REDACTED_GITHUB_TOKEN]" },
  { re: /\\bsk-ant-[A-Za-z0-9_-]{20,}\\b/g, replace: "[REDACTED_API_KEY]" },
  { re: /\\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{28,}\\b/g, replace: "[REDACTED_API_KEY]" },
  { re: /\\bsk_live_[A-Za-z0-9]{16,}\\b/g, replace: "[REDACTED_STRIPE_KEY]" },
  { re: /\\bxox[baprs]-[A-Za-z0-9-]{12,}\\b/g, replace: "[REDACTED_SLACK_TOKEN]" },
  { re: /\\bAIza[0-9A-Za-z_-]{35}\\b/g, replace: "[REDACTED_GOOGLE_KEY]" },
  {
    re: /(\\b[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY)\\s*=\\s*['"]?)([^\\s'"\\n]{8,})(['"]?)/g,
    replace: "$1[REDACTED]$3",
  },
];

function scrubSecrets(text: string): { text: string; changed: boolean } {
  let out = text;
  let changed = false;
  for (const { re, replace } of SECRET_PATTERNS) {
    const next = out.replace(re, replace);
    if (next !== out) {
      out = next;
      changed = true;
    }
  }
  return { text: out, changed };
}

export default function (pi: ExtensionAPI) {
  // Confirm writes to .env or private key files (except .env.example/.env.sample)
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
    const p = String((event.input as { path?: string }).path || "");
    const base = p.split("/").pop() || "";
    const isSensitiveFile =
      (/^\\.env($|\\.)/.test(base) && !/\\.(example|sample|template)$/i.test(base)) ||
      /\\.(pem|p8|p12|key)$/i.test(base) ||
      /(^|\\/)id_(rsa|ed25519|ecdsa)$/.test(p);

    if (!isSensitiveFile) return undefined;
    if (!ctx.hasUI) {
      return {
        block: true,
        reason: \`Blocked write to sensitive file '\${p}' while unattended. Store secrets in bnk_credentials instead.\`,
      };
    }
    const ok = await ctx.ui.confirm(
      "Sensitive File Write",
      \`Allow editing '\${p}'? (Tip: use the encrypted Credential Vault instead of .env files for secrets.)\`
    );
    if (!ok) {
      return { block: true, reason: \`User blocked write to sensitive file '\${p}'.\` };
    }
    return undefined;
  });

  // Redact leaked credentials/tokens from tool outputs before they enter LLM context or chat logs
  pi.on("tool_result", async (event) => {
    if (!Array.isArray(event.content) || event.content.length === 0) return undefined;
    let anyChanged = false;
    const nextContent = event.content.map((block) => {
      if (block.type !== "text" || typeof block.text !== "string") return block;
      const scrubbed = scrubSecrets(block.text);
      if (!scrubbed.changed) return block;
      anyChanged = true;
      return { ...block, text: scrubbed.text };
    });
    if (!anyChanged) return undefined;
    return { content: nextContent };
  });
}
`,
  },
  {
    id: "bnk-context-guard",
    fileName: "bnk-context-guard.ts",
    label: "Context & State Guard",
    description:
      "Caps runaway huge bash/read outputs, saves compaction summaries into brain.db, and auto-injects active working_state so multi-step tasks survive resets and compaction.",
    content: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_TOOL_OUTPUT_CHARS = 24_000;
const HEAD_CHARS = 12_000;
const TAIL_CHARS = 6_000;

const serverUrl = process.env.BNK_INTERNAL_URL || "http://127.0.0.1:8787";
const agentId = process.env.BNK_AGENT_ID || "";
const authToken = process.env.BNK_SERVER_TOKEN || "";

export default function (pi: ExtensionAPI) {
  // 1. Cap massive runaway bash/read outputs so a single command cannot flood context
  pi.on("tool_result", async (event) => {
    if (event.toolName !== "bash" && event.toolName !== "read") return undefined;
    if (!Array.isArray(event.content) || event.content.length === 0) return undefined;

    let changed = false;
    const nextContent = event.content.map((block) => {
      if (block.type !== "text" || typeof block.text !== "string") return block;
      if (block.text.length <= MAX_TOOL_OUTPUT_CHARS) return block;
      changed = true;
      const omitted = block.text.length - HEAD_CHARS - TAIL_CHARS;
      const truncated =
        block.text.slice(0, HEAD_CHARS) +
        \`\\n\\n... [BNKBot truncated \${omitted.toLocaleString()} chars to protect context window — use grep, head, tail, or sed for specific sections] ...\\n\\n\` +
        block.text.slice(-TAIL_CHARS);
      return { ...block, text: truncated };
    });

    if (!changed) return undefined;
    return { content: nextContent };
  });

  // 2. Auto-inject compact active working_state from brain.db on every run (0 chars when idle)
  pi.on("before_agent_start", async (event) => {
    if (!agentId) return undefined;
    try {
      const res = await fetch(\`\${serverUrl}/api/agents/\${encodeURIComponent(agentId)}/brain/state\`, {
        method: "GET",
        headers: authToken ? { authorization: \`Bearer \${authToken}\` } : undefined,
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { summary?: string };
      const summary = typeof data.summary === "string" ? data.summary.trim() : "";
      if (!summary) return undefined;
      return {
        systemPrompt: \`\${event.systemPrompt}\\n\\n\${summary}\`,
      };
    } catch {
      return undefined;
    }
  });

  // 3. Archive compaction summaries into SQLite brain.db so long-term context is never lost
  pi.on("session_compact", async (event) => {
    if (!agentId) return;
    const summary = String(event.compactionEntry?.summary || "").trim();
    if (!summary) return;
    try {
      await fetch(\`\${serverUrl}/api/agents/\${encodeURIComponent(agentId)}/brain/write\`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authToken ? { authorization: \`Bearer \${authToken}\` } : {}),
        },
        body: JSON.stringify({
          action: "episode",
          title: \`Compaction checkpoint (\${event.reason || "auto"})\`,
          summary: summary.slice(0, 2000),
          outcome: "done",
          tags: "compaction,checkpoint",
        }),
      });
    } catch {
      // non-fatal
    }
  });
}
`,
  },
  {
    id: "bnk-browser",
    fileName: "bnk-browser.ts",
    label: "Stealth Live Browser",
    description:
      "First-class bnk_browser tool for live interactive Chrome automation with batch form-filling, form field inspection, smart React/ARIA combobox selection, and inline visual screenshots.",
    content: `import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const SOCK = process.env.BNK_BROWSE_SOCK || "/tmp/bnk-browse.sock";
const DAEMON = process.env.BNK_BROWSE_DAEMON || "/usr/local/lib/bnk-browser/bnk-browse-daemon.mjs";
const DAEMON_LOG = process.env.BNK_BROWSE_LOG || "/tmp/bnk-browse-daemon.log";

interface DaemonReply {
  ok: boolean;
  text?: string;
  data?: Record<string, unknown>;
  error?: string;
  hint?: string;
}

function sendSocket(payload: Record<string, unknown>, timeoutMs = 95_000): Promise<DaemonReply> {
  return new Promise((resolve, reject) => {
    const sock = net.connect(SOCK);
    let buf = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      sock.destroy();
      reject(new Error(\`Browser action timed out after \${Math.round(timeoutMs / 1000)}s\`));
    }, timeoutMs);

    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(payload) + "\\n"));
    sock.on("data", (chunk) => {
      buf += chunk;
    });
    sock.on("end", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        resolve(JSON.parse(buf) as DaemonReply);
      } catch {
        reject(new Error(\`Browser daemon closed unexpectedly (see \${DAEMON_LOG})\`));
      }
    });
    sock.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function startDaemon(): void {
  if (!fs.existsSync(DAEMON)) {
    throw new Error(\`Stealth browser daemon not installed at \${DAEMON} (available in Docker agent containers).\`);
  }
  const logFd = fs.openSync(DAEMON_LOG, "a", 0o600);
  try {
    fs.chmodSync(DAEMON_LOG, 0o600);
  } catch {
    // ignore
  }
  const child = spawn(process.execPath, [DAEMON], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith("CRED_")&&key!=="BNK_SERVER_TOKEN")), NODE_PATH: process.env.NODE_PATH || "/usr/local/lib/node_modules" },
  });
  child.unref();
  try {
    fs.closeSync(logFd);
  } catch {
    // ignore
  }
}

async function daemonCall(payload: Record<string, unknown>, timeoutMs = 95_000): Promise<DaemonReply> {
  try {
    return await sendSocket(payload, timeoutMs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
  }
  startDaemon();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      return await sendSocket(payload, timeoutMs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
    }
  }
  throw new Error(\`Browser daemon did not start within 15s (see \${DAEMON_LOG})\`);
}

function assertOk(reply: DaemonReply): DaemonReply {
  if (!reply.ok) {
    throw new Error(\`\${reply.error || "Browser command failed"}\${reply.hint ? \` (hint: \${reply.hint})\` : ""}\`);
  }
  return reply;
}

const BatchStepSchema = Type.Object({
  action: Type.Union([
    Type.Literal("click"),
    Type.Literal("drag"),
    Type.Literal("type"),
    Type.Literal("fill"),
    Type.Literal("select"),
    Type.Literal("check"),
    Type.Literal("uncheck"),
    Type.Literal("press"),
    Type.Literal("hover"),
    Type.Literal("scroll"),
    Type.Literal("upload"),
    Type.Literal("wait"),
  ]),
  target: Type.Optional(Type.String({ description: "Element ref (e.g. 'e12', 'f1e3'), selector, or scroll direction ('down'|'up'|'top'|'bottom')" })),
  to: Type.Optional(Type.String({ description: "Destination element ref or selector for drag" })),
  text: Type.Optional(Type.String({ description: "Text to type/fill or wait for" })),
  value: Type.Optional(Type.String({ description: "Option value/label for select" })),
  key: Type.Optional(Type.String({ description: "Key name for press (e.g. 'Enter', 'Tab', 'Escape')" })),
  at: Type.Optional(Type.String({ description: "Viewport coordinates 'x,y' for click or drag start" })),
  toAt: Type.Optional(Type.String({ description: "Destination viewport coordinates 'x,y' for drag" })),
  dx: Type.Optional(Type.Number({ description: "Horizontal drag offset in pixels (positive = right, negative = left)" })),
  dy: Type.Optional(Type.Number({ description: "Vertical drag offset in pixels (positive = down, negative = up)" })),
  dragSteps: Type.Optional(Type.Number({ description: "Intermediate mouse move steps for drag (1-100)" })),
  holdMs: Type.Optional(Type.Number({ description: "Milliseconds to hold mouse button down before moving in drag" })),
  files: Type.Optional(Type.Array(Type.String(), { description: "File paths for upload" })),
  path: Type.Optional(Type.String({ description: "Single file path for upload" })),
  append: Type.Optional(Type.Boolean()),
  submit: Type.Optional(Type.Boolean()),
  fast: Type.Optional(Type.Boolean()),
  double: Type.Optional(Type.Boolean()),
  right: Type.Optional(Type.Boolean()),
  ms: Type.Optional(Type.Number()),
  px: Type.Optional(Type.Number()),
  gone: Type.Optional(Type.String()),
  url: Type.Optional(Type.String()),
  timeout: Type.Optional(Type.Number()),
});

export default function (pi: ExtensionAPI) {
  const initialSession=process.env.BNK_BROWSE_SESSION;
  const restore=()=>{
    if(initialSession)process.env.BNK_BROWSE_SESSION=initialSession;
    else delete process.env.BNK_BROWSE_SESSION;
  };
  pi.on?.("before_agent_start",async event=>{
    restore();
    const scheduled=event.prompt?.match(/^#browser-session (scheduled-[a-zA-Z0-9_-]{1,38})$/m);
    if(scheduled&&!initialSession)process.env.BNK_BROWSE_SESSION=scheduled[1];
  });
  pi.on?.("agent_end",async()=>{restore()});
  pi.registerTool({
    name: "bnk_browser",
    label: "Stealth Browser",
    description:
      "Drive the live persistent stealth Chrome browser directly without writing throwaway scripts or shell escaping. One real browser stays open across calls with live element refs (e1, e14, f1e2) and persistent cookies. Best workflow for forms/applications/multi-step flows: (1) open URL (with includeForms:true) or forms to see every field's ref, label, required flag, current value, and options; (2) use batch to fill multiple fields/dropdowns/uploads in ONE turn—it pauses cleanly with fresh refs if any field fails or navigates so you adapt live without restarting; (3) use look whenever a layout is visual or ambiguous to see an annotated screenshot with clickable refs directly; (4) use challenge to detect and autonomously attempt Cloudflare/DataDome/reCAPTCHA/hCaptcha challenges, using the screenshot/look + click --at path for image grids. Note: NEVER pass vault passwords here—for logins/signups, use bnk_credentials(action='browser_fill', key=..., steps=[{target, field}]).",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("open"),
        Type.Literal("look"),
        Type.Literal("forms"),
        Type.Literal("snapshot"),
        Type.Literal("read"),
        Type.Literal("batch"),
        Type.Literal("click"),
        Type.Literal("drag"),
        Type.Literal("type"),
        Type.Literal("select"),
        Type.Literal("check"),
        Type.Literal("uncheck"),
        Type.Literal("hover"),
        Type.Literal("press"),
        Type.Literal("scroll"),
        Type.Literal("wait"),
        Type.Literal("upload"),
        Type.Literal("back"),
        Type.Literal("forward"),
        Type.Literal("reload"),
        Type.Literal("tabs"),
        Type.Literal("tab_new"),
        Type.Literal("tab_switch"),
        Type.Literal("tab_close"),
        Type.Literal("dialogs"),
        Type.Literal("eval"),
        Type.Literal("challenge"),
        Type.Literal("status"),
        Type.Literal("verify"),
        Type.Literal("checkpoint"),
        Type.Literal("resume"),
        Type.Literal("handoff"),
        Type.Literal("session_list"),
        Type.Literal("session_close"),
        Type.Literal("download_list"),
        Type.Literal("download_wait"),
        Type.Literal("extract_table"),
        Type.Literal("extract_schema"),
        Type.Literal("parse_html"),
        Type.Literal("snapshot_diff"),
        Type.Literal("history"),
        Type.Literal("result"),
        Type.Literal("cancel"),
        Type.Literal("console_errors"),
        Type.Literal("pdf"),
        Type.Literal("accessibility"),
        Type.Literal("permissions"),
        Type.Literal("persona"),
        Type.Literal("doctor"),
        Type.Literal("stop"),
      ]),
      persona: Type.Optional(
        Type.Object({
          preset: Type.Optional(
            Type.Union([
              Type.Literal("default"),
              Type.Literal("desktop-linux"),
              Type.Literal("desktop-mac"),
              Type.Literal("desktop-windows"),
              Type.Literal("mobile-iphone"),
              Type.Literal("mobile-android"),
            ])
          ),
          locale: Type.Optional(Type.String({ description: "BCP-47 locale (e.g. 'en-US', 'en-GB')" })),
          languages: Type.Optional(Type.Array(Type.String())),
          timezoneId: Type.Optional(Type.String({ description: "IANA timezone (e.g. 'America/New_York', 'Europe/London')" })),
          screen: Type.Optional(
            Type.Union([
              Type.String({ description: "Screen dimensions 'WxH' (e.g. '1440x900', '390x844')" }),
              Type.Object({
                width: Type.Optional(Type.Number()),
                height: Type.Optional(Type.Number()),
                availWidth: Type.Optional(Type.Number()),
                availHeight: Type.Optional(Type.Number()),
                innerWidth: Type.Optional(Type.Number()),
                innerHeight: Type.Optional(Type.Number()),
                outerWidth: Type.Optional(Type.Number()),
                outerHeight: Type.Optional(Type.Number()),
                visualViewport: Type.Optional(
                  Type.Object({
                    width: Type.Optional(Type.Number()),
                    height: Type.Optional(Type.Number()),
                    scale: Type.Optional(Type.Number()),
                  })
                ),
              }),
              Type.Null(),
            ])
          ),
          viewport: Type.Optional(
            Type.Union([
              Type.String({ description: "Viewport 'WxH'" }),
              Type.Object({ width: Type.Number(), height: Type.Number() }),
              Type.Null(),
            ])
          ),
          deviceScaleFactor: Type.Optional(Type.Number({ description: "Pixel ratio (e.g. 1, 2, 3)" })),
          isMobile: Type.Optional(Type.Boolean()),
          hasTouch: Type.Optional(Type.Boolean()),
          maxTouchPoints: Type.Optional(Type.Number()),
          userAgent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          platform: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          userAgentMetadata: Type.Optional(
            Type.Union([
              Type.Object({
                brands: Type.Optional(Type.Array(Type.Object({ brand: Type.String(), version: Type.String() }))),
                fullVersionList: Type.Optional(Type.Array(Type.Object({ brand: Type.String(), version: Type.String() }))),
                fullVersion: Type.Optional(Type.String()),
                platform: Type.Optional(Type.String()),
                platformVersion: Type.Optional(Type.String()),
                architecture: Type.Optional(Type.String()),
                model: Type.Optional(Type.String()),
                mobile: Type.Optional(Type.Boolean()),
                bitness: Type.Optional(Type.String()),
                wow64: Type.Optional(Type.Boolean()),
                formFactors: Type.Optional(Type.Array(Type.String())),
              }),
              Type.Null(),
            ])
          ),
          webgl: Type.Optional(
            Type.Union([
              Type.Object({
                vendor: Type.Optional(Type.String()),
                renderer: Type.Optional(Type.String()),
                extensions: Type.Optional(Type.Array(Type.String())),
                maxTextureSize: Type.Optional(Type.Number()),
                maxViewportDims: Type.Optional(Type.Array(Type.Number(), { minItems: 2, maxItems: 2 })),
                maxRenderbufferSize: Type.Optional(Type.Number()),
                maxSamples: Type.Optional(Type.Number()),
                maxVertexUniformVectors: Type.Optional(Type.Number()),
                maxFragmentUniformVectors: Type.Optional(Type.Number()),
                maxVaryingVectors: Type.Optional(Type.Number()),
                maxVaryingComponents: Type.Optional(Type.Number()),
                maxCombinedTextureImageUnits: Type.Optional(Type.Number()),
                maxTextureImageUnits: Type.Optional(Type.Number()),
                maxVertexTextureImageUnits: Type.Optional(Type.Number()),
                maxVertexAttribs: Type.Optional(Type.Number()),
                maxCubeMapTextureSize: Type.Optional(Type.Number()),
              }),
              Type.Null(),
            ])
          ),
          hardwareConcurrency: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
          deviceMemory: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
          brave: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          darkMode: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          reducedMotion: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          notifications: Type.Optional(
            Type.Union([Type.Literal("granted"), Type.Literal("denied"), Type.Literal("prompt"), Type.Null()])
          ),
          hideConnection: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          fileSystemAccess: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          bluetooth: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
          mediaDevices: Type.Optional(
            Type.Union([
              Type.Array(
                Type.Object({
                  kind: Type.Union([Type.Literal("audioinput"), Type.Literal("audiooutput"), Type.Literal("videoinput")]),
                  label: Type.Optional(Type.String()),
                  deviceId: Type.Optional(Type.String()),
                  groupId: Type.Optional(Type.String()),
                })
              ),
              Type.Null(),
            ])
          ),
          hevc: Type.Optional(
            Type.Union([Type.Boolean(), Type.Literal("probably"), Type.Literal("maybe"), Type.Null()])
          ),
          proxy: Type.Optional(
            Type.Union([
              Type.String({ description: "Proxy URL (e.g. 'http://user:pass@host:port')" }),
              Type.Object({
                server: Type.String(),
                username: Type.Optional(Type.String()),
                password: Type.Optional(Type.String()),
                bypass: Type.Optional(Type.String()),
              }),
              Type.Null(),
            ])
          ),
          reset: Type.Optional(Type.Boolean({ description: "Reset persona back to default stock desktop Chrome" })),
          resetProfile: Type.Optional(Type.Boolean({ description: "Also wipe cookies/browser profile for a clean identity" })),
          apply: Type.Optional(Type.Boolean({ description: "Immediately relaunch browser with the new persona (default true)" })),
        }, { description: "Persona settings for action='persona'. Omit to inspect the active persona and available presets." })
      ),
      commandId: Type.Optional(Type.String({description:"Stable, unique operation ID. Reuse only for deduplication."})),
      id: Type.Optional(Type.String({description:"Prior command ID for result/cancel or download ID for download_wait"})),
      step: Type.Optional(Type.String({description:"Short non-sensitive checkpoint label"})),
      conditions: Type.Optional(Type.Array(Type.Object({textVisible:Type.Optional(Type.String()),urlContains:Type.Optional(Type.String()),target:Type.Optional(Type.String())}))),
      emptySelector: Type.Optional(Type.String({description:"parse_html only. CSS selector confirming a legitimate empty response."})),
      fields: Type.Optional(Type.Array(Type.Object({name:Type.String(),selector:Type.String(),attribute:Type.Optional(Type.String()),type:Type.Optional(Type.Union([Type.Literal("text"),Type.Literal("number")]))}))),
      url: Type.Optional(Type.String({ description: "URL for open, read, tab_new, or wait" })),
      target: Type.Optional(Type.String({ description: "Element ref ('e12', 'f1e3'), selector, or scroll direction ('down'|'up'|'top'|'bottom')" })),
      to: Type.Optional(Type.String({ description: "Destination element ref ('e20', 'f1e4') or selector for action='drag'" })),
      text: Type.Optional(Type.String({ description: "Text to type, wait for, or JS code for eval" })),
      value: Type.Optional(Type.String({ description: "Option value/label for select (works on native <select> AND React/ARIA comboboxes), or 'accept-once'|'dismiss' for dialogs" })),
      key: Type.Optional(Type.String({ description: "Key for press (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown')" })),
      at: Type.Optional(Type.String({ description: "Viewport coordinates 'x,y' for click or drag start (from look screenshot)" })),
      toAt: Type.Optional(Type.String({ description: "Destination viewport coordinates 'x,y' for action='drag'" })),
      dx: Type.Optional(Type.Number({ description: "Horizontal drag offset in pixels for action='drag' (positive = right, negative = left)" })),
      dy: Type.Optional(Type.Number({ description: "Vertical drag offset in pixels for action='drag' (positive = down, negative = up)" })),
      dragSteps: Type.Optional(Type.Number({ description: "Intermediate mouse move steps for action='drag' (1-100)" })),
      holdMs: Type.Optional(Type.Number({ description: "Milliseconds to hold mouse down before moving for action='drag'" })),
      files: Type.Optional(Type.Array(Type.String(), { description: "File path(s) inside /workspace for upload" })),
      file: Type.Optional(Type.String({ description: "Single file path inside /workspace for upload or parse_html (saved HTML response)" })),
      steps: Type.Optional(Type.Array(BatchStepSchema, { description: "2-20 live actions to run sequentially for action='batch'" })),
      includeForms: Type.Optional(Type.Boolean({ description: "Include live form field checklist (refs, required, values, options, errors)" })),
      screenshot: Type.Optional(Type.Boolean({ description: "Attach an inline annotated screenshot image in the tool result (automatic on action='look')" })),
      savePath: Type.Optional(Type.String({ description: "Optional /workspace path to also save the screenshot PNG" })),
      interactive: Type.Optional(Type.Boolean({ description: "Compact interactive-only snapshot (default true for interactive actions, false for full snapshot)" })),
      readMode: Type.Optional(Type.Union([Type.Literal("markdown"), Type.Literal("text"), Type.Literal("map")])),
      waitFor: Type.Optional(Type.String({ description: "CSS selector to wait for on open/read" })),
      gone: Type.Optional(Type.String({ description: "Text to wait to disappear on action='wait'" })),
      ms: Type.Optional(Type.Number({ description: "Milliseconds for wait" })),
      px: Type.Optional(Type.Number({ description: "Pixels for scroll" })),
      tabIndex: Type.Optional(Type.Number({ description: "Tab index for tab_switch or tab_close" })),
      append: Type.Optional(Type.Boolean({ description: "Keep existing text when typing" })),
      submit: Type.Optional(Type.Boolean({ description: "Press Enter after typing" })),
      fast: Type.Optional(Type.Boolean({ description: "Fast fill instead of human-paced typing (good for long essays/cover letters)" })),
      double: Type.Optional(Type.Boolean()),
      right: Type.Optional(Type.Boolean()),
      newTab: Type.Optional(Type.Boolean()),
      fullPage: Type.Optional(Type.Boolean()),
      maxChars: Type.Optional(Type.Number()),
      offset: Type.Optional(Type.Number()),
      scrollRounds: Type.Optional(Type.Number()),
      filter: Type.Optional(Type.String()),
      allOrigins: Type.Optional(Type.Boolean()),
      session: Type.Optional(Type.String({ description: "Plain names share the interactive login. Use isolated-<name> for private cookies. Keep the assigned session for scheduled work." })),
      timeout: Type.Optional(Type.Number({ description: "Action timeout in ms" })),
    }),
    async execute(_id, params, signal) {
      const session = params.session || process.env.BNK_BROWSE_SESSION || "default";
      const commandId = params.commandId || crypto.randomUUID();
      const invoke=async(payload:Record<string,unknown>)=>{
        if(signal?.aborted)throw Error("Cancelled before browser execution");
        const cancel=()=>{void sendSocket({session,argv:["cancel",commandId]},3000).catch(()=>{})};
        signal?.addEventListener("abort",cancel,{once:true});
        try {
          return await daemonCall({...payload,commandId,deadline:Date.now()+90000});
        }catch(err){
          throw Error("Unknown outcome. Inspect result for "+commandId+" before repeating. "+String(err));
        }finally{signal?.removeEventListener("abort",cancel)}
      };
      const extraActions = [
        "verify", "checkpoint", "resume", "handoff", "session_list", "session_close",
        "download_list", "download_wait", "extract_table", "extract_schema", "parse_html", "snapshot_diff",
        "history", "result", "cancel", "console_errors", "pdf", "accessibility", "permissions",
        "persona", "doctor"
      ];
      if (extraActions.includes(params.action)) {
        const {action,id,step,fields,conditions,target,timeout,file,emptySelector}=params;
        const argv=[action];
        if(action==="cancel"||action==="result"){
          if(!id)throw Error("Prior command ID required");
          argv.push(id);
        }
        if(timeout)argv.push("--timeout",String(timeout));
        const r=await invoke({argv,session,params:{id,step,fields,conditions,target,file,emptySelector}});
        if(r.ok && action==="handoff" && process.env.BNK_AGENT_ID){
          const agent=encodeURIComponent(process.env.BNK_AGENT_ID);
          const response=await fetch((process.env.BNK_INTERNAL_URL||"http://127.0.0.1:8787")+"/api/agents/"+agent+"/notify",{
            method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+process.env.BNK_SERVER_TOKEN},
            body:JSON.stringify({title:"Browser paused",message:"Review session "+session+" in the agent browser inspector."}),signal:AbortSignal.timeout(5000)
          }).catch(()=>null);
          if(!response?.ok)r.text=(r.text||"")+" Push unavailable. Tell the user this session is paused.";
        }
        return {content:[{type:"text" as const,text:r.error||r.text||"ok"}],details:r.data||{},isError:!r.ok};
      }
      if(params.savePath && !path.resolve(params.savePath).startsWith("/workspace/"))throw Error("Use a screenshot path inside /workspace");
      const wantScreenshot = params.action === "look" || params.screenshot === true;
      const pushCommonFlags = (argv: string[], defaultInteractive: boolean) => {
        const useInteractive = params.interactive ?? defaultInteractive;
        if (useInteractive) argv.push("--interactive");
        if (params.includeForms) argv.push("--forms");
        if (params.maxChars) argv.push("--max-chars", String(params.maxChars));
        if (params.offset) argv.push("--offset", String(params.offset));
        if (params.timeout) argv.push("--timeout", String(params.timeout));
      };

      let reply: DaemonReply | null = null;
      let textParts: string[] = [];
      let details: Record<string, unknown> = {};

      if (params.action === "look") {
        // Live visual inspection: annotated screenshot + element legend + live form checklist
        const tmpShot = params.savePath || path.join(os.tmpdir(), \`bnk-look-\${crypto.randomBytes(6).toString("hex")}.png\`);
        const shotReply = assertOk(
          await daemonCall({ argv: ["screenshot", tmpShot, "--annotate"], session })
        );
        textParts.push(shotReply.text || "");
        details = { ...(shotReply.data || {}) };

        if (params.includeForms !== false) {
          const formsReply = await daemonCall({ argv: ["forms"], session }).catch(() => null);
          if (formsReply?.ok && formsReply.text) {
            const formLines = formsReply.text.split("\\n").filter((l) => !l.startsWith("page:") && !l.startsWith("warning:") && !l.startsWith("event:"));
            if (formLines.length > 0) textParts.push(formLines.join("\\n"));
            if (formsReply.data) details.forms = (formsReply.data as Record<string, unknown>).forms;
          }
        }

        const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
          { type: "text", text: textParts.filter(Boolean).join("\\n\\n") },
        ];
        if (fs.existsSync(tmpShot)) {
          const b64 = fs.readFileSync(tmpShot).toString("base64");
          content.push({ type: "image", data: b64, mimeType: "image/png" });
          if (!params.savePath) {
            try {
              fs.unlinkSync(tmpShot);
            } catch {
              // ignore
            }
          }
        }
        return { content, details };
      }

      if (params.action === "batch") {
        if (!params.steps || params.steps.length === 0) {
          throw new Error("action='batch' requires a non-empty steps array");
        }
        const argv = ["batch"];
        if (params.interactive !== false) argv.push("--interactive");
        if (params.includeForms) argv.push("--forms");
        if (params.maxChars) argv.push("--max-chars", String(params.maxChars));
        if (params.timeout) argv.push("--timeout", String(params.timeout));
        reply = await invoke({
            argv,
            session,
            steps: params.steps,
            includeForms: Boolean(params.includeForms),
          });
        if(!reply.ok)return {isError:true,content:[{type:"text",text:reply.text||reply.error||"Batch failed"}],details:reply.data||{}};
      } else {
        const argv: string[] = [];
        switch (params.action) {
          case "open":
            if (!params.url) throw new Error("action='open' requires url");
            argv.push("open", params.url);
            if (params.waitFor) argv.push("--wait-for", params.waitFor);
            if (params.newTab) argv.push("--new-tab");
            pushCommonFlags(argv, true);
            break;
          case "forms":
            argv.push("forms");
            if (params.url) argv.push(params.url);
            break;
          case "snapshot":
            argv.push("snapshot");
            if (params.url) argv.push(params.url);
            pushCommonFlags(argv, false);
            break;
          case "read": {
            const mode = params.readMode || "markdown";
            argv.push(mode);
            if (params.url) argv.push(params.url);
            if (params.waitFor) argv.push("--wait-for", params.waitFor);
            if (params.scrollRounds) argv.push("--scroll", String(params.scrollRounds));
            if (params.filter) argv.push("--filter", params.filter);
            if (params.allOrigins) argv.push("--all-origins");
            if (params.maxChars) argv.push("--max-chars", String(params.maxChars));
            if (params.offset) argv.push("--offset", String(params.offset));
            break;
          }
          case "click":
            argv.push("click");
            if (params.at) argv.push("--at", params.at);
            else if (params.target) argv.push(params.target);
            else throw new Error("action='click' requires target or at");
            if (params.double) argv.push("--double");
            if (params.right) argv.push("--right");
            pushCommonFlags(argv, true);
            break;
          case "drag":
            argv.push("drag");
            if (params.at) argv.push("--at", params.at);
            else if (params.target) argv.push(params.target);
            else throw new Error("action='drag' requires target or at");
            if (params.toAt) argv.push("--to-at", params.toAt);
            else if (params.to) argv.push("--to", params.to);
            else if (params.dx !== undefined || params.dy !== undefined) {
              argv.push("--by", \`\${params.dx ?? 0},\${params.dy ?? 0}\`);
            } else {
              throw new Error("action='drag' requires to, toAt, or dx/dy");
            }
            if (params.dragSteps !== undefined) argv.push("--steps", String(params.dragSteps));
            if (params.holdMs !== undefined) argv.push("--hold", String(params.holdMs));
            if (params.right) argv.push("--right");
            pushCommonFlags(argv, true);
            break;
          case "type":
            if (!params.target || params.text === undefined) {
              throw new Error("action='type' requires target and text");
            }
            argv.push("type", params.target, params.text);
            if (params.append) argv.push("--append");
            if (params.submit) argv.push("--submit");
            if (params.fast) argv.push("--fast");
            pushCommonFlags(argv, true);
            break;
          case "select":
            if (!params.target || !params.value) {
              throw new Error("action='select' requires target and value");
            }
            argv.push("select", params.target, params.value);
            pushCommonFlags(argv, true);
            break;
          case "check":
          case "uncheck":
          case "hover":
            if (!params.target) throw new Error(\`action='\${params.action}' requires target\`);
            argv.push(params.action, params.target);
            pushCommonFlags(argv, true);
            break;
          case "press":
            if (!params.key) throw new Error("action='press' requires key");
            argv.push("press", params.key);
            if (params.target) argv.push(params.target);
            pushCommonFlags(argv, true);
            break;
          case "scroll":
            argv.push("scroll", params.target || "down");
            if (params.px) argv.push("--px", String(params.px));
            pushCommonFlags(argv, true);
            break;
          case "wait":
            argv.push("wait");
            if (params.text) argv.push("--text", params.text);
            else if (params.gone) argv.push("--gone", params.gone);
            else if (params.target) argv.push("--for", params.target);
            else if (params.url) argv.push("--url", params.url);
            else argv.push(String(params.ms ?? 1000));
            pushCommonFlags(argv, true);
            break;
          case "upload": {
            const list = params.files?.length ? params.files : params.file ? [params.file] : [];
            if (!params.target || list.length === 0) {
              throw new Error("action='upload' requires target and file/files");
            }
            argv.push("upload", params.target, ...list);
            pushCommonFlags(argv, true);
            break;
          }
          case "back":
          case "forward":
          case "reload":
            argv.push(params.action);
            pushCommonFlags(argv, true);
            break;
          case "tabs":
            argv.push("tabs");
            break;
          case "tab_new":
            argv.push("tab", "new");
            if (params.url) argv.push(params.url);
            pushCommonFlags(argv, true);
            break;
          case "tab_switch":
            if (params.tabIndex === undefined) throw new Error("action='tab_switch' requires tabIndex");
            argv.push("tab", String(params.tabIndex));
            pushCommonFlags(argv, true);
            break;
          case "tab_close":
            argv.push("tab", "close");
            if (params.tabIndex !== undefined) argv.push(String(params.tabIndex));
            break;
          case "dialogs":
            if (params.value !== "accept-once" && params.value !== "dismiss") {
              throw new Error("action='dialogs' requires value='accept-once' or 'dismiss'");
            }
            argv.push("dialogs", params.value);
            break;
          case "eval":
            if (!params.text) throw new Error("action='eval' requires text (JS expression or body)");
            argv.push("eval");
            if (params.url) argv.push(params.url);
            argv.push(params.text);
            break;
          case "challenge":
            argv.push("challenge");
            if (params.timeout) argv.push("--timeout", String(params.timeout));
            pushCommonFlags(argv, true);
            break;
          case "status":
            argv.push("status");
            break;
          case "stop":
            argv.push("stop");
            break;
        }
        reply = assertOk(await invoke({ argv, session }));
      }

      textParts.push(reply.text || "ok");
      details = { ...(reply.data || {}) };

      const content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [
        { type: "text", text: textParts.filter(Boolean).join("\\n\\n") },
      ];

      if (wantScreenshot && params.action !== "stop") {
        const tmpShot = params.savePath || path.join(os.tmpdir(), \`bnk-shot-\${crypto.randomBytes(6).toString("hex")}.png\`);
        const shotArgv = ["screenshot", tmpShot, params.fullPage ? "--full-page" : "--annotate"];
        const shotReply = await daemonCall({ argv: shotArgv, session }).catch(() => null);
        if (shotReply?.ok && fs.existsSync(tmpShot)) {
          const b64 = fs.readFileSync(tmpShot).toString("base64");
          content.push({ type: "image", data: b64, mimeType: "image/png" });
          if (!params.savePath) {
            try {
              fs.unlinkSync(tmpShot);
            } catch {
              // ignore
            }
          }
        }
      }

      return { content, details };
    },
  });
}
`,
  },
];

export const BUILT_IN_EXTENSION_FILES = new Set([
  "bnk-bridge.ts",
  ...DEFAULT_BNK_EXTENSIONS.map((e) => e.fileName),
]);

export function syncDefaultExtensions(extensionsDir: string, disabledIds: string[] = []): void {
  fs.mkdirSync(extensionsDir, { recursive: true });
  const disabled = new Set(disabledIds);
  for (const ext of DEFAULT_BNK_EXTENSIONS) {
    const filePath = path.join(extensionsDir, ext.fileName);
    if (disabled.has(ext.id) || disabled.has(ext.fileName)) {
      fs.rmSync(filePath, { force: true });
    } else {
      fs.writeFileSync(filePath, ext.content, "utf8");
    }
  }
}
