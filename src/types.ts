export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type AgentRuntimeMode = "docker" | "host";

export interface ModelConfig {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<"text" | "image">;
}

export interface InferenceConfig {
  provider: string;
  baseUrl: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages";
  apiKey: string;
  defaultModel: string;
  defaultThinkingLevel?: ThinkingLevel;
  models: ModelConfig[];
}

export interface UserProfile {
  name: string;
  location: string;
  timezone: string;
  notes: string;
  updatedAt?: string;
}

export interface AgentRecord {
  id: string;
  name: string;
  description: string;
  symbol: string;
  color: string;
  systemPrompt: string;
  model: string;
  thinkingLevel: ThinkingLevel;
  tools: string;
  runtime: AgentRuntimeMode;
  networkIsolated?: boolean;
  canOrchestrate?: boolean;
  canManageAgents?: boolean;
  createdByAgentId?: string;
  orchestrateExcludedAgentIds?: string[];
  disabledExtensions?: string[];
  disabledSkills?: string[];
  createdAt: string;
  updatedAt: string;
  lastMessagePreview?: string;
  lastActivityAt?: string;
}

export interface ToolCallItem {
  id: string;
  name: string;
  args: Record<string, unknown>;
  status: "running" | "done" | "error";
  output?: string;
  durationMs?: number;
}

export interface ImageAttachment {
  type: "image";
  data?: string;
  url?: string;
  mimeType: string;
}

export interface FileAttachment {
  name: string;
  mimeType: string;
  size?: number;
  data?: string;
  path?: string;
  url?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  thinking?: string;
  images?: ImageAttachment[];
  files?: FileAttachment[];
  toolCalls?: ToolCallItem[];
  timestamp: number;
  source?: "chat" | "cron" | "task" | "wake" | "compaction" | "delegate";
  fromAgentId?: string;
  fromAgentName?: string;
  fromAgentColor?: string;
  error?: string;
}

export interface GroupRecord {
  id: string;
  name: string;
  description: string;
  color: string;
  memberIds: string[];
  createdAt: string;
  updatedAt: string;
  lastMessagePreview?: string;
  lastActivityAt?: string;
}

export interface GroupMessage extends ChatMessage {
  agentId?: string;
  agentName?: string;
  agentColor?: string;
}

export interface BotDmThread {
  id: string;
  agentIds: [string, string];
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  lastMessagePreview?: string;
  messageCount: number;
  context?: ContextStats;
}

export interface BotDmMessage {
  id: string;
  dmId: string;
  fromAgentId: string;
  fromAgentName: string;
  fromAgentColor: string;
  toAgentId: string;
  toAgentName: string;
  toAgentColor: string;
  text: string;
  thinking?: string;
  toolCalls?: ToolCallItem[];
  timestamp: number;
  error?: string;
}

export interface CronRun {
  startedAt: string;
  finishedAt: string;
  status: "ok" | "error";
  output: string;
}

export interface CronJob {
  id: string;
  agentId: string;
  groupId?: string;
  name: string;
  schedule: string;
  prompt: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  lastStatus?: "ok" | "error";
  lastOutput?: string;
  nextRunAt?: string | null;
  history: CronRun[];
}

export interface TaskItem {
  id: string;
  agentId: string;
  title: string;
  prompt: string;
  status: "pending" | "running" | "done" | "failed";
  result?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ContextStats {
  tokens: number | null;
  contextWindow: number | null;
  percent: number | null;
  totalInput: number;
  totalOutput: number;
  totalMessages: number;
  compacting?: boolean;
  updatedAt: string;
}

export interface CredentialFieldSpec {
  name: string;
  label: string;
  secret?: boolean;
  placeholder?: string;
}

export interface PendingCredentialRequest {
  expiresAt?: number;
  id: string;
  agentId: string;
  key: string;
  label: string;
  service?: string;
  reason?: string;
  oneTime?: boolean;
  fields: CredentialFieldSpec[];
  createdAt: string;
}

export interface PendingUiRequest {
  expiresAt?: number;
  id: string;
  agentId: string;
  method: "select" | "confirm" | "input" | "editor";
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  timeout?: number;
}

export type ServerEvent =
  | { type: "agent_status"; agentId: string; isStreaming: boolean; source?: string; statusText?: string }
  | { type: "context_updated"; agentId: string; context: ContextStats }
  | { type: "message_created"; agentId: string; message: ChatMessage }
  | { type: "text_delta"; agentId: string; delta: string }
  | { type: "thinking_delta"; agentId: string; delta: string }
  | { type: "tool_start"; agentId: string; toolCall: ToolCallItem }
  | { type: "tool_update"; agentId: string; toolCallId: string; output: string }
  | { type: "tool_end"; agentId: string; toolCallId: string; output: string; isError: boolean; durationMs?: number }
  | { type: "message_final"; agentId: string; message: ChatMessage }
  | {
      type: "run_settled";
      agentId: string;
      failed?: boolean;
      aborted: boolean;
      source?: "chat" | "cron" | "task" | "wake" | "delegate";
      finalText?: string;
    }
  | { type: "extension_notify"; agentId: string; message: string; notifyType: "info" | "warning" | "error" }
  | { type: "extension_ui_resolved"; agentId: string; requestId: string }
  | { type: "extension_ui_request"; agentId: string; request: PendingUiRequest }
  | { type: "credential_request"; request: PendingCredentialRequest }
  | { type: "credential_resolved"; agentId: string; requestId: string }
  | { type: "cron_updated"; cron: CronJob }
  | { type: "cron_deleted"; cronId: string }
  | { type: "task_updated"; task: TaskItem }
  | { type: "task_deleted"; taskId: string }
  | { type: "agent_updated"; agent: AgentRecord }
  | { type: "agent_deleted"; agentId: string }
  | { type: "group_updated"; group: GroupRecord }
  | { type: "group_deleted"; groupId: string }
  | { type: "group_status"; groupId: string; isRunning: boolean; activeAgentId?: string; activeAgentName?: string }
  | { type: "group_message_created"; groupId: string; message: GroupMessage }
  | { type: "group_text_delta"; groupId: string; agentId: string; agentName: string; agentColor: string; delta: string }
  | { type: "group_thinking_delta"; groupId: string; agentId: string; agentName: string; agentColor: string; delta: string }
  | { type: "group_tool_start"; groupId: string; agentId: string; agentName: string; agentColor: string; toolCall: ToolCallItem }
  | { type: "group_tool_update"; groupId: string; agentId: string; toolCallId: string; output: string }
  | { type: "group_tool_end"; groupId: string; agentId: string; toolCallId: string; output: string; isError: boolean; durationMs?: number }
  | { type: "group_turn_done"; settled?: boolean; failed?: boolean; groupId: string; agentId: string }
  | { type: "bot_dm_updated"; dm: BotDmThread }
  | { type: "bot_dm_deleted"; dmId: string }
  | { type: "bot_dm_message"; dmId: string; message: BotDmMessage }
  | { type: "bot_dm_status"; dmId: string; isRunning: boolean; activeAgentId?: string; activeAgentName?: string }
  | {
      type: "inference_updated";
      inference: Omit<InferenceConfig, "apiKey"> & {
        hasApiKey: boolean;
        apiKeyPreview: string;
        reachable?: boolean;
        liveModels?: string[];
        error?: string;
        lastSyncedAt?: string;
      };
      models: Array<{ id: string; qualified: string; live: boolean }>;
    }
  | { type: "error"; agentId?: string; message: string };
