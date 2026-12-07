import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { recordEpisode } from "./brain.ts";
import { ensureContainerRunning, removeContainer } from "./docker.ts";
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
  const clean = text.trim().replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, "");
  return /^\[?(?:SILENT|NO_REPLY|HEARTBEAT_OK|PASS)\]?$/i.test(clean);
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
  private currentSource: "chat" | "cron" | "task" = "chat";
  private deferredCronMessages: ChatMessage[] = [];
  private cronRunHadSilentSentinel = false;
  private deferredReload = false;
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

    let child: ChildProcessWithoutNullStreams;

    if (agent.runtime === "docker") {
      const containerName = ensureContainerRunning(
        agent.id,
        paths,
        undefined,
        this.store.getAgentGroupIds(agent.id)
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
        `BNK_SERVER_TOKEN=${this.authToken}`,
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

    // Hydrate live context window stats right after Pi starts.
    setTimeout(() => {
      if (this.proc === child) void this.refreshContextStats();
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
      void this.refreshContextStats();
      return;
    }

    if (type === "turn_start") {
      this.draft = { text: "", thinking: "", tools: new Map() };
      return;
    }

    if (type === "message_update") {
      const ev = rec.assistantMessageEvent as Record<string, unknown> | undefined;
      if (!ev) return;
      if (!this.draft) this.draft = { text: "", thinking: "", tools: new Map() };
      if (ev.type === "text_delta" && typeof ev.delta === "string") {
        this.draft.text += ev.delta;
        if (!(this.currentSource === "cron" && this.deferredCronMessages.length > 0)) {
          this.emit({ type: "text_delta", agentId: this.agentId, delta: ev.delta });
        }
      } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
        this.draft.thinking += ev.delta;
        if (!(this.currentSource === "cron" && this.deferredCronMessages.length > 0)) {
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
      if (!(this.currentSource === "cron" && this.deferredCronMessages.length > 0)) {
        this.emit({ type: "tool_start", agentId: this.agentId, toolCall });
      }
      return;
    }

    if (type === "tool_execution_update") {
      const id = String(rec.toolCallId ?? "");
      const output = extractToolText(rec.partialResult);
      const existing = this.draft?.tools.get(id);
      if (existing) existing.output = output;
      if (!(this.currentSource === "cron" && this.deferredCronMessages.length > 0)) {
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
      if (!(this.currentSource === "cron" && this.deferredCronMessages.length > 0)) {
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
      }
      return;
    }

    if (type === "turn_end") {
      const draft = this.draft;
      this.draft = null;
      const msg = rec.message as Record<string, unknown> | undefined;
      const extracted = extractTextBlocks(msg?.content);
      const text = (extracted.text || draft?.text || "").trim();
      const thinking = (extracted.thinking || draft?.thinking || "").trim();
      const toolCalls = draft ? [...draft.tools.values()] : [];
      const error = draft?.error || (typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined);

      if (text || toolCalls.length > 0 || error) {
        // Silent cron runs: buffer the scheduled trigger & tool-only steps until the bot emits
        // a real non-silent message (or error). If it replies [SILENT]/HEARTBEAT_OK, drop chat clutter.
        if (this.currentSource === "cron" && !error) {
          if (text && isSilentCronReply(text)) {
            this.cronRunHadSilentSentinel = true;
            return;
          }
          if (!text && toolCalls.length > 0 && this.deferredCronMessages.length > 0) {
            this.deferredCronMessages.push({
              id: crypto.randomUUID(),
              role: "assistant",
              text: "",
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
      const wasSilentCron = this.currentSource === "cron" && this.cronRunHadSilentSentinel;
      this.deferredCronMessages = [];
      this.cronRunHadSilentSentinel = false;
      this.isStreaming = false;
      this.statusText = undefined;
      this.emit({ type: "agent_status", agentId: this.agentId, isStreaming: false });
      this.emit({ type: "run_settled", agentId: this.agentId, aborted });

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

      const fallbackMs = req.timeout ? req.timeout + 1000 : 60_000;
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
    source?: "chat" | "cron" | "task";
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
    if (source === "cron") {
      // Defer writing the scheduled event marker until the bot produces a non-silent reply or error.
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
    if (this.isStreaming) {
      payload.streamingBehavior = opts.streamingBehavior || "steer";
    }

    const data = (await this.sendCommand(payload)) as { disposition?: string } | undefined;
    return { disposition: data?.disposition ?? "started" };
  }

  async promptAndWait(opts: {
    message: string;
    source: "cron" | "task";
    timeoutMs?: number;
  }): Promise<string> {
    const defaultTimeout = Number(process.env.BNK_RUN_TIMEOUT_MS) || 900_000;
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
    if (this.proc) {
      await this.sendCommand({ type: "new_session" }).catch(() => {});
      void this.refreshContextStats();
    } else if (this.contextStats) {
      this.contextStats = {
        ...this.contextStats,
        tokens: 0,
        percent: 0,
        totalInput: 0,
        totalOutput: 0,
        totalMessages: 0,
        compacting: false,
        updatedAt: new Date().toISOString(),
      };
      this.emit({ type: "context_updated", agentId: this.agentId, context: this.contextStats });
    }
    const updated = this.store.getAgent(this.agentId);
    if (updated) this.emit({ type: "agent_updated", agent: updated });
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
        const containerName = ensureContainerRunning(agent.id, paths);
        const args = ["exec", "-i", "-w", "/workspace"];
        for (const [k, v] of Object.entries(envVars)) {
          args.push("-e", `${k}=${v}`);
        }
        args.push(containerName, "bash", "-lc", command);
        child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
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
  private readonly authToken: string;

  constructor(opts: {
    store: Store;
    emit: (event: ServerEvent) => void;
    hasConnectedClients: () => boolean;
    getInternalUrl: (forDocker: boolean) => string;
    authToken: string;
  }) {
    this.store = opts.store;
    this.emit = opts.emit;
    this.hasConnectedClients = opts.hasConnectedClients;
    this.getInternalUrl = opts.getInternalUrl;
    this.authToken = opts.authToken;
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
        authToken: this.authToken,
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
    if (!modelCfg?.contextWindow) return undefined;
    return {
      tokens: null,
      contextWindow: modelCfg.contextWindow,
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

  promptAndWait(agentId: string, opts: { message: string; source: "cron" | "task"; timeoutMs?: number }) {
    return this.getOrCreate(agentId).promptAndWait(opts);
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

  async rebuildContainer(agentId: string): Promise<void> {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    if (agent.runtime !== "docker") {
      throw new Error("Agent is not running in Docker mode");
    }
    await this.stopAgent(agentId, true);
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);
    ensureContainerRunning(agent.id, paths);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.processes.values()].map((p) => p.stop()));
    this.processes.clear();
  }
}
