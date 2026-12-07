import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { ensureContainerRunning } from "./docker.ts";
import { buildPiToolFlags, LfLineSplitter, resolvePiBinary } from "./pi-runtime.ts";
import type { Store } from "./store.ts";
import type {
  AgentRecord,
  FileAttachment,
  GroupMessage,
  GroupRecord,
  ImageAttachment,
  ServerEvent,
  ToolCallItem,
} from "./types.ts";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds group members explicitly @mentioned in text, preserving mention order.
 * Recognizes @all / @everyone as selecting all members.
 */
export function parseMentionedAgents(text: string, members: AgentRecord[]): AgentRecord[] {
  if (!text || members.length === 0) return [];
  if (/(?:^|\s)@(?:all|everyone)(?=$|[\s,.:;!?])/i.test(text)) {
    return [...members];
  }
  const hits: Array<{ index: number; agent: AgentRecord }> = [];
  // Sort longest name first so "@Boonk Pro" matches before "@Boonk"
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const seen = new Set<string>();
  for (const agent of sorted) {
    const clean = agent.name.trim();
    if (!clean) continue;
    const pattern = new RegExp(`(?:^|[\\s(\\[{"'])@${escapeRegExp(clean)}(?=$|[\\s,.:;!?\\])}"'])`, "i");
    const m = pattern.exec(text);
    if (m && !seen.has(agent.id)) {
      seen.add(agent.id);
      hits.push({ index: m.index, agent });
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits.map((h) => h.agent);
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
  if (typeof r.text === "string") return r.text;
  if (Array.isArray(r.content)) {
    return r.content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as Record<string, unknown>).text === "string") {
          return String((item as Record<string, unknown>).text);
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

interface ActiveGroupRun {
  groupId: string;
  aborted: boolean;
  activeAgentId?: string;
  activeAgentName?: string;
  proc: ChildProcessWithoutNullStreams | null;
}

export class GroupRuntimeManager {
  private readonly runs = new Map<string, ActiveGroupRun>();
  private readonly store: Store;
  private readonly emit: (event: ServerEvent) => void;
  private readonly getInternalUrl: (forDocker: boolean) => string;
  private readonly authToken: string;

  constructor(opts: {
    store: Store;
    emit: (event: ServerEvent) => void;
    getInternalUrl: (forDocker: boolean) => string;
    authToken: string;
  }) {
    this.store = opts.store;
    this.emit = opts.emit;
    this.getInternalUrl = opts.getInternalUrl;
    this.authToken = opts.authToken;
  }

  getStatus(groupId: string): { isRunning: boolean; activeAgentId?: string; activeAgentName?: string } {
    const run = this.runs.get(groupId);
    if (!run) return { isRunning: false };
    return {
      isRunning: true,
      activeAgentId: run.activeAgentId,
      activeAgentName: run.activeAgentName,
    };
  }

  abort(groupId: string): void {
    const run = this.runs.get(groupId);
    if (!run) return;
    run.aborted = true;
    if (run.proc && !run.proc.killed) {
      try {
        run.proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    this.runs.delete(groupId);
    this.emit({ type: "group_status", groupId, isRunning: false });
  }

  shutdownAll(): void {
    for (const id of [...this.runs.keys()]) {
      this.abort(id);
    }
  }

  sendPrompt(
    groupId: string,
    opts: { message: string; images?: ImageAttachment[]; files?: FileAttachment[] }
  ): { userMessage: GroupMessage; queuedAgentIds: string[] } {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error(`Group not found: ${groupId}`);

    const members = group.memberIds
      .map((id) => this.store.getAgent(id))
      .filter((a): a is AgentRecord => Boolean(a));
    if (members.length === 0) {
      throw new Error("This group has no active agents.");
    }

    // Cancel any in-flight run on this group before starting the new user turn.
    if (this.runs.has(groupId)) {
      this.abort(groupId);
    }

    const cleanMessage = opts.message.trim();
    const userMessage: GroupMessage = {
      id: crypto.randomUUID(),
      role: "user",
      text: cleanMessage,
      images: opts.images && opts.images.length > 0 ? opts.images : undefined,
      files: opts.files && opts.files.length > 0 ? opts.files : undefined,
      timestamp: Date.now(),
      source: "chat",
    };

    this.store.appendGroupMessage(groupId, userMessage);
    this.emit({ type: "group_message_created", groupId, message: userMessage });
    const updatedGroup = this.store.getGroup(groupId);
    if (updatedGroup) this.emit({ type: "group_updated", group: updatedGroup });

    const mentioned = parseMentionedAgents(cleanMessage, members);
    const initialQueue = mentioned.length > 0 ? mentioned : members;
    const queuedAgentIds = initialQueue.map((a) => a.id);

    void this.runOrchestration(group, members, initialQueue, opts.images);
    return { userMessage, queuedAgentIds };
  }

  private buildAgentPrompt(group: GroupRecord, agent: AgentRecord, members: AgentRecord[]): string {
    const profile = this.store.getUserProfile();
    const userName = profile.name?.trim() || "User";
    const history = this.store.getGroupMessages(group.id).slice(-24);

    const rosterLines = members
      .map((m) => {
        const tag = m.id === agent.id ? " (YOU)" : "";
        return `- ${m.name}${tag}: ${m.description || "Assistant"}`;
      })
      .join("\n");

    const transcriptLines = history
      .map((m) => {
        const who = m.role === "user" ? userName : m.agentName || "Assistant";
        const toolSummary =
          m.toolCalls && m.toolCalls.length > 0
            ? `[Used tools: ${m.toolCalls.map((t) => t.name).join(", ")}] `
            : "";
        const body = (m.text || "").trim();
        return `${who}: ${toolSummary}${body}`.trim();
      })
      .filter(Boolean)
      .join("\n\n");

    return [
      `You are participating in a multi-agent group chat named "${group.name}".`,
      group.description ? `Group topic: ${group.description}` : "",
      "",
      `Participants (besides ${userName}):`,
      rosterLines,
      "",
      "Group chat rules:",
      `- Speak strictly as ${agent.name} — never prefix your message with "${agent.name}:" or speak on behalf of another agent.`,
      "- Be concise, collaborative, and avoid repeating points another participant already covered.",
      "- You have full access to your own tools, workspace, skills, and brain if needed to verify facts or take action.",
      "- If you want another participant to follow up next, explicitly @mention them by name (e.g., @Name).",
      "- If you were not directly addressed and have nothing meaningful to add beyond what's already been said, reply with exactly: [PASS]",
      "",
      "Recent conversation:",
      transcriptLines,
      "",
      `Now reply as ${agent.name}.`,
    ]
      .filter((line) => line !== "")
      .join("\n");
  }

  private async runOrchestration(
    group: GroupRecord,
    members: AgentRecord[],
    initialQueue: AgentRecord[],
    userImages?: ImageAttachment[]
  ): Promise<void> {
    const run: ActiveGroupRun = {
      groupId: group.id,
      aborted: false,
      proc: null,
    };
    this.runs.set(group.id, run);

    const queue: AgentRecord[] = [...initialQueue];
    const maxTurns = Math.min(8, Math.max(4, members.length * 2));
    let turnsExecuted = 0;

    try {
      while (queue.length > 0 && turnsExecuted < maxTurns && !run.aborted) {
        const agent = queue.shift()!;
        turnsExecuted += 1;
        run.activeAgentId = agent.id;
        run.activeAgentName = agent.name;
        this.emit({
          type: "group_status",
          groupId: group.id,
          isRunning: true,
          activeAgentId: agent.id,
          activeAgentName: agent.name,
        });

        const promptText = this.buildAgentPrompt(group, agent, members);
        const replyText = await this.executeSingleAgentTurn(
          run,
          group.id,
          agent,
          promptText,
          turnsExecuted === 1 ? userImages : undefined
        );

        if (run.aborted) break;

        // If this bot explicitly @mentioned another member in the group, enqueue them to collaborate.
        if (replyText) {
          const handoffs = parseMentionedAgents(replyText, members).filter(
            (target) => target.id !== agent.id && !queue.some((q) => q.id === target.id)
          );
          for (const target of handoffs) {
            if (turnsExecuted + queue.length < maxTurns) {
              queue.push(target);
            }
          }
        }
      }
    } catch (err) {
      if (!run.aborted) {
        const msg: GroupMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: "",
          error: err instanceof Error ? err.message : String(err),
          agentId: run.activeAgentId,
          agentName: run.activeAgentName,
          timestamp: Date.now(),
          source: "chat",
        };
        this.store.appendGroupMessage(group.id, msg);
        this.emit({ type: "group_message_created", groupId: group.id, message: msg });
      }
    } finally {
      if (this.runs.get(group.id) === run) {
        this.runs.delete(group.id);
        this.emit({ type: "group_status", groupId: group.id, isRunning: false });
      }
    }
  }

  private executeSingleAgentTurn(
    run: ActiveGroupRun,
    groupId: string,
    agent: AgentRecord,
    promptText: string,
    images?: ImageAttachment[]
  ): Promise<string> {
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);

    let child: ChildProcessWithoutNullStreams;
    if (agent.runtime === "docker") {
      const containerName = ensureContainerRunning(agent.id, paths);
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
        "--no-session",
        "--agent-dir",
        "/pi-agent",
        "--model",
        agent.model,
        "--thinking",
        agent.thinkingLevel || "off",
        ...buildPiToolFlags(agent.tools),
        "--approve",
        "--offline",
      ];
      child = spawn("docker", dockerArgs, { stdio: ["pipe", "pipe", "pipe"] });
    } else {
      const piBin = resolvePiBinary();
      const args = [
        "--mode",
        "rpc",
        "--no-session",
        "--agent-dir",
        paths.agentDir,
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

    run.proc = child;
    const splitter = new LfLineSplitter();

    return new Promise<string>((resolve) => {
      let settled = false;
      let draft: { text: string; thinking: string; tools: Map<string, ToolCallItem>; error?: string } | null =
        null;
      const runOutputs: string[] = [];
      let stderrBuf = "";

      const finish = (finalText: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (run.proc === child) run.proc = null;
        try {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
        } catch {
          // ignore
        }
        this.emit({ type: "group_turn_done", groupId, agentId: agent.id });
        resolve(finalText);
      };

      const timeout = setTimeout(() => {
        if (!run.aborted) {
          const errMsg: GroupMessage = {
            id: crypto.randomUUID(),
            role: "assistant",
            text: "",
            error: `${agent.name} timed out after 5 minutes.`,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color,
            timestamp: Date.now(),
            source: "chat",
          };
          this.store.appendGroupMessage(groupId, errMsg);
          this.emit({ type: "group_message_created", groupId, message: errMsg });
        }
        finish("");
      }, 5 * 60_000);

      const handleLine = (line: string) => {
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(rec.type ?? "");

        if (type === "turn_start") {
          draft = { text: "", thinking: "", tools: new Map() };
          return;
        }

        if (type === "message_update") {
          const ev = rec.assistantMessageEvent as Record<string, unknown> | undefined;
          if (!ev) return;
          if (!draft) draft = { text: "", thinking: "", tools: new Map() };
          if (ev.type === "text_delta" && typeof ev.delta === "string") {
            draft.text += ev.delta;
            this.emit({
              type: "group_text_delta",
              groupId,
              agentId: agent.id,
              agentName: agent.name,
              agentColor: agent.color,
              delta: ev.delta,
            });
          } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
            draft.thinking += ev.delta;
            this.emit({
              type: "group_thinking_delta",
              groupId,
              agentId: agent.id,
              agentName: agent.name,
              agentColor: agent.color,
              delta: ev.delta,
            });
          }
          return;
        }

        if (type === "tool_execution_start") {
          if (!draft) draft = { text: "", thinking: "", tools: new Map() };
          const toolCall: ToolCallItem = {
            id: String(rec.toolCallId ?? crypto.randomUUID()),
            name: String(rec.toolName ?? "tool"),
            args: (rec.args && typeof rec.args === "object" ? rec.args : {}) as Record<string, unknown>,
            status: "running",
          };
          draft.tools.set(toolCall.id, toolCall);
          this.emit({
            type: "group_tool_start",
            groupId,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color,
            toolCall,
          });
          return;
        }

        if (type === "tool_execution_update") {
          const id = String(rec.toolCallId ?? "");
          const output = extractToolText(rec.partialResult);
          const existing = draft?.tools.get(id);
          if (existing) existing.output = output;
          this.emit({ type: "group_tool_update", groupId, agentId: agent.id, toolCallId: id, output });
          return;
        }

        if (type === "tool_execution_end") {
          const id = String(rec.toolCallId ?? "");
          const output = extractToolText(rec.result);
          const isError = Boolean(rec.isError);
          const durationMs = typeof rec.durationMs === "number" ? rec.durationMs : undefined;
          const existing = draft?.tools.get(id);
          if (existing) {
            existing.status = isError ? "error" : "done";
            existing.output = output;
            existing.durationMs = durationMs;
          }
          this.emit({
            type: "group_tool_end",
            groupId,
            agentId: agent.id,
            toolCallId: id,
            output,
            isError,
            durationMs,
          });
          return;
        }

        if (type === "message_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (msg?.role === "assistant") {
            if (!draft) draft = { text: "", thinking: "", tools: new Map() };
            const extracted = extractTextBlocks(msg.content);
            if (extracted.text) draft.text = extracted.text;
            if (extracted.thinking) draft.thinking = extracted.thinking;
            if (msg.stopReason === "error" || msg.errorMessage) {
              draft.error = String(msg.errorMessage || "Model returned an error");
            }
          }
          return;
        }

        if (type === "turn_end") {
          const current = draft;
          draft = null;
          const msg = rec.message as Record<string, unknown> | undefined;
          const extracted = extractTextBlocks(msg?.content);
          const text = (extracted.text || current?.text || "").trim();
          const thinking = (extracted.thinking || current?.thinking || "").trim();
          const toolCalls = current ? [...current.tools.values()] : [];
          const error = current?.error || (typeof msg?.errorMessage === "string" ? msg.errorMessage : undefined);

          // Respect [PASS] opt-out so unaddressed bots don't spam noise.
          if (/^\[?PASS\]?$/i.test(text) && toolCalls.length === 0 && !error) {
            this.emit({ type: "group_turn_done", groupId, agentId: agent.id });
            return;
          }

          if (text || toolCalls.length > 0 || error) {
            if (text) runOutputs.push(text);
            const finalMessage: GroupMessage = {
              id: crypto.randomUUID(),
              role: "assistant",
              text,
              thinking: thinking || undefined,
              toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
              timestamp: Date.now(),
              source: "chat",
              error,
              agentId: agent.id,
              agentName: agent.name,
              agentColor: agent.color,
            };
            this.store.appendGroupMessage(groupId, finalMessage);
            this.emit({ type: "group_message_created", groupId, message: finalMessage });
            const updatedGroup = this.store.getGroup(groupId);
            if (updatedGroup) this.emit({ type: "group_updated", group: updatedGroup });
          }
          // Reset live stream bubble between tool turns inside the same agent's run.
          this.emit({ type: "group_turn_done", groupId, agentId: agent.id });
          return;
        }

        if (type === "agent_settled") {
          finish(runOutputs.join("\n\n").trim());
          return;
        }

        // Auto-dismiss interactive UI requests in group mode so a bot can't hang the group queue.
        if (type === "extension_ui_request" && rec.id) {
          try {
            child.stdin.write(
              JSON.stringify({ type: "extension_ui_response", id: String(rec.id), cancelled: true }) + "\n"
            );
          } catch {
            // ignore
          }
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        for (const line of splitter.push(chunk)) {
          handleLine(line);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderrBuf.length < 4000) stderrBuf += chunk;
      });

      child.on("error", (err) => {
        if (!run.aborted && !settled) {
          const errMsg: GroupMessage = {
            id: crypto.randomUUID(),
            role: "assistant",
            text: "",
            error: `Failed to start ${agent.name}: ${err.message}`,
            agentId: agent.id,
            agentName: agent.name,
            agentColor: agent.color,
            timestamp: Date.now(),
            source: "chat",
          };
          this.store.appendGroupMessage(groupId, errMsg);
          this.emit({ type: "group_message_created", groupId, message: errMsg });
        }
        finish("");
      });

      child.on("exit", (code) => {
        for (const line of splitter.flush()) handleLine(line);
        if (!settled) {
          if (!run.aborted && code && code !== 0 && runOutputs.length === 0) {
            const errMsg: GroupMessage = {
              id: crypto.randomUUID(),
              role: "assistant",
              text: "",
              error: `${agent.name} exited (${code}): ${stderrBuf.trim().slice(0, 240) || "process stopped"}`,
              agentId: agent.id,
              agentName: agent.name,
              agentColor: agent.color,
              timestamp: Date.now(),
              source: "chat",
            };
            this.store.appendGroupMessage(groupId, errMsg);
            this.emit({ type: "group_message_created", groupId, message: errMsg });
          }
          finish(runOutputs.join("\n\n").trim());
        }
      });

      // Kick off the ephemeral Pi RPC prompt immediately.
      const rpcPrompt: Record<string, unknown> = {
        id: crypto.randomUUID(),
        type: "prompt",
        message: promptText,
      };
      if (images && images.length > 0) {
        rpcPrompt.images = images
          .filter((img) => Boolean(img.data))
          .map((img) => ({ type: "image", data: img.data, mimeType: img.mimeType }));
      }
      try {
        child.stdin.write(JSON.stringify(rpcPrompt) + "\n");
      } catch (err) {
        finish("");
      }
    });
  }
}
