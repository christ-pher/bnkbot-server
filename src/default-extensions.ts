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
      "Adds ask_user tool for native iOS multiple-choice / text follow-ups when genuinely blocked.",
    content: `import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "ask_user",
    label: "Ask User Follow-Up",
    description:
      "Ask the user a concise follow-up question via a native iOS ActionSheet (multiple choice) or text prompt. ONLY use when genuinely blocked by an ambiguous requirement, irreversible decision, or missing user preference — handle routine choices autonomously.",
    parameters: Type.Object({
      question: Type.String({ description: "Short, clear question for the user" }),
      options: Type.Optional(
        Type.Array(Type.String(), {
          description: "Optional 2-6 concise tappable choices (renders a native iOS ActionSheet)",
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

      if (params.options && params.options.length >= 2) {
        const picked = await ctx.ui.select(params.question, params.options.slice(0, 8));
        if (!picked) {
          return {
            content: [{ type: "text", text: "User cancelled the selection." }],
            details: { cancelled: true },
          };
        }
        return {
          content: [{ type: "text", text: \`User selected: \${picked}\` }],
          details: { answer: picked },
        };
      }

      const answer = await ctx.ui.input(params.question, params.placeholder || "");
      if (answer === undefined) {
        return {
          content: [{ type: "text", text: "User cancelled the prompt." }],
          details: { cancelled: true },
        };
      }
      return {
        content: [{ type: "text", text: \`User replied: \${answer}\` }],
        details: { answer },
      };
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
    label: "Context & Compaction Guard",
    description:
      "Caps runaway huge bash/read outputs to protect context and saves compaction summaries into brain.db.",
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

  // 2. Archive compaction summaries into SQLite brain.db so long-term context is never lost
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
