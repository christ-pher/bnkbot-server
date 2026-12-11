import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordEpisode } from "./brain.ts";
import { ensureContainerRunning, removeContainer, restartContainer } from "./docker.ts";
import type { Store } from "./store.ts";
import type {
  ChatMessage,
  ContextStats,
  FileAttachment,
  ImageAttachment,
  PendingUiRequest,
  ServerEvent,
  ThinkingLevel,
  ToolCallItem,
} from "./types.ts";

const ALL_BUILTIN_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

export function buildPiToolFlags(toolsCsv?: string): string[] {
  const requested = (toolsCsv || ALL_BUILTIN_TOOLS.join(","))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // Pi's --tools flag is a strict allowlist that strips extension tools (bnk_manage_cron,
  // bnk_manage_tasks, bnk_save_memory, bnk_reload_self, and self-written extensions) unless
  // additive "+tool" syntax is used. Add extra built-ins with "+" and exclude only omitted built-ins.
  const flags: string[] = ["--tools", "+grep,+find,+ls"];
  const requestedSet = new Set(requested);
  const excluded = ALL_BUILTIN_TOOLS.filter((t) => !requestedSet.has(t));
  if (excluded.length > 0) {
    flags.push("--exclude-tools", excluded.join(","));
  }
  return flags;
}

export function resolvePiBinary(): string {
  if (process.env.BNK_PI_BIN && fs.existsSync(process.env.BNK_PI_BIN)) {
    return process.env.BNK_PI_BIN;
  }
  const candidates = [
    path.join(os.homedir(), ".local", "bin", "pi"),
    path.join(os.homedir(), ".pi", "agent", "bin", "pi"),
    "/usr/local/bin/pi",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "pi";
}

/**
 * Splits a UTF-8 stream strictly on LF (\n), stripping an optional preceding CR (\r).
 * Does not split on Unicode U+2028/U+2029 as required by Pi's RPC framing spec.
 */
export function isSilentCronReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const clean = trimmed.replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, "");
  if (/^\[?(?:SILENT|NO_REPLY|HEARTBEAT_OK|PASS)\]?$/i.test(clean)) return true;
  // Also treat messages that narrate briefly and end with an explicit bracketed sentinel
  // (e.g. "Reviewed pending changes — below threshold.\n\n[SILENT]") or a standalone final
  // HEARTBEAT_OK / NO_REPLY line as silent, without false-matching normal English words.
  if (/(?:^|\s)\[(?:SILENT|NO_REPLY|HEARTBEAT_OK|PASS)\][.!?\s`"'*_]*$/i.test(trimmed)) return true;
  if (/(?:^|\n)\s*[`"'*_]*(?:HEARTBEAT_OK|NO_REPLY)[`"'*_]*[.!?]?\s*$/i.test(trimmed)) return true;
  return false;
}

export class LfLineSplitter {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer += chunk;
    const lines: string[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl !== -1) {
      let line = this.buffer.slice(0, nl);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > 0) lines.push(line);
      this.buffer = this.buffer.slice(nl + 1);
      nl = this.buffer.indexOf("\n");
    }
    return lines;
  }

  flush(): string[] {
    if (!this.buffer) return [];
    const rest = this.buffer.endsWith("\r") ? this.buffer.slice(0, -1) : this.buffer;
    this.buffer = "";
    return rest ? [rest] : [];
  }
}

interface PendingRpc {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface TurnDraft {
  text: string;
  thinking: string;
  tools: Map<string, ToolCallItem>;
  error?: string;
}

interface RunWaiter {
  resolve: (output: string) => void;
  reject: (err: Error) => void;
}

function extractTextBlocks(content: unknown): { text: string; thinking: string } {
  if (typeof content === "string") return { text: content, thinking: "" };
  if (!Array.isArray(content)) return { text: "", thinking: "" };
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      textParts.push(b.text);
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      thinkingParts.push(b.thinking);
    }
  }
  return { text: textParts.join(""), thinking: thinkingParts.join("") };
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const r = result as Record<string, unknown>;
  if (Array.isArray(r.content)) {
    return r.content
      .map((c) => {
        if (c && typeof c === "object" && (c as Record<string, unknown>).type === "text") {
          return String((c as Record<string, unknown>).text ?? "");
        }
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .slice(0, 6000);
  }
  if (typeof r.text === "string") return r.text.slice(0, 6000);
  return "";
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function writeAgentWakeHelpers(opts: {
  agentDir: string;
  internalUrl: string;
  agentId: string;
  authToken: string;
}): void {
  fs.mkdirSync(opts.agentDir, { recursive: true });
  const envPath = path.join(opts.agentDir, "env.sh");
  const envContent = [
    "# Auto-generated by bnk-agentd on startup — source this in background scripts/crontabs.",
    'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:${PATH:-}"',
    `export BNK_INTERNAL_URL=${shellSingleQuote(opts.internalUrl)}`,
    `export BNK_AGENT_ID=${shellSingleQuote(opts.agentId)}`,
    `export BNK_SERVER_TOKEN=${shellSingleQuote(opts.authToken)}`,
    "",
  ].join("\n");
  fs.writeFileSync(envPath, envContent, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(envPath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }

  const wakePath = path.join(opts.agentDir, "bnk-wake");
  const wakeScript = `#!/usr/bin/env bash
set -euo pipefail

# Ensure standard binary dirs (e.g. /usr/local/bin/node) are on PATH even under minimal cron environments.
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:\${PATH:-}"

# Wake this BNKBot agent asynchronously from a background monitor/cron script.
# Does NOT send a push notification itself — the agent wakes up silently to review,
# replies [SILENT] on false alarms, or writes a real message (which auto-notifies the user).
#
# Usage:
#   /pi-agent/bnk-wake "New deals detected — review /workspace/changes.json"
#   /pi-agent/bnk-wake --label "Stock Monitor" --cooldown 30 --if-busy skip "Item X in stock"

SCRIPT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
if [[ -r "\${SCRIPT_DIR}/env.sh" ]]; then
  # shellcheck disable=SC1091
  source "\${SCRIPT_DIR}/env.sh"
fi

LABEL="Automation"
COOLDOWN=""
IF_BUSY=""
MSG_PARTS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --label|-l) LABEL="\${2:-Automation}"; shift 2 ;;
    --cooldown|-c) COOLDOWN="\${2:-}"; shift 2 ;;
    --if-busy|-b) IF_BUSY="\${2:-}"; shift 2 ;;
    -h|--help)
      echo "Usage: bnk-wake [--label <name>] [--cooldown <sec>] [--if-busy queue|skip] <prompt>"
      exit 0
      ;;
    --) shift; MSG_PARTS+=("$@"); break ;;
    *) MSG_PARTS+=("$1"); shift ;;
  esac
done

MESSAGE="\${MSG_PARTS[*]:-}"
if [[ -z "\${MESSAGE}" && ! -t 0 ]]; then
  MESSAGE="$(cat)"
fi
if [[ -z "\${MESSAGE}" ]]; then
  echo "bnk-wake: prompt message is required" >&2
  exit 2
fi

if [[ -z "\${BNK_INTERNAL_URL:-}" || -z "\${BNK_AGENT_ID:-}" ]]; then
  echo "bnk-wake: BNK_INTERNAL_URL or BNK_AGENT_ID missing (check \${SCRIPT_DIR}/env.sh)" >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "\${NODE_BIN}" && -x /usr/local/bin/node ]]; then
  NODE_BIN="/usr/local/bin/node"
fi

PAYLOAD=""
if [[ -n "\${NODE_BIN}" ]]; then
  PAYLOAD="$(BNK_WAKE_LABEL="$LABEL" BNK_WAKE_MSG="$MESSAGE" BNK_WAKE_COOLDOWN="$COOLDOWN" BNK_WAKE_BUSY="$IF_BUSY" "$NODE_BIN" -e '
    const p = { label: process.env.BNK_WAKE_LABEL || "Automation", message: process.env.BNK_WAKE_MSG || "" };
    if (process.env.BNK_WAKE_COOLDOWN !== "") p.cooldownSec = Number(process.env.BNK_WAKE_COOLDOWN);
    if (process.env.BNK_WAKE_BUSY) p.ifBusy = process.env.BNK_WAKE_BUSY;
    process.stdout.write(JSON.stringify(p));
  ')"
elif command -v python3 >/dev/null 2>&1; then
  PAYLOAD="$(BNK_WAKE_LABEL="$LABEL" BNK_WAKE_MSG="$MESSAGE" BNK_WAKE_COOLDOWN="$COOLDOWN" BNK_WAKE_BUSY="$IF_BUSY" python3 -c '
import json, os, sys
p = {"label": os.environ.get("BNK_WAKE_LABEL") or "Automation", "message": os.environ.get("BNK_WAKE_MSG") or ""}
cd = os.environ.get("BNK_WAKE_COOLDOWN", "")
if cd != "":
    p["cooldownSec"] = float(cd)
busy = os.environ.get("BNK_WAKE_BUSY", "")
if busy:
    p["ifBusy"] = busy
sys.stdout.write(json.dumps(p))
')"
else
  echo "bnk-wake: neither node nor python3 found on PATH ($PATH) to encode JSON payload" >&2
  exit 127
fi

if [[ -z "\${PAYLOAD}" ]]; then
  echo "bnk-wake: failed to construct JSON payload" >&2
  exit 1
fi

AUTH_ARGS=()
if [[ -n "\${BNK_SERVER_TOKEN:-}" ]]; then
  AUTH_ARGS=(-H "Authorization: Bearer \${BNK_SERVER_TOKEN}")
fi

curl -fsS -X POST "\${AUTH_ARGS[@]}" -H "Content-Type: application/json" \\
  -d "$PAYLOAD" "\${BNK_INTERNAL_URL%/}/api/agents/\${BNK_AGENT_ID}/wake"
echo ""
`;
  fs.writeFileSync(wakePath, wakeScript, { encoding: "utf8", mode: 0o755 });
  try {
    fs.chmodSync(wakePath, 0o755);
  } catch {
    // ignore
  }
}

class AgentProcess {
  readonly agentId: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private splitter = new LfLineSplitter();
  private pending = new Map<string, PendingRpc>();
  private draft: TurnDraft | null = null;
  private runOutputs: string[] = [];
  private runTools = new Set<string>();
  private lastUserPrompt = "";
  private runError: string | null = null;
  private settledWaiters: RunWaiter[] = [];
  private idleWaiters: Array<() => void> = [];
  private backgroundQueue: Promise<unknown> = Promise.resolve();
  private currentSource: "chat" | "cron" | "task" | "wake" = "chat";
  private deferredCronMessages: ChatMessage[] = [];
  private cronRunHadSilentSentinel = false;
  private isSilentCapableSource(src = this.currentSource): boolean {
    return src === "cron" || src === "wake";
  }
  private deferredReload = false;
  private turnUpdatedContext = false;
  private uiTimeouts = new Map<string, NodeJS.Timeout>();
  pendingUi = new Map<string, PendingUiRequest>();
  isStreaming = false;
  statusText?: string;
  contextStats?: ContextStats;

  private readonly store: Store;
  private readonly emit: (event: ServerEvent) => void;
  private readonly hasConnectedClients: () => boolean;
  private readonly getInternalUrl: (forDocker: boolean) => string;
  private readonly authToken: string;

  constructor(opts: {
    agentId: string;
    store: Store;
    emit: (event: ServerEvent) => void;
    hasConnectedClients: () => boolean;
    getInternalUrl: (forDocker: boolean) => string;
    authToken: string;
  }) {
    this.agentId = opts.agentId;
    this.store = opts.store;
    this.emit = opts.emit;
    this.hasConnectedClients = opts.hasConnectedClients;
    this.getInternalUrl = opts.getInternalUrl;
    this.authToken = opts.authToken;
  }

  private ensureStarted(): ChildProcessWithoutNullStreams {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return this.proc;
    }

    const agent = this.store.getAgent(this.agentId);
    if (!agent) throw new Error(`Agent not found: ${this.agentId}`);
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);
    writeAgentWakeHelpers({
      agentDir: paths.agentDir,
      internalUrl: this.getInternalUrl(agent.runtime === "docker"),
      agentId: agent.id,
      authToken: this.authToken,
    });

    let child: ChildProcessWithoutNullStreams;

    if (agent.runtime === "docker") {
      const containerName = ensureContainerRunning(
        agent.id,
        paths,
        undefined,
        this.store.getAgentGroupIds(agent.id),
        this.store.getUserProfile().timezone
      );
      const dockerArgs = [
        "exec",
        "-i",
        "-w",
        "/workspace",
        "-e",
        `BNK_INTERNAL_URL=${this.getInternalUrl(true)}`,
        "-e",
        `BNK_AGENT_ID=${agent.id}`,
        "-e",
        "BNK_WORKSPACE_DIR=/workspace",
        "-e",
        "BNK_SERVER_TOKEN",
        containerName,
        "pi",
        "--mode",
        "rpc",
        "--agent-dir",
        "/pi-agent",
        "--session-dir",
        "/pi-sessions",
        "--session-id",
        agent.id,
        "--model",
        agent.model,
        "--thinking",
        agent.thinkingLevel || "off",
        ...buildPiToolFlags(agent.tools),
        "--approve",
        "--offline",
      ];
      child = spawn("docker", dockerArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, BNK_SERVER_TOKEN: this.authToken },
      });
    } else {
      const piBin = resolvePiBinary();
      const args = [
        "--mode",
        "rpc",
        "--agent-dir",
        paths.agentDir,
        "--session-dir",
        paths.sessionsDir,
        "--session-id",
        agent.id,
        "--model",
        agent.model,
        "--thinking",
        agent.thinkingLevel || "off",
        ...buildPiToolFlags(agent.tools),
        "--approve",
        "--offline",
      ];

      child = spawn(piBin, args, {
        cwd: paths.workspace,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          BNK_INTERNAL_URL: this.getInternalUrl(false),
          BNK_AGENT_ID: agent.id,
          BNK_WORKSPACE_DIR: paths.workspace,
          BNK_SERVER_TOKEN: this.authToken,
        },
      });
    }

    this.proc = child;
    this.splitter = new LfLineSplitter();

    // Hydrate live context window stats right after Pi starts (skip if already streaming a turn).
    setTimeout(() => {
      if (this.proc === child && !this.isStreaming) void this.refreshContextStats();
    }, 350);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      for (const line of this.splitter.push(chunk)) {
        this.handleLine(line);
      }
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      const text = chunk.trim();
      if (text) {
        console.error(`[pi:${this.agentId}] ${text}`);
      }
    });

    child.on("error", (err) => {
      console.error(`[pi:${this.agentId}] spawn error:`, err.message);
      this.failAllPending(err);
      this.proc = null;
    });

    child.on("exit", (code, signal) => {
      for (const line of this.splitter.flush()) {
        this.handleLine(line);
      }
      const wasStreaming = this.isStreaming;
      this.isStreaming = false;
      this.proc = null;
      this.clearUiRequests();
      const err = new Error(`Pi exited (code=${code}, signal=${signal})`);
      this.failAllPending(err);
      if (wasStreaming) {
        this.emit({ type: "agent_status", agentId: this.agentId, isStreaming: false });
        this.emit({ type: "run_settled", agentId: this.agentId, aborted: true });
      }
    });

    return child;
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
    for (const w of this.settledWaiters) {
      w.reject(err);
    }
    this.settledWaiters = [];
    this.flushIdleWaiters();
  }

  private flushIdleWaiters(): void {
    const waiters = this.idleWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private waitUntilIdle(timeoutMs: number): Promise<void> {
    if (!this.isStreaming) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.idleWaiters.indexOf(onIdle);
        if (idx !== -1) this.idleWaiters.splice(idx, 1);
        reject(new Error("Timed out waiting for agent to finish current turn"));
      }, timeoutMs);
      const onIdle = () => {
        clearTimeout(timer);
        resolve();
      };
      this.idleWaiters.push(onIdle);
    });
  }

  private clearUiRequests(): void {
    for (const t of this.uiTimeouts.values()) clearTimeout(t);
    this.uiTimeouts.clear();
    this.pendingUi.clear();
  }

  private writeRecord(record: Record<string, unknown>): void {
    const child = this.ensureStarted();
    child.stdin.write(JSON.stringify(record) + "\n", "utf8");
  }

  private sendCommand(command: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC command timed out: ${String(command.type)}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.writeRecord({ id, ...command });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleLine(line: string): void {
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      console.error(`[pi:${this.agentId}] non-JSON stdout:`, line.slice(0, 200));
      return;
    }

    const type = String(rec.type ?? "");

    if (type === "response") {
      const id = typeof rec.id === "string" ? rec.id : "";
      const waiter = this.pending.get(id);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(id);
        if (rec.success) {
          waiter.resolve(rec.data);
        } else {
          waiter.reject(new Error(String(rec.error || "Pi RPC command failed")));
        }
      }
      return;
    }

    if (type === "extension_ui_request") {
      this.handleExtensionUiRequest(rec);
      return;
    }

    if (type === "agent_start") {
      this.isStreaming = true;
      this.runOutputs = [];
      this.runTools.clear();
      this.runError = null;
      this.emit({ type: "agent_status", agentId: this.agentId, isStreaming: true });
      return;
    }

    if (type === "compaction_start" || type === "auto_compaction_start") {
      this.statusText = "Compacting context…";
      this.emit({
        type: "agent_status",
        agentId: this.agentId,
        isStreaming: this.isStreaming,
        statusText: this.statusText,
      });
      if (this.contextStats) {
        this.contextStats = { ...this.contextStats, compacting: true, updatedAt: new Date().toISOString() };
        this.emit({ type: "context_updated", agentId: this.agentId, context: this.contextStats });
      }
      return;
    }

    if (type === "compaction_end" || type === "auto_compaction_end") {
      this.statusText = undefined;
      this.emit({
        type: "agent_status",
        agentId: this.agentId,
        isStreaming: this.isStreaming,
        statusText: undefined,
      });
      const aborted = rec.aborted === true;
      const errMsg = typeof rec.errorMessage === "string" && rec.errorMessage.trim() ? rec.errorMessage.trim() : "";
      const result = rec.result && typeof rec.result === "object" ? (rec.result as Record<string, unknown>) : null;
      if (!aborted && !errMsg && (result || type === "auto_compaction_end")) {
        const reason = typeof rec.reason === "string" ? rec.reason : type === "auto_compaction_end" ? "threshold" : "manual";
        const isAuto = reason === "threshold" || reason === "overflow" || type === "auto_compaction_end";
        const tokensBefore =
          typeof result?.tokensBefore === "number" && Number.isFinite(result.tokensBefore)
            ? result.tokensBefore
            : this.contextStats?.tokens ?? null;
        const tokStr =
          tokensBefore !== null && tokensBefore > 0
            ? ` from ${Math.round(tokensBefore / 1000)}k tokens`
            : "";
        const label = isAuto ? `Auto-compacted${tokStr}` : `Manual compaction${tokStr}`;
        const summary = typeof result?.summary === "string" ? result.summary.trim().slice(0, 1200) : "";
        const sysMsg: ChatMessage = {
          id: crypto.randomUUID(),
          role: "system",
          text: summary ? `[Compaction: ${label}]\n${summary}` : `[Compaction: ${label}]`,
          timestamp: Date.now(),
          source: "compaction",
        };
        const stored = this.store.appendMessage(this.agentId, sysMsg);
        this.emit({ type: "message_created", agentId: this.agentId, message: stored });
      }
      void this.refreshContextStats();
      return;
    }

    if (type === "turn_start") {
      this.draft = { text: "", thinking: "", tools: new Map() };
      this.turnUpdatedContext = false;
      return;
    }

    if (type === "message_update") {
      const ev = rec.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!ev) return;
      if (!this.draft) this.draft = { text: "", thinking: "", tools: new Map() };
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        this.draft.text += ev.delta;
        if (!(this.isSilentCapableSource() && this.deferredCronMessages.length > 0)) {
          this.emit({ type: "text_delta", agentId: this.agentId, delta: ev.delta });
        }
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        this.draft.thinking += ev.delta;
        if (!(this.isSilentCapableSource() && this.deferredCronMessages.length > 0)) {
          this.emit({ type: "thinking_delta", agentId: this.agentId, delta: ev.delta });
        }
      }
      return;
    }

    if (type === "tool_execution_start") {
      if (!this.draft) this.draft = { text: "", thinking: "", tools: new Map() };
      const toolCall: ToolCallItem = {
        id: String(rec.toolCallId ?? crypto.randomUUID()),
        name: String(rec.toolName ?? "tool"),
        args: (rec.args && typeof rec.args === "object" ? rec.args : {}) as Record<string, unknown>,
        status: "running",
      };
      this.draft.tools.set(toolCall.id, toolCall);
      this.runTools.add(toolCall.name);
      if (!(this.isSilentCapableSource() && this.deferredCronMessages.length > 0)) {
        this.emit({ type: "tool_start", agentId: this.agentId, toolCall });
      }
      return;
    }

    if (type === "tool_execution_update") {
      const id = String(rec.toolCallId ?? "");
      const output = extractToolText(rec.partialResult);
      const existing = this.draft?.tools.get(id);
      if (existing) existing.output = output;
      if (!(this.isSilentCapableSource() && this.deferredCronMessages.length > 0)) {
        this.emit({ type: "tool_update", agentId: this.agentId, toolCallId: id, output });
      }
      return;
    }

    if (type === "tool_execution_end") {
      const id = String(rec.toolCallId ?? "");
      const output = extractToolText(rec.result);
      const isError = Boolean(rec.isError);
      const durationMs = typeof rec.durationMs === "number" ? rec.durationMs : undefined;
      const existing = this.draft?.tools.get(id);
      if (existing) {
        existing.status = isError ? "error" : "done";
        existing.output = output;
        existing.durationMs = durationMs;
      }
      if (!(this.isSilentCapableSource() && this.deferredCronMessages.length > 0)) {
        this.emit({
          type: "tool_end",
          agentId: this.agentId,
          toolCallId: id,
          output,
          isError,
          durationMs,
        });
      }
      return;
    }

    if (type === "message_end") {
      const msg = rec.message as Record<string, unknown> | undefined;
      if (msg?.role === "assistant") {
        if (!this.draft) this.draft = { text: "", thinking: "", tools: new Map() };
        const extracted = extractTextBlocks(msg.content);
        if (extracted.text) this.draft.text = extracted.text;
        if (extracted.thinking) this.draft.thinking = extracted.thinking;
        if (msg.stopReason === "error" || msg.errorMessage) {
          this.draft.error = String(msg.errorMessage || "Model returned an error");
          this.runError = this.draft.error;
        }
        if (this.updateContextFromAssistantMessage(msg)) {
          this.turnUpdatedContext = true;
        }
      }
      return;
    }

    if (type === "turn_end") {
      const draft = this.draft;
      this.draft = null;
      const msg = rec.message as Record<string, unknown> | undefined;
      if (!this.turnUpdatedContext) {
        if (!this.updateContextFromAssistantMessage(msg)) {
          void this.refreshContextStats();
        }
        this.turnUpdatedContext = true;
      }
      const extracted = extractTextBlocks(msg?.content);
      const text = (extracted.text || draft?.text || "").trim();
      const thinking = (extracted.thinking || draft?.thinking || "").trim();
      const toolCalls = draft ? [...draft.tools.values()] : [];
      const error = draft?.error || (typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined);

      if (text || toolCalls.length > 0 || error) {
        // Silent cron/wake runs: buffer the trigger & intermediate tool-call turns (even if
        // narrated) until the bot emits a real non-silent final message (or error). If it
        // ends with [SILENT]/HEARTBEAT_OK, drop buffered clutter so chat stays quiet.
        if (this.isSilentCapableSource() && !error) {
          if (text && isSilentCronReply(text)) {
            this.cronRunHadSilentSentinel = true;
            this.deferredCronMessages = [];
            return;
          }
          if (toolCalls.length > 0 && this.deferredCronMessages.length > 0) {
            this.deferredCronMessages.push({
              id: crypto.randomUUID(),
              role: "assistant",
              text,
              thinking: thinking || undefined,
              toolCalls,
              timestamp: Date.now(),
              source: this.currentSource,
            });
            return;
          }
        }

        if (this.deferredCronMessages.length > 0) {
          for (const deferred of this.deferredCronMessages.splice(0)) {
            const stored = this.store.appendMessage(this.agentId, deferred);
            this.emit({
              type: deferred.role === "assistant" ? "message_final" : "message_created",
              agentId: this.agentId,
              message: stored,
            });
          }
        }

        if (text) this.runOutputs.push(text);
        const finalMessage: ChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          text,
          thinking: thinking || undefined,
          toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
          timestamp: Date.now(),
          source: this.currentSource,
          error,
        };
        this.store.appendMessage(this.agentId, finalMessage);
        this.emit({ type: "message_final", agentId: this.agentId, message: finalMessage });
        const updated = this.store.getAgent(this.agentId);
        if (updated) this.emit({ type: "agent_updated", agent: updated });
      }
      return;
    }

    if (type === "agent_settled") {
      const aborted = Boolean(rec.aborted);
      const wasSilentCron = this.isSilentCapableSource() && this.cronRunHadSilentSentinel;
      const settledSource = this.currentSource;
      const lastReply = this.runOutputs[this.runOutputs.length - 1]?.trim() || "";
      const finalText = lastReply || (this.runError ? `Error: ${this.runError}` : "");
      this.deferredCronMessages = [];
      this.cronRunHadSilentSentinel = false;
      this.isStreaming = false;
      this.statusText = undefined;
      this.emit({ type: "agent_status", agentId: this.agentId, isStreaming: false });
      this.emit({
        type: "run_settled",
        agentId: this.agentId,
        aborted,
        source: settledSource,
        ...(finalText ? { finalText } : {}),
      });

      const combinedOutput = this.runOutputs.join("\n\n").trim();

      // Auto-index completed turns into the agent's SQLite brain.db so past context stays
      // searchable via FTS5 even after session resets or context compaction.
      if (combinedOutput && !aborted && this.lastUserPrompt) {
        try {
          const paths = this.store.getAgentPaths(this.agentId);
          recordEpisode(paths.brainDb, {
            title: this.lastUserPrompt.replace(/\s+/g, " ").slice(0, 90),
            userPrompt: this.lastUserPrompt,
            summary: combinedOutput.slice(0, 1200),
            outcome: this.runError ? "error" : "done",
            tags: this.currentSource,
            toolsUsed: [...this.runTools],
          });
        } catch {
          // non-fatal
        }
      }

      void this.refreshContextStats();

      const waiters = this.settledWaiters.splice(0);
      for (const w of waiters) {
        if (this.runError && !combinedOutput) {
          w.reject(new Error(this.runError));
        } else {
          w.resolve(
            combinedOutput ||
              (aborted ? "(aborted)" : wasSilentCron ? "" : "(completed with no text output)")
          );
        }
      }

      if (this.deferredReload) {
        this.deferredReload = false;
        void this.stop();
      }
      this.flushIdleWaiters();
      return;
    }

    if (type === "extension_error") {
      this.emit({
        type: "error",
        agentId: this.agentId,
        message: `Extension error (${String(rec.extensionPath ?? "")}): ${String(rec.error ?? "")}`,
      });
    }
  }

  private handleExtensionUiRequest(rec: Record<string, unknown>): void {
    const id = String(rec.id ?? "");
    const method = String(rec.method ?? "");

    if (method === "notify") {
      const notifyType =
        rec.notifyType === "warning" || rec.notifyType === "error" ? rec.notifyType : "info";
      this.emit({
        type: "extension_notify",
        agentId: this.agentId,
        message: String(rec.message ?? ""),
        notifyType,
      });
      return;
    }

    if (method === "setStatus") {
      this.statusText = typeof rec.statusText === "string" ? rec.statusText : undefined;
      this.emit({
        type: "agent_status",
        agentId: this.agentId,
        isStreaming: this.isStreaming,
        statusText: this.statusText,
      });
      return;
    }

    if (method === "confirm" || method === "select" || method === "input" || method === "editor") {
      if (!this.hasConnectedClients()) {
        // Avoid hanging unattended cron/task runs when no phone is connected.
        this.writeRecord({ type: "extension_ui_response", id, cancelled: true });
        return;
      }
      const req: PendingUiRequest = {
        id,
        agentId: this.agentId,
        method,
        title: String(rec.title ?? "Agent Request"),
        message: typeof rec.message === "string" ? rec.message : undefined,
        options: Array.isArray(rec.options) ? rec.options.map(String) : undefined,
        placeholder: typeof rec.placeholder === "string" ? rec.placeholder : undefined,
        prefill: typeof rec.prefill === "string" ? rec.prefill : undefined,
        timeout: typeof rec.timeout === "number" ? rec.timeout : undefined,
      };
      this.pendingUi.set(id, req);
      this.emit({ type: "extension_ui_request", agentId: this.agentId, request: req });

      const fallbackMs = req.timeout ? req.timeout + 1000 : 300_000;
      const timer = setTimeout(() => {
        if (this.pendingUi.has(id)) {
          this.pendingUi.delete(id);
          this.uiTimeouts.delete(id);
          this.writeRecord({ type: "extension_ui_response", id, cancelled: true });
        }
      }, fallbackMs);
      this.uiTimeouts.set(id, timer);
    }
  }

  respondUi(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): boolean {
    if (!this.pendingUi.has(response.id)) return false;
    this.pendingUi.delete(response.id);
    const timer = this.uiTimeouts.get(response.id);
    if (timer) {
      clearTimeout(timer);
      this.uiTimeouts.delete(response.id);
    }
    this.writeRecord({ type: "extension_ui_response", ...response });
    return true;
  }

  async prompt(opts: {
    message: string;
    images?: ImageAttachment[];
    files?: FileAttachment[];
    streamingBehavior?: "steer" | "followUp";
    source?: "chat" | "cron" | "task" | "wake";
  }): Promise<{ disposition: string }> {
    const source = opts.source ?? "chat";
    this.currentSource = source;
    this.lastUserPrompt = opts.message;

    const savedFiles =
      opts.files && opts.files.length > 0
        ? this.store.saveWorkspaceFiles(this.agentId, opts.files)
        : [];

    const userMsg: ChatMessage = {
      id: crypto.randomUUID(),
      role: source === "chat" ? "user" : "system",
      text: opts.message,
      images: opts.images && opts.images.length > 0 ? opts.images : undefined,
      files: savedFiles.length > 0 ? savedFiles : undefined,
      timestamp: Date.now(),
      source,
    };
    this.cronRunHadSilentSentinel = false;
    if (this.isSilentCapableSource(source)) {
      // Defer writing the trigger event marker until the bot produces a non-silent reply or error.
      this.deferredCronMessages = [userMsg];
    } else {
      this.deferredCronMessages = [];
      const storedUserMsg = this.store.appendMessage(this.agentId, userMsg);
      this.emit({ type: "message_created", agentId: this.agentId, message: storedUserMsg });
      const updated = this.store.getAgent(this.agentId);
      if (updated) this.emit({ type: "agent_updated", agent: updated });
    }

    let promptMessage = opts.message;
    if (source === "cron") {
      promptMessage +=
        "\n\n[Scheduler note: Follow this job's reporting instructions. If this is a silent-unless-triggered check and nothing notable came up, reply with exactly [SILENT] and nothing else (your run is still logged in cron history without messaging the user). If this is an always-report job, reply normally.]";
    } else if (source === "wake") {
      promptMessage +=
        "\n\n[Automation wakeup note: Triggered by your own background script/monitor (no notification was sent to the user yet). Review the event carefully. If it is NOT worth alerting the user (false alarm, duplicate, below threshold), reply with exactly [SILENT] and nothing else so chat stays clean and no notification fires. If it IS worth alerting the user, write a concise message — your reply will automatically post to chat and send one push notification (no need to also call bnk_notify).]";
    }
    if (savedFiles.length > 0) {
      const list = savedFiles
        .map((f) => {
          const kb = f.size ? `${Math.max(1, Math.round(f.size / 1024))} KB` : "";
          return `- ${f.path} (${f.name}${f.mimeType ? `, ${f.mimeType}` : ""}${kb ? `, ${kb}` : ""})`;
        })
        .join("\n");
      promptMessage = `${opts.message}\n\n[Attached files saved in your workspace — inspect them with read/bash:]\n${list}`;
    }

    const payload: Record<string, unknown> = {
      type: "prompt",
      message: promptMessage,
    };
    if (opts.images && opts.images.length > 0) {
      payload.images = opts.images;
    }
    const wasStreaming = this.isStreaming;
    if (wasStreaming) {
      payload.streamingBehavior = opts.streamingBehavior || "steer";
    } else {
      // Mark streaming before dispatching so concurrent cron/wake/task runs wait cleanly
      // even while async before_agent_start hooks run inside Pi.
      this.isStreaming = true;
    }

    try {
      const data = (await this.sendCommand(payload)) as { disposition?: string } | undefined;
      return { disposition: data?.disposition ?? "started" };
    } catch (err) {
      if (!wasStreaming) {
        this.isStreaming = false;
        this.flushIdleWaiters();
      }
      throw err;
    }
  }

  async promptAndWait(opts: {
    message: string;
    source: "cron" | "task" | "wake";
    timeoutMs?: number;
  }): Promise<string> {
    const defaultTimeout = Number(process.env.BNK_RUN_TIMEOUT_MS) || 2_700_000;
    const timeoutMs = opts.timeoutMs ?? defaultTimeout;

    const run = async (): Promise<string> => {
      // Wait for any active chat/background turn to settle before dispatching so
      // settledWaiters always captures THIS cron/task's own output cleanly.
      await this.waitUntilIdle(timeoutMs);

      let entry!: RunWaiter;
      let timer!: NodeJS.Timeout;
      const waitPromise = new Promise<string>((resolve, reject) => {
        timer = setTimeout(() => {
          const idx = this.settledWaiters.indexOf(entry);
          if (idx !== -1) this.settledWaiters.splice(idx, 1);
          reject(new Error(`Agent run timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);

        entry = {
          resolve: (out) => {
            clearTimeout(timer);
            resolve(out);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        this.settledWaiters.push(entry);
      });

      try {
        const { disposition } = await this.prompt({
          message: opts.message,
          source: opts.source,
          streamingBehavior: "followUp",
        });

        if (disposition === "handled") {
          clearTimeout(timer);
          const idx = this.settledWaiters.indexOf(entry);
          if (idx !== -1) this.settledWaiters.splice(idx, 1);
          return "Handled immediately by extension command.";
        }
        return await waitPromise;
      } catch (err) {
        clearTimeout(timer);
        const idx = this.settledWaiters.indexOf(entry);
        if (idx !== -1) this.settledWaiters.splice(idx, 1);
        throw err;
      }
    };

    // Serialize background cron/task runs on this agent so concurrent triggers never race.
    const next = this.backgroundQueue.catch(() => {}).then(run);
    this.backgroundQueue = next.catch(() => {});
    return next;
  }

  async abort(): Promise<void> {
    if (!this.proc) return;
    await this.sendCommand({ type: "clear_queue" }).catch(() => {});
    await this.sendCommand({ type: "abort" }, 15_000).catch(() => {});
  }

  async newSession(): Promise<void> {
    this.store.clearMessages(this.agentId);
    // Stop any live Pi process first so it cannot flush stale entries back to disk,
    // then purge primary/orphaned 1-on-1 session files so the next turn starts genuinely fresh
    // under the canonical `--session-id <agentId>` (and survives restarts without resurrecting old history).
    if (this.proc) {
      await this.stop();
    }
    this.store.purgePiSessionFiles(this.agentId);

    const agent = this.store.getAgent(this.agentId);
    const cfg = this.store.getInferenceConfig();
    const modelId = agent?.model?.includes("/")
      ? agent.model.split("/").slice(1).join("/")
      : agent?.model;
    const modelCfg = cfg.models.find((m) => m.id === modelId);
    const contextWindow = this.contextStats?.contextWindow ?? modelCfg?.contextWindow ?? null;
    this.contextStats = {
      tokens: 0,
      contextWindow,
      percent: 0,
      totalInput: 0,
      totalOutput: 0,
      totalMessages: 0,
      compacting: false,
      updatedAt: new Date().toISOString(),
    };
    this.store.saveContextStats(this.agentId, this.contextStats);
    this.emit({ type: "context_updated", agentId: this.agentId, context: this.contextStats });
    const updated = this.store.getAgent(this.agentId);
    if (updated) this.emit({ type: "agent_updated", agent: updated });
  }

  private updateContextFromAssistantMessage(msg: Record<string, unknown> | undefined): boolean {
    if (!msg || (msg.role !== undefined && msg.role !== "assistant")) return false;
    if (msg.stopReason === "error" || msg.stopReason === "aborted") return false;
    const usage = msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : null;
    if (!usage) return false;

    const inp = Number(usage.input ?? 0) || 0;
    const out = Number(usage.output ?? 0) || 0;
    const cacheRead = Number(usage.cacheRead ?? 0) || 0;
    const cacheWrite = Number(usage.cacheWrite ?? 0) || 0;
    const totalTokens =
      typeof usage.totalTokens === "number" && usage.totalTokens > 0
        ? usage.totalTokens
        : inp + out + cacheRead + cacheWrite;
    if (totalTokens <= 0) return false;

    const prev = this.contextStats ?? this.store.getSavedContextStats(this.agentId);
    let contextWindow = prev?.contextWindow ?? null;
    if (!contextWindow) {
      const agent = this.store.getAgent(this.agentId);
      const cfg = this.store.getInferenceConfig();
      const modelId = agent?.model?.includes("/")
        ? agent.model.split("/").slice(1).join("/")
        : agent?.model;
      contextWindow = cfg.models.find((m) => m.id === modelId)?.contextWindow ?? null;
    }
    const percent =
      contextWindow && contextWindow > 0
        ? Math.round((totalTokens / contextWindow) * 1000) / 10
        : null;

    this.contextStats = {
      tokens: totalTokens,
      contextWindow,
      percent,
      totalInput: (prev?.totalInput ?? 0) + inp,
      totalOutput: (prev?.totalOutput ?? 0) + out,
      totalMessages: (prev?.totalMessages ?? 0) + 1,
      compacting: false,
      updatedAt: new Date().toISOString(),
    };
    this.store.saveContextStats(this.agentId, this.contextStats);
    this.emit({ type: "context_updated", agentId: this.agentId, context: this.contextStats });
    return true;
  }

  async refreshContextStats(): Promise<ContextStats | undefined> {
    if (!this.proc) return this.contextStats;
    try {
      const data = (await this.sendCommand({ type: "get_session_stats" }, 10_000)) as
        | {
            totalMessages?: number;
            tokens?: { input?: number; output?: number; total?: number };
            contextUsage?: { tokens?: number | null; contextWindow?: number | null; percent?: number | null };
          }
        | undefined;
      if (!data) return this.contextStats;
      const cu = data.contextUsage;
      const tokens = typeof cu?.tokens === "number" ? cu.tokens : null;
      const contextWindow = typeof cu?.contextWindow === "number" ? cu.contextWindow : null;
      const percent =
        typeof cu?.percent === "number"
          ? Math.round(cu.percent * 10) / 10
          : tokens !== null && contextWindow && contextWindow > 0
          ? Math.round((tokens / contextWindow) * 1000) / 10
          : null;
      this.contextStats = {
        tokens,
        contextWindow,
        percent,
        totalInput: Number(data.tokens?.input ?? 0),
        totalOutput: Number(data.tokens?.output ?? 0),
        totalMessages: Number(data.totalMessages ?? 0),
        compacting: false,
        updatedAt: new Date().toISOString(),
      };
      this.store.saveContextStats(this.agentId, this.contextStats);
      this.emit({ type: "context_updated", agentId: this.agentId, context: this.contextStats });
      return this.contextStats;
    } catch {
      return this.contextStats;
    }
  }

  async compact(): Promise<ContextStats | undefined> {
    this.ensureStarted();
    await this.sendCommand({ type: "compact" }, 120_000);
    return this.refreshContextStats();
  }

  async execBinaryWithEnv(
    bin: string,
    binArgs: string[],
    envVars: Record<string, string>,
    timeoutMs = 60_000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const agent = this.store.getAgent(this.agentId);
    if (!agent) throw new Error(`Agent not found: ${this.agentId}`);
    const paths = this.store.ensureAgentFilesystem(agent);

    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      if (agent.runtime === "docker") {
        const containerName = ensureContainerRunning(
          agent.id,
          paths,
          undefined,
          this.store.getAgentGroupIds(agent.id),
          this.store.getUserProfile().timezone
        );
        const args = ["exec", "-i", "-w", "/workspace"];
        for (const k of Object.keys(envVars)) {
          args.push("-e", k);
        }
        args.push(containerName, bin, ...binArgs);
        child = spawn("docker", args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...envVars },
        });
      } else {
        child = spawn(bin, binArgs, {
          cwd: paths.workspace,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...envVars },
        });
      }
      child.stdin.end();

      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() });
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (stdout.length < 64_000) stdout += d;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        if (stderr.length < 32_000) stderr += d;
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  }

  async execWithEnv(
    command: string,
    envVars: Record<string, string>,
    timeoutMs = 60_000
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    const agent = this.store.getAgent(this.agentId);
    if (!agent) throw new Error(`Agent not found: ${this.agentId}`);
    const paths = this.store.ensureAgentFilesystem(agent);

    return new Promise((resolve, reject) => {
      let child: ChildProcessWithoutNullStreams;
      if (agent.runtime === "docker") {
        const containerName = ensureContainerRunning(
          agent.id,
          paths,
          undefined,
          this.store.getAgentGroupIds(agent.id),
          this.store.getUserProfile().timezone
        );
        const args = ["exec", "-i", "-w", "/workspace"];
        // Pass bare `-e KEY` and supply values via child process env so secrets never appear in host ps/argv.
        for (const k of Object.keys(envVars)) {
          args.push("-e", k);
        }
        args.push(containerName, "bash", "-lc", command);
        child = spawn("docker", args, {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...envVars },
        });
      } else {
        child = spawn("bash", ["-lc", command], {
          cwd: paths.workspace,
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, ...envVars },
        });
      }
      child.stdin.end();

      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve({ exitCode: 124, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`.trim() });
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (stdout.length < 64_000) stdout += d;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        if (stderr.length < 32_000) stderr += d;
      });
      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode: code ?? 1, stdout, stderr });
      });
    });
  }

  async setModel(qualifiedModel: string): Promise<void> {
    if (!this.proc) return;
    const slash = qualifiedModel.indexOf("/");
    if (slash === -1) return;
    const provider = qualifiedModel.slice(0, slash);
    const modelId = qualifiedModel.slice(slash + 1);
    await this.sendCommand({ type: "set_model", provider, modelId });
    void this.refreshContextStats();
  }

  async setThinkingLevel(level: ThinkingLevel): Promise<void> {
    if (!this.proc) return;
    await this.sendCommand({ type: "set_thinking_level", level });
  }

  scheduleReload(): void {
    if (this.isStreaming) {
      this.deferredReload = true;
    } else {
      void this.stop();
    }
  }

  async stop(): Promise<void> {
    const child = this.proc;
    if (!child) return;
    this.proc = null;
    this.isStreaming = false;
    this.clearUiRequests();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const killer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3000);
      child.once("exit", () => {
        clearTimeout(killer);
        resolve();
      });
    });
  }
}

export class PiRuntimeManager {
  private processes = new Map<string, AgentProcess>();
  private readonly store: Store;
  private readonly emit: (event: ServerEvent) => void;
  private readonly hasConnectedClients: () => boolean;
  private readonly getInternalUrl: (forDocker: boolean) => string;
  private readonly getAgentToken: (agentId: string) => string;

  constructor(opts: {
    store: Store;
    emit: (event: ServerEvent) => void;
    hasConnectedClients: () => boolean;
    getInternalUrl: (forDocker: boolean) => string;
    getAgentToken: (agentId: string) => string;
  }) {
    this.store = opts.store;
    this.emit = opts.emit;
    this.hasConnectedClients = opts.hasConnectedClients;
    this.getInternalUrl = opts.getInternalUrl;
    this.getAgentToken = opts.getAgentToken;
  }

  private getOrCreate(agentId: string): AgentProcess {
    let proc = this.processes.get(agentId);
    if (!proc) {
      proc = new AgentProcess({
        agentId,
        store: this.store,
        emit: this.emit,
        hasConnectedClients: this.hasConnectedClients,
        getInternalUrl: this.getInternalUrl,
        authToken: this.getAgentToken(agentId),
      });
      this.processes.set(agentId, proc);
    }
    return proc;
  }

  isStreaming(agentId: string): boolean {
    return this.processes.get(agentId)?.isStreaming ?? false;
  }

  getStatusText(agentId: string): string | undefined {
    return this.processes.get(agentId)?.statusText;
  }

  getPendingUiRequests(agentId: string): PendingUiRequest[] {
    const proc = this.processes.get(agentId);
    return proc ? [...proc.pendingUi.values()] : [];
  }

  getContextStats(agentId: string): ContextStats | undefined {
    const proc = this.processes.get(agentId);
    if (proc?.contextStats) return proc.contextStats;
    const agent = this.store.getAgent(agentId);
    if (!agent) return undefined;
    const cfg = this.store.getInferenceConfig();
    const modelId = agent.model.includes("/") ? agent.model.split("/").slice(1).join("/") : agent.model;
    const modelCfg = cfg.models.find((m) => m.id === modelId);
    const configuredWindow = modelCfg?.contextWindow ?? null;

    let persisted = this.store.getSavedContextStats(agentId);
    if (!persisted) {
      persisted = this.store.readPiSessionContextStats(agentId, configuredWindow);
      if (persisted) {
        this.store.saveContextStats(agentId, persisted);
      }
    }
    if (persisted) {
      const contextWindow = configuredWindow ?? persisted.contextWindow ?? null;
      const percent =
        persisted.tokens !== null && contextWindow && contextWindow > 0
          ? Math.round((persisted.tokens / contextWindow) * 1000) / 10
          : persisted.percent;
      return {
        ...persisted,
        contextWindow,
        percent,
        compacting: false,
      };
    }

    if (!configuredWindow) return undefined;
    return {
      tokens: null,
      contextWindow: configuredWindow,
      percent: null,
      totalInput: 0,
      totalOutput: 0,
      totalMessages: 0,
      updatedAt: agent.updatedAt,
    };
  }

  refreshContextStats(agentId: string) {
    return this.processes.get(agentId)?.refreshContextStats() ?? Promise.resolve(undefined);
  }

  compact(agentId: string) {
    return this.getOrCreate(agentId).compact();
  }

  execWithEnv(agentId: string, command: string, envVars: Record<string, string>, timeoutMs?: number) {
    return this.getOrCreate(agentId).execWithEnv(command, envVars, timeoutMs);
  }

  execBinaryWithEnv(
    agentId: string,
    bin: string,
    binArgs: string[],
    envVars: Record<string, string>,
    timeoutMs?: number
  ) {
    return this.getOrCreate(agentId).execBinaryWithEnv(bin, binArgs, envVars, timeoutMs);
  }

  prompt(
    agentId: string,
    opts: {
      message: string;
      images?: ImageAttachment[];
      files?: FileAttachment[];
      streamingBehavior?: "steer" | "followUp";
    }
  ) {
    return this.getOrCreate(agentId).prompt({ ...opts, source: "chat" });
  }

  promptAndWait(agentId: string, opts: { message: string; source: "cron" | "task" | "wake"; timeoutMs?: number }) {
    return this.getOrCreate(agentId).promptAndWait(opts);
  }

  syncWakeHelpers(agentId?: string): void {
    const targets = agentId
      ? [this.store.getAgent(agentId)].filter((a): a is NonNullable<typeof a> => Boolean(a))
      : this.store.listAgents();
    for (const ag of targets) {
      const paths = this.store.getAgentPaths(ag.id);
      writeAgentWakeHelpers({
        agentDir: paths.agentDir,
        internalUrl: this.getInternalUrl(ag.runtime === "docker"),
        agentId: ag.id,
        authToken: this.getAgentToken(ag.id),
      });
    }
  }

  abort(agentId: string) {
    return this.processes.get(agentId)?.abort() ?? Promise.resolve();
  }

  newSession(agentId: string) {
    return this.getOrCreate(agentId).newSession();
  }

  setModel(agentId: string, model: string) {
    return this.processes.get(agentId)?.setModel(model) ?? Promise.resolve();
  }

  setThinkingLevel(agentId: string, level: ThinkingLevel) {
    return this.processes.get(agentId)?.setThinkingLevel(level) ?? Promise.resolve();
  }

  respondUi(
    agentId: string,
    response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }
  ): boolean {
    return this.processes.get(agentId)?.respondUi(response) ?? false;
  }

  async reloadAgent(agentId: string, deferred = false): Promise<void> {
    const proc = this.processes.get(agentId);
    if (!proc) return;
    if (deferred) {
      proc.scheduleReload();
    } else {
      await proc.stop();
    }
  }

  async stopAgent(agentId: string, removeDockerContainer = false): Promise<void> {
    const proc = this.processes.get(agentId);
    if (proc) {
      this.processes.delete(agentId);
      await proc.stop();
    }
    if (removeDockerContainer) {
      removeContainer(agentId);
    }
  }

  async restartContainer(agentId: string): Promise<void> {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    if (agent.runtime !== "docker") {
      throw new Error("Agent is not running in Docker mode");
    }
    await this.stopAgent(agentId, false);
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);
    writeAgentWakeHelpers({
      agentDir: paths.agentDir,
      internalUrl: this.getInternalUrl(true),
      agentId: agent.id,
      authToken: this.getAgentToken(agent.id),
    });
    // Ensure container exists (and auto-upgrades if lacking --init), then restart it cleanly.
    const existed = restartContainer(agent.id);
    const tz = this.store.getUserProfile().timezone;
    if (!existed) {
      ensureContainerRunning(agent.id, paths, undefined, this.store.getAgentGroupIds(agent.id), tz);
    } else {
      // Also run ensureContainerRunning in case the restarted container was legacy (no --init / group / tz change)
      ensureContainerRunning(agent.id, paths, undefined, this.store.getAgentGroupIds(agent.id), tz);
    }
  }

  async rebuildContainer(agentId: string): Promise<void> {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    if (agent.runtime !== "docker") {
      throw new Error("Agent is not running in Docker mode");
    }
    await this.stopAgent(agentId, true);
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);
    writeAgentWakeHelpers({
      agentDir: paths.agentDir,
      internalUrl: this.getInternalUrl(agent.runtime === "docker"),
      agentId: agent.id,
      authToken: this.getAgentToken(agent.id),
    });
    ensureContainerRunning(
      agent.id,
      paths,
      undefined,
      this.store.getAgentGroupIds(agent.id),
      this.store.getUserProfile().timezone
    );
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.processes.values()].map((p) => p.stop()));
    this.processes.clear();
  }
}
