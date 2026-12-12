// Source of truth for the operations API. Synced to mobile by scripts/contracts.mjs.
export interface Run {
  id: string;
  thread: string;
  agentId: string;
  model: string;
  source: string;
  started: number;
  finished: number | null;
  status: "queued" | "awaiting input" | "running" | "completed" | "failed" | "interrupted";
  tools: string[];
  tokens: number;
  error: string | null;
}
export interface Hit {
  kind: "agent" | "group";
  id: string;
  name: string;
  messageId: string;
  text: string;
  role: string;
  timestamp: number;
}
export interface Memory {
  id: number;
  topic: string;
  content: string;
  source: string;
  last_used: number;
  duplicates: number;
  pinned: number;
  archived: number;
}
export interface OperationsApi {
  activity: { runs: Run[]; muted: string[] };
  conversations: { hits: Hit[] };
  memories: { memories: Memory[] };
  "schedule-preview": { times: string[]; timezone: string };
}
