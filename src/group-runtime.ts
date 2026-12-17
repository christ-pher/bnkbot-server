import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import { recordEpisode } from "./brain.ts";
import { containerNeedsRecreate, ensureContainerRunning } from "./docker.ts";
import { buildPiToolFlags, isSilentCronReply, LfLineSplitter, resolvePiBinary } from "./pi-runtime.ts";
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

export function isGroupPassReply(text: string): boolean {
  const clean = text.trim().replace(/^[`"'*_\s]+|[`"'*_\s]+$/g, "");
  return /^(?:\[?(?:PASS|NO_REPLY|SILENT)\]?|\[SKIP\])$/i.test(clean);
}

/**
 * Finds group members explicitly @mentioned in text, preserving mention order.
 * Recognizes @all / @everyone as selecting all members.
 */
export function parseMentionedAgents(text: string, members: AgentRecord[]): AgentRecord[] {
  if (!text || members.length === 0) return [];
  const before = `(?:^|[\\s(\\[{"'*_\`~>])`;
  const after = `(?=$|[\\s,.:;!?\\])}"'*_\`~’—\\-/])`;
  if (new RegExp(`${before}@(?:all|everyone)${after}`, "i").test(text)) {
    return [...members];
  }
  const hits: Array<{ index: number; agent: AgentRecord }> = [];
  // Sort longest name first so "@Boonk Pro" matches before "@Boonk"
  const sorted = [...members].sort((a, b) => b.name.length - a.name.length);
  const seen = new Set<string>();
  for (const agent of sorted) {
    const clean = agent.name.trim();
    if (!clean) continue;
    const pattern = new RegExp(`${before}@${escapeRegExp(clean)}${after}`, "i");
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
  delegated?: boolean;
  suppressPush?: boolean;
  activeAgentId?: string;
  activeAgentName?: string;
  proc: ChildProcessWithoutNullStreams | null;
}

export class GroupRuntimeManager {
  private readonly runs = new Map<string, ActiveGroupRun>();
  private readonly store: Store;
  private readonly usage?: (thread:string,tokens:number)=>void;
  private readonly emit: (event: ServerEvent) => void;
  private readonly getInternalUrl: (forDocker: boolean, networkIsolated?: boolean) => string;
  private readonly getAgentToken: (agentId: string) => string;
  private readonly waitAgentIdle?: (agentId: string) => Promise<void>;

  constructor(opts: {
    store: Store;
    usage?: (thread:string,tokens:number)=>void;
    emit: (event: ServerEvent) => void;
    getInternalUrl: (forDocker: boolean, networkIsolated?: boolean) => string;
    getAgentToken: (agentId: string) => string;
    waitAgentIdle?: (agentId: string) => Promise<void>;
  }) {
    this.store = opts.store;
    this.emit = opts.emit;
    this.usage = opts.usage;
    this.getInternalUrl = opts.getInternalUrl;
    this.getAgentToken = opts.getAgentToken;
    this.waitAgentIdle = opts.waitAgentIdle;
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

  isAgentInDelegatedRun(agentId: string): boolean {
    for (const run of this.runs.values()) {
      if (run.delegated && run.activeAgentId === agentId) return true;
    }
    return false;
  }

  isGroupPushSuppressed(groupId: string): boolean {
    return Boolean(this.runs.get(groupId)?.suppressPush);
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
    const savedFiles =
      opts.files && opts.files.length > 0
        ? this.store.saveGroupFiles(
            members.map((m) => m.id),
            opts.files
          )
        : [];
    const userMessage: GroupMessage = {
      id: crypto.randomUUID(),
      role: "user",
      text: cleanMessage,
      images: opts.images && opts.images.length > 0 ? opts.images : undefined,
      files: savedFiles.length > 0 ? savedFiles : undefined,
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

  async sendFromAgent(
    groupId: string,
    fromAgent: AgentRecord,
    opts: { message: string; wait?: boolean; timeoutMs?: number }
  ): Promise<{
    postedMessage: GroupMessage;
    queuedAgentIds: string[];
    replies: GroupMessage[];
    timedOut: boolean;
  }> {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error(`Group not found: ${groupId}`);

    const members = group.memberIds
      .map((id) => this.store.getAgent(id))
      .filter((a): a is AgentRecord => Boolean(a));
    const otherMembers = members.filter((m) => m.id !== fromAgent.id);
    if (otherMembers.length === 0) {
      throw new Error("This group has no other active agents to message.");
    }

    if (this.runs.has(groupId)) {
      throw new Error("This group already has an active turn in progress. Try again shortly.");
    }

    const cleanMessage = opts.message.trim();
    const postedMessage: GroupMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      text: cleanMessage,
      timestamp: Date.now(),
      source: "delegate",
      agentId: fromAgent.id,
      agentName: fromAgent.name,
      agentColor: fromAgent.color,
    };
    this.store.appendGroupMessage(groupId, postedMessage);
    const whiteboard = this.store.getGroupWhiteboard(groupId);
    const whiteboardHash = crypto.createHash("sha1").update(whiteboard).digest("hex").slice(0, 12);
    this.store.setGroupAgentCursor(groupId, fromAgent.id, {
      lastTimestamp: postedMessage.timestamp,
      whiteboardHash,
    });
    this.emit({ type: "group_message_created", groupId, message: postedMessage });
    const updatedGroup = this.store.getGroup(groupId);
    if (updatedGroup) this.emit({ type: "group_updated", group: updatedGroup });

    const mentioned = parseMentionedAgents(cleanMessage, otherMembers);
    const initialQueue = mentioned.length > 0 ? mentioned : otherMembers;
    const queuedAgentIds = initialQueue.map((a) => a.id);

    const wait = opts.wait !== false;
    const roundPromise = this.runOrchestration(group, members, initialQueue, undefined, {
      delegated: true,
      suppressPush: wait,
    });

    if (!wait) {
      void roundPromise;
      return { postedMessage, queuedAgentIds, replies: [], timedOut: false };
    }

    const timeoutMs = Math.max(15_000, Math.min(600_000, opts.timeoutMs ?? 240_000));
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        roundPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }

    const replies = this.store
      .getGroupMessages(groupId)
      .filter((m) => m.timestamp > postedMessage.timestamp && m.id !== postedMessage.id);
    return { postedMessage, queuedAgentIds, replies, timedOut };
  }

  private formatMessageLine(m: GroupMessage, userName: string): string {
    if (m.role === "system") return "";
    const who = m.role === "user" ? userName : m.agentName || "Assistant";
    const body = (m.text || "").trim();
    const fileNote =
      m.files && m.files.length > 0
        ? `[Attached files saved in your workspace — inspect with read/bash: ${m.files
            .map((f) => {
              const kb = f.size ? `, ${Math.max(1, Math.round(f.size / 1024))} KB` : "";
              return `${f.path || f.name} (${f.name}${f.mimeType ? `, ${f.mimeType}` : ""}${kb})`;
            })
            .join("; ")}]`
        : "";
    const imageNote =
      !body && !fileNote && m.images && m.images.length > 0
        ? `[Attached ${m.images.length} image${m.images.length === 1 ? "" : "s"}]`
        : "";
    const content = [body, fileNote, imageNote].filter(Boolean).join("\n");
    if (m.toolCalls && m.toolCalls.length > 0) {
      const toolSummary = `[Used tools: ${m.toolCalls.map((t) => t.name).join(", ")}]`;
      if (content) return `${who}: ${toolSummary} ${content}`;
      // Include a compact snippet of tool output when a bot ran a tool without writing text
      const snippet = m.toolCalls
        .map((t) => (t.output || "").trim())
        .filter(Boolean)
        .join(" | ")
        .replace(/\s+/g, " ")
        .slice(0, 360);
      return snippet ? `${who}: ${toolSummary} -> ${snippet}` : `${who}: ${toolSummary}`;
    }
    return content ? `${who}: ${content}` : "";
  }

  private buildAgentPrompt(
    group: GroupRecord,
    agent: AgentRecord,
    members: AgentRecord[]
  ): { promptText: string; latestTimestamp: number; whiteboardHash: string } {
    const profile = this.store.getUserProfile();
    const userName = profile.name?.trim() || "User";
    const allMessages = this.store.getGroupMessages(group.id);
    const latestTimestamp = allMessages.length > 0 ? allMessages[allMessages.length - 1].timestamp : Date.now();
    const whiteboard = this.store.getGroupWhiteboard(group.id);
    const whiteboardHash = crypto.createHash("sha1").update(whiteboard).digest("hex").slice(0, 12);
    const cursors = this.store.getGroupCursors(group.id);
    const prevCursor = cursors[agent.id];

    // Subsequent turns in this bot's persistent group session receive ONLY the delta
    // of new messages since its last turn so BNK's KV prefix cache stays hot.
    if (prevCursor) {
      const deltaMessages = allMessages.filter(
        (m) => m.timestamp > prevCursor.lastTimestamp && !(m.role === "assistant" && m.agentId === agent.id)
      );
      const deltaLines = deltaMessages
        .map((m) => this.formatMessageLine(m, userName))
        .filter(Boolean)
        .join("\n\n");

      const parts: string[] = [];
      if (whiteboard && prevCursor.whiteboardHash !== whiteboardHash) {
        parts.push("Updated shared group whiteboard (GROUP.md):", whiteboard, "");
      }
      parts.push(
        deltaLines
          ? `New messages in "${group.name}" since your last turn:\n${deltaLines}`
          : `It is your turn in "${group.name}".`,
        "",
        `Reply concisely as ${agent.name} (no "${agent.name}:" prefix). Mention @Name to hand off, or reply exactly [PASS] if you have nothing new to add.`
      );
      return { promptText: parts.join("\n"), latestTimestamp, whiteboardHash };
    }

    // First turn for this bot in this group: full onboarding + recent context.
    const history = allMessages.slice(-24);
    const rosterLines = members
      .map((m) => {
        const tag = m.id === agent.id ? " (YOU)" : "";
        return `- ${m.name}${tag}: ${m.description || "Assistant"}`;
      })
      .join("\n");

    const transcriptLines = history
      .map((m) => this.formatMessageLine(m, userName))
      .filter(Boolean)
      .join("\n\n");

    const sharedDirNote =
      agent.runtime === "docker"
        ? `- Shared group workspace: /groups/${group.id} (isolated Docker volume shared only with members of this group; your current working directory). Your private files remain at /workspace.`
        : "- Your private workspace is available for tools.";

    const promptText = [
      `You are participating in a long-running multi-agent group chat named "${group.name}".`,
      group.description ? `Group topic: ${group.description}` : "",
      "",
      `Participants (besides ${userName}):`,
      rosterLines,
      "",
      ...(whiteboard ? ["Shared group whiteboard (GROUP.md):", whiteboard, ""] : []),
      "Group chat rules:",
      `- Speak strictly as ${agent.name} — never prefix your message with "${agent.name}:" or speak on behalf of another agent.`,
      "- Be concise, collaborative, and avoid repeating points another participant already covered.",
      sharedDirNote,
      "- Shared long-term memory: use the `bnk_group_brain` tool to search past group decisions/episodes, save durable group facts, or update the shared GROUP.md whiteboard.",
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

    return { promptText, latestTimestamp, whiteboardHash };
  }

  private async runOrchestration(
    group: GroupRecord,
    members: AgentRecord[],
    initialQueue: AgentRecord[],
    userImages?: ImageAttachment[],
    runOpts?: { delegated?: boolean; suppressPush?: boolean }
  ): Promise<void> {
    const run: ActiveGroupRun = {
      groupId: group.id,
      aborted: false,
      delegated: runOpts?.delegated,
      suppressPush: runOpts?.suppressPush,
      proc: null,
    };
    this.runs.set(group.id, run);

    const queue: AgentRecord[] = [...initialQueue];
    const droppedHandoffs: AgentRecord[] = [];
    const seenImages = new Set<string>();
    const maxTurns = Math.min(12, Math.max(6, members.length * 3));
    let turnsExecuted = 0;
    const roundReplies: string[] = [];
    const roundTools = new Set<string>();
    const allBefore = this.store.getGroupMessages(group.id);
    const triggerUserMsg = [...allBefore].reverse().find((m) => m.role === "user");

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

        const { promptText, whiteboardHash } = this.buildAgentPrompt(group, agent, members);
        const turnImages =
          userImages && userImages.length > 0 && !seenImages.has(agent.id) ? userImages : undefined;
        if (turnImages) seenImages.add(agent.id);
        const turnResult = await this.executeSingleAgentTurn(
          run,
          group.id,
          agent,
          promptText,
          turnImages
        );

        if (run.aborted) break;

        // Advance this bot's cursor past its own turn so next time it only gets new deltas.
        const latestMsgs = this.store.getGroupMessages(group.id);
        const newLastTs = latestMsgs.length > 0 ? latestMsgs[latestMsgs.length - 1].timestamp : Date.now();
        this.store.setGroupAgentCursor(group.id, agent.id, {
          lastTimestamp: newLastTs,
          whiteboardHash,
        });

        for (const tn of turnResult.toolsUsed) roundTools.add(tn);

        if (turnResult.replyText) {
          roundReplies.push(`${agent.name}: ${turnResult.replyText}`);
          const handoffs = parseMentionedAgents(turnResult.replyText, members).filter(
            (target) => target.id !== agent.id && !queue.some((q) => q.id === target.id)
          );
          for (const target of handoffs) {
            if (turnsExecuted + queue.length < maxTurns) {
              queue.push(target);
            } else if (!droppedHandoffs.some((d) => d.id === target.id)) {
              droppedHandoffs.push(target);
            }
          }
        }
      }

      if (!run.aborted && turnsExecuted >= maxTurns) {
        const pending = [
          ...queue,
          ...droppedHandoffs.filter((d) => !queue.some((q) => q.id === d.id)),
        ];
        if (pending.length > 0) {
          const names = pending.map((a) => `@${a.name}`).join(", ");
          const pauseMsg: GroupMessage = {
            id: crypto.randomUUID(),
            role: "system",
            text: `Paused after ${maxTurns} turns (${names} up next). Reply (e.g. "continue" or "@${pending[0].name}") to keep going.`,
            timestamp: Date.now(),
            source: "chat",
          };
          this.store.appendGroupMessage(group.id, pauseMsg);
          this.emit({ type: "group_message_created", groupId: group.id, message: pauseMsg });
          const updatedGroup = this.store.getGroup(group.id);
          if (updatedGroup) this.emit({ type: "group_updated", group: updatedGroup });
        }
      }

      // Auto-index settled group rounds into the shared SQLite FTS5 group brain.
      if (!run.aborted && roundReplies.length > 0 && triggerUserMsg?.text) {
        try {
          recordEpisode(this.store.getGroupBrainPath(group.id), {
            title: triggerUserMsg.text.replace(/\s+/g, " ").slice(0, 90),
            userPrompt: triggerUserMsg.text,
            summary: roundReplies.join("\n").slice(0, 1400),
            outcome: "done",
            tags: "group",
            toolsUsed: [...roundTools],
          });
        } catch {
          // non-fatal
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

  private spawnGroupPi(
    groupId: string,
    agent: AgentRecord,
    browserSession?: string
  ): ChildProcessWithoutNullStreams {
    const paths = this.store.ensureAgentFilesystem(agent);
    this.store.syncAgentPiConfig(agent);
    const sessionId = `group-${groupId}-${agent.id}`;
    const browseSession = browserSession || "group-" + groupId.slice(0, 40);

    if (agent.runtime === "docker") {
      const isolated = Boolean(agent.networkIsolated);
      const containerName = ensureContainerRunning(
        agent.id,
        paths,
        undefined,
        this.store.getAgentGroupIds(agent.id),
        this.store.getUserProfile().timezone,
        {
          networkIsolated: isolated,
        }
      );
      const dockerArgs = [
        "exec",
        "-i",
        "-w",
        `/groups/${groupId}`,
        "-e",
        `BNK_INTERNAL_URL=${this.getInternalUrl(true, isolated)}`,
        "-e",
        `BNK_AGENT_ID=${agent.id}`,
        "-e",
        `BNK_GROUP_ID=${groupId}`,
        "-e",
        `BNK_GROUP_DIR=/groups/${groupId}`,
        "-e",
        "BNK_WORKSPACE_DIR=/workspace",
        ...(isolated ? ["-e", "BNK_NETWORK_ISOLATED=1"] : []),
        "-e",
        "BNK_SERVER_TOKEN",
        "-e", `BNK_BROWSE_SESSION=${browseSession}`,
        containerName,
        "pi",
        "--mode",
        "rpc",
        "--agent-dir",
        "/pi-agent",
        "--session-dir",
        "/pi-sessions",
        "--session-id",
        sessionId,
        "--model",
        agent.model,
        "--thinking",
        agent.thinkingLevel || "off",
        ...buildPiToolFlags(agent.tools),
        "--approve",
        "--offline",
      ];
      return spawn("docker", dockerArgs, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, BNK_SERVER_TOKEN: this.getAgentToken(agent.id) },
      });
    }

    const piBin = resolvePiBinary();
    const args = [
      "--mode",
      "rpc",
      "--agent-dir",
      paths.agentDir,
      "--session-dir",
      paths.sessionsDir,
      "--session-id",
      sessionId,
      "--model",
      agent.model,
      "--thinking",
      agent.thinkingLevel || "off",
      ...buildPiToolFlags(agent.tools),
      "--approve",
      "--offline",
    ];
    return spawn(piBin, args, {
      cwd: paths.workspace,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        BNK_INTERNAL_URL: this.getInternalUrl(false),
        BNK_AGENT_ID: agent.id,
        BNK_GROUP_ID: groupId,
        BNK_WORKSPACE_DIR: paths.workspace,
        BNK_SERVER_TOKEN: this.getAgentToken(agent.id),
        BNK_BROWSE_SESSION: browseSession,
      },
    });
  }

  async runScheduledTurn(
    groupId: string,
    agent: AgentRecord,
    opts: { name: string; prompt: string; browserSession: string }
  ): Promise<string> {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error(`Group not found: ${groupId}`);
    if (!group.memberIds.includes(agent.id)) {
      throw new Error(`${agent.name} is no longer a member of group ${group.name}`);
    }
    const members = group.memberIds
      .map((id) => this.store.getAgent(id))
      .filter((a): a is AgentRecord => Boolean(a));
    const { promptText: basePrompt, whiteboardHash } = this.buildAgentPrompt(group, agent, members);
    const promptText = `${basePrompt}\n\n[Scheduled Cron: ${opts.name}]\n${opts.prompt}`;

    const finalText = await new Promise<string>((resolve, reject) => {
      const child = this.spawnGroupPi(groupId, agent, opts.browserSession);
      const splitter = new LfLineSplitter();
      let settled = false;
      let stderrBuf = "";
      let lastText = "";
      let errorMsg: string | undefined;

      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        try {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
        } catch {}
        if (err) reject(err);
        else resolve(lastText.trim());
      };

      const timeout = setTimeout(() => {
        done(new Error(`${agent.name} scheduled group cron timed out after 5 minutes.`));
      }, 5 * 60_000);

      const handleLine = (line: string) => {
        let rec: Record<string, unknown>;
        try {
          rec = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = String(rec.type ?? "");
        if (type === "message_end" || type === "turn_end") {
          const msg = rec.message as Record<string, unknown> | undefined;
          if (msg?.role === "assistant") {
            const usage = msg.usage as Record<string, number> | undefined;
            if (type === "message_end" && usage) {
              this.usage?.("group:" + groupId, usage.totalTokens ?? ((usage.input || 0) + (usage.output || 0)));
            }
            const extracted = extractTextBlocks(msg.content);
            if (extracted.text.trim()) lastText = extracted.text.trim();
            if (msg.stopReason === "error" || msg.errorMessage) {
              errorMsg = String(msg.errorMessage || "Model returned an error");
            }
          }
          return;
        }
        if (type === "agent_settled") {
          done(errorMsg && !lastText ? new Error(errorMsg) : undefined);
          return;
        }
        if (type === "extension_ui_request" && rec.id) {
          try {
            child.stdin.write(
              JSON.stringify({ type: "extension_ui_response", id: String(rec.id), cancelled: true }) + "\n"
            );
          } catch {}
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        for (const line of splitter.push(chunk)) handleLine(line);
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderrBuf += chunk;
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
      });
      child.on("error", (err) => done(err));
      child.on("exit", (code) => {
        for (const line of splitter.flush()) handleLine(line);
        if (!settled) {
          if (code && code !== 0 && !lastText) {
            done(new Error(`${agent.name} exited (${code}): ${stderrBuf.trim().slice(0, 240) || "process stopped"}`));
          } else {
            done();
          }
        }
      });

      child.stdin.write(
        JSON.stringify({ id: crypto.randomUUID(), type: "prompt", message: promptText }) + "\n"
      );
    });

    if (!finalText || isGroupPassReply(finalText) || isSilentCronReply(finalText)) {
      return "";
    }

    const cronMsg: GroupMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      text: finalText,
      timestamp: Date.now(),
      source: "cron",
      agentId: agent.id,
      agentName: agent.name,
      agentColor: agent.color,
    };
    this.store.appendGroupMessage(groupId, cronMsg);
    this.store.setGroupAgentCursor(groupId, agent.id, {
      lastTimestamp: cronMsg.timestamp,
      whiteboardHash,
    });
    this.emit({ type: "group_message_created", groupId, message: cronMsg });
    const updatedGroup = this.store.getGroup(groupId);
    if (updatedGroup) this.emit({ type: "group_updated", group: updatedGroup });
    return finalText;
  }

  async compactGroup(groupId: string): Promise<{ compacted: number; errors: string[] }> {
    const group = this.store.getGroup(groupId);
    if (!group) throw new Error(`Group not found: ${groupId}`);
    if (this.runs.has(groupId)) this.abort(groupId);

    const members = group.memberIds
      .map((id) => this.store.getAgent(id))
      .filter((a): a is AgentRecord => Boolean(a));
    let compacted = 0;
    const errors: string[] = [];

    for (const agent of members) {
      const ok = await new Promise<boolean>((resolve) => {
        const child = this.spawnGroupPi(groupId, agent);
        const splitter = new LfLineSplitter();
        const cmdId = crypto.randomUUID();
        let done = false;
        const finish = (success: boolean) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try {
            if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
          } catch {
            // ignore
          }
          resolve(success);
        };
        const timer = setTimeout(() => {
          errors.push(`${agent.name}: compact timed out`);
          finish(false);
        }, 90_000);

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          for (const line of splitter.push(chunk)) {
            try {
              const rec = JSON.parse(line) as Record<string, unknown>;
              if (rec.type === "response" && rec.id === cmdId) {
                if (rec.success === false) {
                  errors.push(`${agent.name}: ${String(rec.error || "compact failed")}`);
                  finish(false);
                } else {
                  finish(true);
                }
              }
            } catch {
              // ignore
            }
          }
        });
        child.on("error", (err) => {
          errors.push(`${agent.name}: ${err.message}`);
          finish(false);
        });
        child.on("exit", () => finish(false));
        try {
          child.stdin.write(JSON.stringify({ id: cmdId, type: "compact" }) + "\n");
        } catch {
          finish(false);
        }
      });
      if (ok) compacted += 1;
    }

    return { compacted, errors };
  }

  private async executeSingleAgentTurn(
    run: ActiveGroupRun,
    groupId: string,
    agent: AgentRecord,
    promptText: string,
    images?: ImageAttachment[]
  ): Promise<{ replyText: string; toolsUsed: string[] }> {
    // If joining this group requires recreating the agent's Docker container for new volume mounts,
    // wait for any active 1-on-1/cron turn to settle instead of killing it mid-flight.
    if (
      agent.runtime === "docker" &&
      this.waitAgentIdle &&
      containerNeedsRecreate(
        agent.id,
        this.store.getAgentGroupIds(agent.id),
        this.store.getUserProfile().timezone,
        { networkIsolated: Boolean(agent.networkIsolated) }
      )
    ) {
      await this.waitAgentIdle(agent.id).catch(() => {});
      if (run.aborted) return { replyText: "", toolsUsed: [] };
    }
    const child = this.spawnGroupPi(groupId, agent);
    run.proc = child;
    const splitter = new LfLineSplitter();

    return new Promise<{ replyText: string; toolsUsed: string[] }>((resolve) => {
      let settled = false;
      let draft: { text: string; thinking: string; tools: Map<string, ToolCallItem>; error?: string } | null =
        null;
      const runOutputs: string[] = [];
      const toolsUsed = new Set<string>();
      let stderrBuf = "";

      let failed = false;
      const finish = (finalText: string, failure = false) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (run.proc === child) run.proc = null;
        try {
          if (!child.killed && child.exitCode === null) child.kill("SIGTERM");
        } catch {
          // ignore
        }
        this.emit({ type: "group_turn_done", groupId, agentId: agent.id, settled:true, failed: failed || failure || run.aborted });
        resolve({ replyText: finalText, toolsUsed: [...toolsUsed] });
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
        finish("", true);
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
          toolsUsed.add(toolCall.name);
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
            const usage = msg.usage as Record<string,number> | undefined;
            if (usage) this.usage?.("group:"+groupId,usage.totalTokens ?? ((usage.input || 0)+(usage.output || 0)));
            if(msg.errorMessage || msg.stopReason === "error") failed=true;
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

          // Respect [PASS]/[SKIP] opt-out so unaddressed bots don't spam noise.
          if (isGroupPassReply(text) && toolCalls.length === 0 && !error) {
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
        finish("", true);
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
        finish("", true);
      }
    });
  }
}
